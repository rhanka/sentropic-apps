<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button } from '@sentropic/design-system-svelte';
  import type { Account, ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, siteLogin } from './api.ts';
  import { translate } from './locale.ts';
  import { controlReaderBridge } from './reader-bridge.ts';

  let { gate = $bindable(), accountReady, onLegacyAccount }: {
    gate?: ReaderGate;
    onLegacyAccount: (account: Account) => void;
    accountReady: ReturnType<typeof siteLogin.siteAccount>;
  } = $props();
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
    if (!account?.artifacts) {
      handshake += 1;
      renew();
      return;
    }
    try {
      const access = await pages.readerGate();
      if (disposed) return;
      if (access.releaseId !== gate?.releaseId || access.consentRequired !== gate?.consentRequired) {
        reading = false;
        error = '';
        openRelease(artifactId, access);
      }
    } catch (cause) {
      reading = false;
      gate = undefined;
      handleMessage = undefined;
      error = pageError(cause, 'Impossible de renouveler l’accès à la page.');
    }
    if (!disposed && gate && !gate.consentRequired) {
      handshake += 1;
      renew();
    }
  }

  function openRelease(id: string, access: ReaderGate) {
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
      <iframe class="published-page" title={artifactId ? 'Page publiée' : 'Published page'} src={gate.targetOrigin + '/index.html'} {sandbox} allow="clipboard-write"></iframe>
    {/if}
  {/if}
</main>
