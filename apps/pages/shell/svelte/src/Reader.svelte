<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { Alert, Button, CommentComposer, CommentLayer, formatAnchorLabel, Notification, type CommentLayerComposerContext, type CommentLayerCreatePayload, type CommentLayerFrameSource, type ReviewMode } from '@sentropic/design-system-svelte';
  import type { AnchorPayload, ReviewComment } from '@sentropic/design-system-review-core';
  import type { Account, ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, requestCode, siteLogin } from './api.ts';
  import { translate } from './locale.ts';
  import { controlReaderBridge } from './reader-bridge.ts';
  import { CommentsRequestError, fetchCommentsContext, openReaderComments, type CommentsContext, type ReaderComments } from './reader-comments.ts';
  import { createReaderAgentPresence, READER_AGENT_HANDSHAKE_TIMEOUT_MS } from './reader-agent-presence.ts';
  import { connectReviewFrame, postChallenge } from './review-frame.ts';
  import { createFocusIdentity, type FocusIdentity } from './focus-identity.ts';

  let { gate = $bindable(), accountReady, onLegacyAccount, panelOpen = $bindable(false), openThreadCount = $bindable<number | null | 'unavailable'>(null) }: {
    gate?: ReaderGate;
    onLegacyAccount: (account: Account) => void;
    accountReady: ReturnType<typeof siteLogin.siteAccount>;
    // Shell-held panel request (the header « Commentaires » button opens the
    // panel through this binding; picking a thread or closing the panel
    // writes back through it).
    panelOpen?: boolean;
    // Distinct open threads in the current listing, for the header badge.
    // Null means loading: the first listing has not settled yet, so the
    // header must neither badge nor name a count (never a false zero).
    // 'unavailable' means the listing failed or was never issued, so the
    // header shows the plain name without a count.
    openThreadCount?: number | null | 'unavailable';
  } = $props();
  let anchorSource = $state.raw<CommentLayerFrameSource | null>(null);
  let reviewAccess = $state<{ principal: string; canComment: boolean; lifecycle: boolean }>();
  let comments = $state<ReviewComment[]>([]);
  let commentsClient = $state<ReaderComments>();
  let commentError = $state('');
  let commentErrorSignIn = $state(false);
  // Reader-owned panel visibility (PR #53 B2): the layer never force-opens,
  // on any viewport, until the reader picks a thread. panelOpen is a shell
  // binding so the header button can open it; the layer still closes it.
  // Generation guard so a list() still in flight across resetReview() cannot
  // repopulate the previous release's threads (PR #53 MINOR 4).
  let reviewGeneration = 0;
  // First-listing gate for review mode: the layer judges attachment against
  // the agent the moment it renders in review mode, so entering review before
  // the frame is bound (or before the first listing settled) misjudges every
  // anchored thread as orphan and announces it. reviewMode stays 'view'
  // until the frame is bound and the context outcome is known — then the
  // first list() too when a comments client exists. The flip is deferred a
  // tick so the layer's watch join runs first.
  let contextDone = $state(false);
  let commentsSettled = $state(false);
  let commentsFailed = $state(false);
  let reviewMode = $state<ReviewMode>('view');
  // Write callbacks stay withheld unless the context grants them: read-only
  // readers see threads but no composer and no lifecycle buttons (PR #53 M1),
  // and Resolve/Reopen additionally require a mount that admits the lifecycle
  // tail (PR #53 M3).
  const canWrite = $derived(!!anchorSource && reviewAccess?.canComment === true);
  const canLifecycle = $derived(canWrite && reviewAccess?.lifecycle === true);
  const currentUser = $derived({
    actorId: reviewAccess?.principal ?? '', kind: 'human' as const,
    displayLabel: $translate('Vous', 'You'), color: '#64748b',
  });
  // Keep the header badge on the distinct open threads of the listing, but
  // report null (loading) until the first listing settles: the pre-listing
  // empty array must never read as a false zero count in the header name.
  // A failed or never-issued listing reports 'unavailable' so the header
  // leaves the loading name for the plain one.
  $effect(() => {
    let next: number | null | 'unavailable' = null;
    if (commentsFailed) next = 'unavailable';
    else if (commentsSettled) {
      const seen = new Set<string>();
      for (const row of comments) {
        if (row.state === 'open') seen.add(row.threadId);
      }
      next = seen.size;
    }
    if (next !== openThreadCount) openThreadCount = next;
  });
  // Deferred review-mode flip. The layer partitions the moment it renders
  // in review mode, so the flip waits until the first review partition
  // cannot meet stale handles: the frame bound (its watch join runs in the
  // trigger flush, a tick before the flip), or no anchored thread present
  // with a listing still able to arrive (no client once the context outcome
  // is known; with a client, the first list() settled and empty). Later
  // thread arrivals in review mode still meet the layer's own ordering —
  // a design system gap filed separately.
  $effect(() => {
    if (reviewMode === 'review' || !contextDone) return;
    if (commentsClient && !commentsSettled) return;
    if (!anchorSource && comments.length > 0) return;
    const generation = reviewGeneration;
    void tick().then(() => {
      if (disposed || generation !== reviewGeneration || reviewMode === 'review' || !contextDone) return;
      if ((commentsClient && !commentsSettled) || (!anchorSource && comments.length > 0)) return;
      reviewMode = 'review';
    });
  });
  // Human anchor label for the composer quote: element anchors minted on a
  // block without data-anchor-id carry only a CSS path (`p:nth-of-type(1)`),
  // which must never reach the reader. Text quotes and `#aid` labels stay on
  // the design system formatter; aid-less blocks read as a neutral label.
  function composerAnchorLabel(anchor: AnchorPayload | null): string {
    if (anchor?.t === 'element' && !anchor.aid) return get(translate)('Bloc sélectionné', 'Selected block');
    return formatAnchorLabel(anchor, 140);
  }
  let stopReview: (() => void) | undefined;
  let bridge = $state<HTMLIFrameElement>();
  let reading = $state(false);
  let account = $state<Awaited<typeof accountReady>>(null);
  let handshake = $state(0);
  let saving = $state(false);
  let error = $state('');
  let handleMessage: ((event: MessageEvent) => Promise<void>) | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let agentMissing = $state(false);
  const agentPresence = createReaderAgentPresence((missing) => { agentMissing = missing; });
  // Dismissed banner stays dismissed for this page view: only a new gate
  // (openRelease) clears it, never a re-arm within the same view.
  let agentBannerDismissed = $state(false);
  let frameKey = $state(0);
  // Focus identity (§4.1/§4.4.1): dormant unless the gate arms it. The bound
  // frame source is held until the verification read establishes the document.
  let identity = $state.raw<FocusIdentity | null>(null);
  let identityAssigned = false;
  let pendingSource = $state.raw<CommentLayerFrameSource | null>(null);
  let pendingContext: CommentsContext | null = null;
  let verifyToken: string | null = null;
  let identityPost: ((challenge: string) => void) | null = null;
  let reproofResolve: ((ok: boolean) => void) | null = null;
  let reproofTimer: ReturnType<typeof setTimeout> | undefined;
  // Frame source detached while a reproof suspends the document (§4.4.1 class
  // (iii)): no geometry/highlight payloads and no anchor picks flow until the
  // rotated-challenge READY decides continuity for the one pending effect.
  let suspendedSource: CommentLayerFrameSource | null = null;

  // One teardown for every de-establishment (unbound READY, reproof failure,
  // shell restore, server token rejection): disconnect the layer, drop the
  // pending verification, and cancel any in-flight reproof before dispatch.
  function teardownIdentityUI() {
    anchorSource = null;
    pendingSource = null;
    verifyToken = null;
    suspendedSource = null;
    clearTimeout(reproofTimer);
    reproofResolve?.(false);
    reproofResolve = null;
  }
  let disposed = false;
  const sandbox = 'allow-scripts allow-same-origin';
  const readerError = artifactId ? 'Impossible d’ouvrir la page.' : 'The reader could not open this page.';

  onMount(() => {
    const onMessage = (event: MessageEvent) => { void handleMessage?.(event); };
    window.addEventListener('message', onMessage);
    // Shell-observable restoration decides before any further frame message.
    // Dormant (no identity): the body stays out entirely so a shell restore
    // with the feature off never disconnects the layer (#53 parity).
    const deestablishUI = () => {
      if (!identity) return;
      identity.onShellRestore();
      teardownIdentityUI();
    };
    const onPopstate = () => deestablishUI();
    const onPageshow = (event: PageTransitionEvent) => { if (event.persisted) deestablishUI(); };
    const onResume = () => deestablishUI();
    window.addEventListener('popstate', onPopstate);
    window.addEventListener('pageshow', onPageshow);
    document.addEventListener('resume', onResume);
    void load();
    return () => {
      disposed = true;
      stopReview?.();
      agentPresence.reset();
      clearTimeout(renewal);
      clearTimeout(reproofTimer);
      window.removeEventListener('message', onMessage);
      window.removeEventListener('popstate', onPopstate);
      window.removeEventListener('pageshow', onPageshow);
      document.removeEventListener('resume', onResume);
    };
  });

  function renew() {
    if (!artifactId || disposed) return;
    clearTimeout(renewal);
    // A fresh bridge asks for a new nonce after the 30 s cooldown and before the 55 s grant expires.
    renewal = setTimeout(refresh, 40_000);
  }

  async function refresh() {
    if (!artifactId || disposed) return;
    try {
      const access = await pages.readerGate();
      if (disposed) return;
      if (access.releaseId !== gate?.releaseId || access.consentRequired !== gate?.consentRequired) {
        reading = false;
        error = '';
        openRelease(artifactId, access);
      }
    } catch (cause) {
      if (gate?.channel) {
        resetReview();
        // The gate is torn down: do not leave a stale identity object behind.
        identity = null;
        identityAssigned = false;
        reading = false;
        gate = undefined;
        handleMessage = undefined;
      }
      error = pageError(cause, 'Impossible de renouveler l’accès à la page.');
    }
    if (!disposed && gate && !gate.consentRequired) {
      handshake += 1;
      renew();
    }
  }

  function openRelease(id: string, access: ReaderGate) {
    resetReview();
    agentBannerDismissed = false;
    // Shell-observable src assignment: record the candidate, arm no challenge
    // until the frame load confirms which document follows (§4.4.1).
    identity = access.focusIdentity === true ? createFocusIdentity() : null;
    identity?.assign();
    identityAssigned = true;
    handleMessage = controlReaderBridge(
      () => bridge,
      { artifactId: access.artifactId ?? id, releaseId: access.releaseId, targetOrigin: access.targetOrigin, channel: access.channel ?? 'stable' },
      pages,
      () => {
        reading = true;
        error = '';
        renew();
      },
      () => {
        if (!artifactId) reading = false;
        error = reading ? 'Impossible de renouveler l’accès à la page.' : readerError;
        renew();
      },
    );
    gate = access;
  }

  function resetReview() {
    stopReview?.();
    stopReview = undefined;
    anchorSource = null;
    reviewAccess = undefined;
    commentsClient = undefined;
    comments = [];
    commentError = '';
    commentErrorSignIn = false;
    panelOpen = false;
    contextDone = false;
    commentsSettled = false;
    commentsFailed = false;
    reviewMode = 'view';
    reviewGeneration += 1;
    agentPresence.reset();
    // §4.4.1: every generation increment invalidates the whole identity.
    pendingSource = null;
    pendingContext = null;
    verifyToken = null;
    identityPost = null;
    reproofResolve?.(false);
    reproofResolve = null;
    clearTimeout(reproofTimer);
  }

  async function reloadComments(ticket?: number) {
    const client = commentsClient;
    if (!client || disposed) return;
    const generation = reviewGeneration;
    // §4.4.1 pending-response binding: a ticketed (verification) read is
    // applied only if its ticket is still current at arrival — a
    // de-establishment (unbound READY) invalidates it, so the response is
    // discarded whole instead of populating the shell thread list.
    const accepted = () => ticket === undefined || identity?.verificationAccepted(ticket) === true;
    try {
      const rows = await client.list();
      if (!disposed && generation === reviewGeneration && accepted()) {
        comments = rows;
        commentsFailed = false;
      }
    } catch (cause) {
      if (!disposed && generation === reviewGeneration && accepted()) {
        commentError = commentsLoadError(cause);
        commentErrorSignIn = cause instanceof CommentsRequestError && cause.status === 401;
        commentsFailed = true;
      }
    } finally {
      if (!disposed && generation === reviewGeneration) commentsSettled = true;
    }
  }

  function commentsLoadError(cause: unknown): string {
    const t = get(translate);
    if (cause instanceof CommentsRequestError && cause.status === 401) {
      return t('Reconnectez-vous pour voir les commentaires.', 'Sign in to view comments.');
    }
    return t('Les commentaires ne sont pas disponibles.', 'Comments are unavailable.');
  }

  function commentsWriteError(cause: unknown, kind: 'post' | 'resolve' | 'reopen' = 'post'): string {
    const t = get(translate);
    if (cause instanceof CommentsRequestError && cause.code === 'body_too_large') {
      return t('Le commentaire dépasse la limite de 8 Kio.', 'The comment exceeds the 8 KiB limit.');
    }
    if (!(cause instanceof CommentsRequestError)) {
      if (kind === 'resolve') return t('La résolution a échoué.', 'Resolving the thread failed.');
      if (kind === 'reopen') return t('La réouverture a échoué.', 'Reopening the thread failed.');
      return t('Le commentaire n’a pas pu être publié.', 'The comment could not be posted.');
    }
    // Auth and shape faults name the failed action (post, resolve, reopen) so a
    // Resolve failing with 401 does not read as a publish failure (R2 residual
    // of PR #53 MINOR 2). The 413 path stays action-independent: it names the
    // whole 64 Kio request, whatever the action.
    if (cause.status === 401) {
      if (kind === 'resolve') return t('Reconnectez-vous pour résoudre le fil.', 'Sign in to resolve the thread.');
      if (kind === 'reopen') return t('Reconnectez-vous pour rouvrir le fil.', 'Sign in to reopen the thread.');
      return t('Reconnectez-vous pour publier un commentaire.', 'Sign in to post a comment.');
    }
    if (cause.status === 403) {
      if (kind === 'resolve') return t('Votre accord est nécessaire pour résoudre le fil.', 'Your consent is required to resolve the thread.');
      if (kind === 'reopen') return t('Votre accord est nécessaire pour rouvrir le fil.', 'Your consent is required to reopen the thread.');
      return t('Votre accord est nécessaire pour publier un commentaire.', 'Your consent is required to post a comment.');
    }
    if (cause.status === 413) return t('La requête dépasse la limite de 64 Kio.', 'The request exceeds the 64 KiB limit.');
    if (cause.status === 400) {
      if (kind === 'resolve') return t('La demande de résolution est invalide.', 'The resolve request is invalid.');
      if (kind === 'reopen') return t('La demande de réouverture est invalide.', 'The reopen request is invalid.');
      return t('La demande de commentaire est invalide.', 'The comment request is invalid.');
    }
    if (kind === 'resolve') return t('La résolution a échoué.', 'Resolving the thread failed.');
    if (kind === 'reopen') return t('La réouverture a échoué.', 'Reopening the thread failed.');
    return t('Le commentaire n’a pas pu être publié.', 'The comment could not be posted.');
  }

  // A failed write rejects with the localized message so the design system
  // keeps the draft, shows its inline error, and never announces a success
  // that did not happen (PR #53 M2). The message surfaces inline only — the
  // top Alert stays for load failures (context/list) — so a write failure no
  // longer reads twice, with the Alert buried under the Drawer at 360 px
  // (R2-N1). A failed relist after a successful write only records the
  // listing error: the write itself must not read as failed.
  // §4.4.1 point-of-use reproof: every mutation suspends the established
  // document, rotates the challenge, and only the retained-token READY
  // decides; silence or a different token de-establishes and the effect
  // never occurs. Reused 4 s presence constant; the banner is unchanged.
  async function awaitReproof(): Promise<boolean> {
    if (!identity) return true;
    const reproof = identity.beginReproof();
    if (!reproof) return false;
    // Detach the layer for the suspension: anchored UI and frame payloads
    // stay gated until the decision, exactly as when non-established.
    suspendedSource = anchorSource;
    anchorSource = null;
    identityPost?.(reproof.challenge);
    return new Promise((resolve) => {
      reproofResolve = resolve;
      reproofTimer = setTimeout(() => {
        identity?.reproofTimedOut();
        teardownIdentityUI();
      }, READER_AGENT_HANDSHAKE_TIMEOUT_MS);
    });
  }

  async function writeComment(run: () => Promise<void>, kind: 'post' | 'resolve' | 'reopen' = 'post') {
    commentError = '';
    commentErrorSignIn = false;
    // On de-establishment before dispatch the pending effect never occurs
    // and is never counted as dispatched (final §3.6 oracle).
    if (!await awaitReproof()) throw new Error(commentsWriteError(new CommentsRequestError(503), kind));
    try {
      await run();
    } catch (cause) {
      throw new Error(commentsWriteError(cause, kind));
    }
    await reloadComments();
  }

  // Without a comments client the callbacks below are unreachable (they are
  // exposed only under canWrite/canLifecycle, granted in the same tick as the
  // client), but a missing client must still reject — never read as success
  // with a cleared draft — so it routes through the same localized inline
  // path (R2-N5).
  const missingClient = () => Promise.reject(new CommentsRequestError(503));

  function createComment(payload: CommentLayerCreatePayload) {
    const client = commentsClient;
    return writeComment(() => client ? client.create(payload) : missingClient(), 'post');
  }

  function replyComment(threadId: string, body: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.reply(threadId, body) : missingClient(), 'post');
  }

  function closeThread(threadId: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.setClosed(threadId, true) : missingClient(), 'resolve');
  }

  function reopenThread(threadId: string) {
    const client = commentsClient;
    return writeComment(() => client ? client.setClosed(threadId, false) : missingClient(), 'reopen');
  }

  // §4.4.1: the identity layer observes raw window messages (the DS host
  // never sees challenge/docToken — see review-frame). Only generation-bound
  // READYs clear the banner; forged/out-of-schema messages do nothing.
  function observeIdentity(kind: string, data: Record<string, unknown>) {
    if (!identity || kind !== 'ready') return;
    const action = identity.handleReady(data);
    if (action.kind === 'verify') {
      agentPresence.noteHandshake();
      verifyToken = action.token;
      void maybeBuildClient();
    } else if (action.kind === 'banner-only' || action.kind === 'reproof-ok') {
      agentPresence.noteHandshake();
      if (action.kind === 'reproof-ok') {
        clearTimeout(reproofTimer);
        reproofResolve?.(true);
        reproofResolve = null;
        // Continuity lifts the suspension for the one pending effect only:
        // reattach the stashed layer; the next effect suspends afresh.
        if (suspendedSource) anchorSource = suspendedSource;
        suspendedSource = null;
      }
    } else if (action.kind === 'resend') {
      // Unbound READY de-establishes in every state: drop the anchored rows
      // and any pending verification, then re-send for banner freshness.
      teardownIdentityUI();
      if (action.challenge) identityPost?.(action.challenge);
    } else if (action.kind === 'reproof-failed' || action.kind === 'drop') {
      teardownIdentityUI();
    }
    // 'dropped' (out-of-schema) carries no effect by construction.
  }

  // Establishment: the one verification comments read (§4.4.1), carrying the
  // retained token; success establishes, failure never retries.
  async function maybeBuildClient() {
    if (!identity || !pendingContext || !verifyToken || commentsClient || disposed) return;
    const access = gate;
    const id = access?.artifactId ?? artifactId;
    if (!access || !id) return;
    const ticket = identity.verificationTicket();
    commentsClient = openReaderComments(id, access.releaseId, pendingContext, {
      documentToken: verifyToken,
      // A server token rejection de-establishes everything: no anchored UI
      // or frame payload survives a rejected established target (M2).
      onTokenRejected: () => { identity?.onServerReject(); teardownIdentityUI(); },
    });
    await reloadComments(ticket);
    if (!disposed && identity.verificationAccepted(ticket) && !commentsFailed) {
      identity.verificationResolved(true);
      anchorSource = pendingSource;
    }
  }

  function dismissAgentBanner() {
    agentBannerDismissed = true;
  }

  function reloadPublishedFrame() {
    // Reload only the published page frame: remounting it replays
    // reviewLoaded, and arm() covers a load whose event never fires. The
    // remount is a shell assignment of the same candidate src (§4.4.1): arm
    // the candidate so the load carries one opportunity — without it a
    // banner reload can never re-establish (M3).
    if (identity) {
      identity.assign();
      identityAssigned = true;
    }
    agentBannerDismissed = false;
    frameKey += 1;
    agentPresence.arm();
  }

  async function reviewLoaded(event: Event) {
    const keepIdentity = identity;
    resetReview();
    identity = keepIdentity;
    const access = gate;
    const id = access?.artifactId ?? artifactId;
    // DISABLED never arms (§4.4.1): no agent, no challenge, no banner.
    if (disposed || !reading || !access?.commentsEnabled || !id) {
      // No listing will be issued for this release, so the header must
      // leave the loading name for the plain one instead of loading forever.
      if (!disposed) {
        commentsSettled = true;
        commentsFailed = true;
      }
      return;
    }
    const frame = event.currentTarget as HTMLIFrameElement;
    const assigned = identityAssigned;
    identityAssigned = false;
    if (identity) {
      const issued = identity.onLoad(assigned);
      identityPost = (challenge) => postChallenge(frame, challenge, access.targetOrigin);
      postChallenge(frame, issued.challenge, access.targetOrigin);
    }
    const close = connectReviewFrame(frame, access,
      (source) => { if (identity) pendingSource = source; else anchorSource = source; },
      { onHandshake: () => { if (!identity) agentPresence.noteHandshake(); },
        identity: identity ? { observe: observeIdentity } : undefined });
    if (!close) {
      // The frame cannot be bound; no listing will run.
      if (!disposed) {
        commentsSettled = true;
        commentsFailed = true;
      }
      return;
    }
    stopReview = close;
    agentPresence.arm();
    // The context outcome unblocks review mode (with the first listing when
    // a client exists); a failed context still unblocks it, without threads.
    const markContextDone = () => { if (!disposed && stopReview === close) contextDone = true; };
    try {
      const context = await fetchCommentsContext(id, access.releaseId);
      if (stopReview === close && context.releaseId === access.releaseId) {
        reviewAccess = { principal: context.principal, canComment: context.canComment, lifecycle: context.lifecycle === true };
        if (identity) {
          pendingContext = context;
          void maybeBuildClient();
        } else {
          commentsClient = openReaderComments(id, access.releaseId, context);
          void reloadComments();
        }
      } else if (stopReview === close) {
        // The context names another release, so no client will ever list;
        // the header settles on the plain name, not on loading forever.
        commentsSettled = true;
        commentsFailed = true;
      }
      markContextDone();
    } catch (cause) {
      markContextDone();
      // No client will ever list for this release, so the header leaves the
      // loading name for the plain one; the error below stays the signal.
      if (!disposed && stopReview === close) {
        commentsSettled = true;
        commentsFailed = true;
      }
      // The published page stays usable, but a failed comments context must
      // say so instead of silently hiding threads and the composer (PR #53 B3).
      if (disposed || stopReview !== close) return;
      commentError = commentsLoadError(cause);
      commentErrorSignIn = cause instanceof CommentsRequestError && cause.status === 401;
    }
  }

  async function load() {
    try {
      let id = artifactId;
      if (id) {
        account = await accountReady;
        if (!account) {
          location.replace(loginUrl());
          return;
        }
      } else {
        const current = await siteLogin.artifactSession();
        if (!current) {
          location.replace('/_session/start');
          return;
        }
        if (!current.canRead) {
          error = 'You do not have access to this page.';
          return;
        }
        onLegacyAccount(current.account);
        id = current.artifactId;
      }
      const access = await pages.readerGate();
      openRelease(id, access);
      if (!access.consentRequired) renew();
    } catch (cause) {
      error = artifactId ? pageError(cause, readerError) : readerError;
    }
  }

  async function consent() {
    if (!gate || saving) return;
    saving = true;
    error = '';
    try {
      await grantPageConsent(gate.releaseId);
      gate.consentRequired = false;
      renew();
    } catch (cause) {
      // A release refusal means the gate snapshot may be stale (republished
      // while the consent screen was open) or the store lagging: refresh the
      // gate so the next attempt uses the current release instead of looping
      // on the refused one.
      const code = requestCode(cause);
      if (artifactId && (code === 'release_not_visible' || code === 'release_mismatch')) {
        try {
          const access = await pages.readerGate();
          if (!disposed) openRelease(artifactId, access);
        } catch { /* Fall through to the refusal message below. */ }
      }
      error = artifactId ? pageError(cause, 'Impossible d’enregistrer votre accord.') : 'Reader consent could not be saved.';
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head>
  {#if reading && artifactId}
    <link rel="icon" href={'/api/artifacts_favicon?' + new URLSearchParams({ pageId: artifactId })}>
  {/if}
</svelte:head>

<main class="reader" lang={artifactId ? undefined : 'en'}>
  {#if error}<Alert class="reader-error" tone="error" title={error} />{/if}
  {#if gate?.consentRequired}
    <section class="reader-consent" aria-labelledby="reader-heading">
      <h2 id="reader-heading">{artifactId ? $translate('Ouvrir la page publiée', 'Open the published page') : 'Reader consent'}</h2>
      <p>{artifactId ? $translate('Le contenu publié s’affiche dans un cadre séparé après votre accord.', 'Published content loads in a separate frame after you give consent.') : 'Allow this published page to open in the Pages reader.'}</p>
      {#if account?.readOnly}
        <p>{$translate('La lecture de cette version nécessite un accord déjà enregistré.', 'An existing consent is required to read this version.')}</p>
      {:else}
        <Button onclick={consent} disabled={saving}>{artifactId ? $translate('Autoriser la lecture', 'Allow reader') : 'Allow reader'}</Button>
      {/if}
    </section>
  {:else if gate}
    {#key handshake}
      <iframe bind:this={bridge} title={artifactId ? 'Connexion au lecteur' : 'Reader bridge'} src={gate.targetOrigin + '/_reader/bridge'} {sandbox} hidden></iframe>
    {/key}
    {#if reading}
      {@const { targetOrigin } = gate}
      {#if agentMissing && gate?.commentsEnabled && !agentBannerDismissed}
        <!-- Neutral copy: from the cross-origin parent a failed frame load and a CSP-blocked agent are indistinguishable. -->
        <div class="reader-agent-missing"><Notification title="Les commentaires ne sont pas disponibles sur cette page." dismissible dismissLabel="Fermer" onDismiss={dismissAgentBanner}>
          {#snippet actions()}
            <Button variant="secondary" onclick={reloadPublishedFrame}>Recharger</Button>
          {/snippet}
        </Notification></div>
      {/if}
      {#snippet frame()}
        {#key frameKey}
          <iframe class="published-page" title={artifactId ? 'Page publiée' : 'Published page'} src={targetOrigin + '/index.html'} {sandbox} allow="clipboard-write" onload={reviewLoaded}></iframe>
        {/key}
      {/snippet}
      {#if gate.commentsEnabled}
        {#if commentError && !agentMissing}
          <!-- While the agent is missing the banner above already says comments
            are unavailable (and stays authoritative through dismiss): a second
            in-flow Alert would double the signal and shrink the published page. -->
          <Alert class="reader-error" tone="error" title={commentError}>
            {#if commentErrorSignIn}
              {#snippet actions()}
                <Button size="sm" onclick={() => location.assign(artifactId ? loginUrl() : '/_session/start')}>
                  {$translate('Se reconnecter', 'Sign in again')}
                </Button>
              {/snippet}
            {/if}
          </Alert>
        {/if}
        {#snippet readerComposer(context: CommentLayerComposerContext)}
          <CommentComposer
            author={currentUser}
            quotePreview={composerAnchorLabel(context.anchor)}
            anchorError={context.error}
            autofocus trapFocus
            onSubmit={context.submit} onCancel={context.cancel} />
        {/snippet}
        <!-- NAMED DEVIATION, class (iii) (r1 either/or, recorded here in tracked
             code): payloads the layer itself posts on standing establishment
             between effects ride the DS host's autonomous posts, bounded by
             §3.6(iii) — at most a mis-highlight in the same realm, no server
             state change. Mutations, reads, picks and the composer stay gated
             on anchorSource (canWrite/canLifecycle) through every
             de-establishment, so only that bounded window rides autonomous. -->
        <CommentLayer class="reader-review" mode={reviewMode} {frame} {anchorSource} {comments}
          target={{ kind: 'artifact', id: gate.artifactId ?? artifactId ?? '' }} artifactVersion={gate.releaseId}
          {currentUser}
          canComment={canWrite} {panelOpen} composer={readerComposer}
          onPanelClose={() => { panelOpen = false; }}
          onSelect={(threadId) => { if (threadId) panelOpen = true; }}
          onCreate={canWrite ? createComment : undefined} onReply={canWrite ? replyComment : undefined}
          onResolve={canLifecycle ? closeThread : undefined} onReopen={canLifecycle ? reopenThread : undefined} />
      {:else}
        {@render frame()}
      {/if}
    {/if}
  {/if}
</main>
