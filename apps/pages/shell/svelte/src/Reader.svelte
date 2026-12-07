<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, CommentLayer, type CommentLayerCreatePayload, type CommentLayerFrameSource } from '@sentropic/design-system-svelte';
  import type { ReviewComment } from '@sentropic/design-system-review-core';
  import type { Account, ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, siteLogin } from './api.ts';
  import { translate } from './locale.ts';
  import { controlReaderBridge } from './reader-bridge.ts';
  import { CommentsRequestError, fetchCommentsContext, openReaderComments, type ReaderComments } from './reader-comments.ts';
  import { connectReviewFrame } from './review-frame.ts';

  let { gate = $bindable(), accountReady, onLegacyAccount }: {
    gate?: ReaderGate;
    onLegacyAccount: (account: Account) => void;
    accountReady: ReturnType<typeof siteLogin.siteAccount>;
  } = $props();
  let anchorSource = $state.raw<CommentLayerFrameSource | null>(null);
  let reviewAccess = $state<{ principal: string; canComment: boolean }>();
  let comments = $state<ReviewComment[]>([]);
  let commentsClient = $state<ReaderComments>();
  let commentError = $state('');
  let stopReview: (() => void) | undefined;
  let bridge = $state<HTMLIFrameElement>();
  let reading = $state(false);
  let account = $state<Awaited<typeof accountReady>>(null);
  let handshake = $state(0);
  let saving = $state(false);
  let error = $state('');
  let handleMessage: ((event: MessageEvent) => Promise<void>) | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const sandbox = 'allow-scripts allow-same-origin';
  const readerError = artifactId ? 'Impossible d’ouvrir la page.' : 'The reader could not open this page.';

  onMount(() => {
    const onMessage = (event: MessageEvent) => { void handleMessage?.(event); };
    window.addEventListener('message', onMessage);
    void load();
    return () => {
      disposed = true;
      stopReview?.();
      clearTimeout(renewal);
      window.removeEventListener('message', onMessage);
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
  }

  async function reloadComments() {
    const client = commentsClient;
    if (!client || disposed) return;
    try {
      comments = await client.list();
    } catch (cause) {
      if (!disposed) commentError = commentsLoadError(cause);
    }
  }

  function commentsLoadError(cause: unknown): string {
    if (cause instanceof CommentsRequestError && cause.status === 401) {
      return artifactId ? 'Reconnectez-vous pour voir les commentaires.' : 'Sign in to view comments.';
    }
    return artifactId ? 'Les commentaires ne sont pas disponibles.' : 'Comments are unavailable.';
  }

  function commentsWriteError(cause: unknown): string {
    if (!(cause instanceof CommentsRequestError)) {
      return artifactId ? 'Le commentaire n’a pas pu être publié.' : 'The comment could not be posted.';
    }
    if (cause.status === 401) return artifactId ? 'Reconnectez-vous pour publier un commentaire.' : 'Sign in to post a comment.';
    if (cause.status === 403) return artifactId ? 'Votre accord est nécessaire pour publier un commentaire.' : 'Your consent is required to post a comment.';
    if (cause.status === 413) return artifactId ? 'Le commentaire dépasse la limite de 64 Kio.' : 'The comment exceeds the 64 KiB limit.';
    if (cause.status === 400) return artifactId ? 'La demande de commentaire est invalide.' : 'The comment request is invalid.';
    return artifactId ? 'Le commentaire n’a pas pu être publié.' : 'The comment could not be posted.';
  }

  async function writeComment(run: () => Promise<void>) {
    commentError = '';
    try {
      await run();
      await reloadComments();
    } catch (cause) {
      if (!disposed) commentError = commentsWriteError(cause);
    }
  }

  function createComment(payload: CommentLayerCreatePayload) {
    const client = commentsClient;
    if (!client) return;
    return writeComment(() => client.create(payload));
  }

  function replyComment(threadId: string, body: string) {
    const client = commentsClient;
    if (!client) return;
    return writeComment(() => client.reply(threadId, body));
  }

  function closeThread(threadId: string) {
    const client = commentsClient;
    if (!client) return;
    return writeComment(() => client.setClosed(threadId, true));
  }

  function reopenThread(threadId: string) {
    const client = commentsClient;
    if (!client) return;
    return writeComment(() => client.setClosed(threadId, false));
  }

  async function reviewLoaded(event: Event) {
    resetReview();
    const access = gate;
    const id = access?.artifactId ?? artifactId;
    if (disposed || !reading || !access?.commentsEnabled || !id) return;
    const close = connectReviewFrame(event.currentTarget as HTMLIFrameElement, access, (source) => { anchorSource = source; });
    if (!close) return;
    stopReview = close;
    try {
      const context = await fetchCommentsContext(id, access.releaseId);
      if (stopReview === close && context.releaseId === access.releaseId) {
        reviewAccess = { principal: context.principal, canComment: context.canComment };
        commentsClient = openReaderComments(id, access.releaseId, context);
        void reloadComments();
      }
    } catch { /* Reader access is independent of the review context. */ }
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
      {#snippet frame()}
        <iframe class="published-page" title={artifactId ? 'Page publiée' : 'Published page'} src={targetOrigin + '/index.html'} {sandbox} allow="clipboard-write" onload={reviewLoaded}></iframe>
      {/snippet}
      {#if gate.commentsEnabled}
        {#if commentError}<Alert class="reader-error" tone="error" title={commentError} />{/if}
        <CommentLayer class="reader-review" mode="review" {frame} {anchorSource} {comments}
          target={{ kind: 'artifact', id: gate.artifactId ?? artifactId ?? '' }} artifactVersion={gate.releaseId}
          currentUser={{ actorId: reviewAccess?.principal ?? '', kind: 'human', displayLabel: $translate('Vous', 'You'), color: '#64748b' }}
          canComment={!!anchorSource && reviewAccess?.canComment === true} panelOpen={comments.length > 0}
          onCreate={createComment} onReply={replyComment} onResolve={closeThread} onReopen={reopenThread} />
      {:else}
        {@render frame()}
      {/if}
    {/if}
  {/if}
</main>
