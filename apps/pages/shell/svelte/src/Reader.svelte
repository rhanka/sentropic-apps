<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, CommentLayer, Notification, type CommentLayerFrameSource } from '@sentropic/design-system-svelte';
  import type { ReviewComment } from '@sentropic/design-system-review-core';
  import type { Account, ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, requestCode, siteLogin } from './api.ts';
  import { translate } from './locale.ts';
  import { controlReaderBridge } from './reader-bridge.ts';
  import { createReaderAgentPresence } from './reader-agent-presence.ts';
  import { connectReviewFrame } from './review-frame.ts';

  let { gate = $bindable(), accountReady, onLegacyAccount, comments = [] }: {
    gate?: ReaderGate;
    onLegacyAccount: (account: Account) => void;
    accountReady: ReturnType<typeof siteLogin.siteAccount>;
    comments?: readonly ReviewComment[];
  } = $props();
  let anchorSource = $state.raw<CommentLayerFrameSource | null>(null);
  let reviewAccess = $state<{ principal: string; canComment: boolean }>();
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
      agentPresence.reset();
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
    agentBannerDismissed = false;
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
    agentPresence.reset();
  }

  function dismissAgentBanner() {
    agentBannerDismissed = true;
  }

  function reloadPublishedFrame() {
    // Reload only the published page frame: remounting it replays
    // reviewLoaded, and arm() covers a load whose event never fires.
    agentBannerDismissed = false;
    frameKey += 1;
    agentPresence.arm();
  }

  async function reviewLoaded(event: Event) {
    resetReview();
    const access = gate;
    const id = access?.artifactId ?? artifactId;
    if (disposed || !reading || !access?.commentsEnabled || !id) return;
    const close = connectReviewFrame(event.currentTarget as HTMLIFrameElement, access, (source) => { anchorSource = source; },
      { onHandshake: () => agentPresence.noteHandshake() });
    if (!close) return;
    stopReview = close;
    agentPresence.arm();
    try {
      const response = await fetch(`/api/comments/${id}/context`, { headers: { 'x-pages-release': access.releaseId } });
      if (!response.ok) return;
      const context = await response.json();
      if (stopReview === close && context.releaseId === access.releaseId) reviewAccess = context;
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
        <CommentLayer class="reader-review" mode="review" {frame} {anchorSource} {comments}
          target={{ kind: 'artifact', id: gate.artifactId ?? artifactId ?? '' }} artifactVersion={gate.releaseId}
          currentUser={{ actorId: reviewAccess?.principal ?? '', kind: 'human', displayLabel: $translate('Vous', 'You'), color: '#64748b' }}
          canComment={!!anchorSource && reviewAccess?.canComment === true} panelOpen={comments.length > 0}
          onCreate={() => { throw new Error($translate('L’envoi de commentaires est indisponible.', 'Comment submission is unavailable.')); }} />
      {:else}
        {@render frame()}
      {/if}
    {/if}
  {/if}
</main>
