<script lang="ts">
  import { Alert, AppChrome, IdentityMenu, OverflowMenu, ThemeProvider } from '@sentropic/design-system-svelte';
  import { entropicTheme } from '@sentropic/design-system-themes';
  import type { ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, artifactPublication, loginUrl, logout, pageError, pages, siteLogin, type SiteAccount } from './api.ts';
  import { locale, setLocale, translate } from './locale.ts';
  import PublishVersion from './PublishVersion.svelte';
  import Reader from './Reader.svelte';
  import Sharing from './Sharing.svelte';
  import Upload from './Upload.svelte';
  import ArtifactPublication from './ArtifactPublication.svelte';

  const reader = document.body.dataset.mode === 'artifact';
  const standalone = !!artifactId && new URLSearchParams(location.search).get('view') === 'page';
  const accountReady = reader && !artifactId ? Promise.resolve(null) : siteLogin.siteAccount();
  let account = $state<SiteAccount | null>(null);
  let gate = $state<ReaderGate>();
  let sharingOpen = $state(false);
  // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
  let versionOpen = $state(false);
  let pageActionBusy = $state(false);
  let error = $state('');
  let copyStatus = $state('');
  const page = $derived(gate?.page);
  const managedArtifactId = $derived(gate?.artifactId ?? artifactId);
  const nav = $derived(page ? [{ label: page.title, href: location.pathname, active: true }] : []);

  void accountReady.then((current) => { account = current; }, () => {});
  $effect(() => { document.documentElement.lang = $locale; });

  async function signOut() {
    error = '';
    try {
      await logout();
    } catch (cause) {
      error = pageError(cause, $translate('Impossible de se déconnecter.', 'Could not sign out.'));
    }
  }

  async function copyPage() {
    copyStatus = '';
    error = '';
    try {
      const page = new URL(location.href);
      page.searchParams.delete('view');
      await navigator.clipboard.writeText(page.href);
      copyStatus = $translate('Lien copié.', 'Link copied.');
    } catch {
      error = $translate('Impossible de copier le lien.', 'The link could not be copied.');
    }
  }

  async function removePage() {
    if (!managedArtifactId || !page?.canDelete || pageActionBusy || !window.confirm($translate(
      `Supprimer « ${page.title} » ?`, `Delete “${page.title}”?`,
    ))) return;
    pageActionBusy = true;
    error = '';
    try {
      if (account?.artifacts) await artifactPublication.remove(managedArtifactId);
      else await pages.artifacts_delete({ artifactId: managedArtifactId, workspaceRef: 'personal' });
      location.assign('/');
    } catch (cause) {
      error = pageError(cause, $translate('Impossible de supprimer la page.', 'The page could not be deleted.'));
      pageActionBusy = false;
    }
  }

  const actions = $derived([
    { value: 'copy', label: $translate('Copier le lien', 'Copy link'), onclick: copyPage },
    { value: 'standalone', label: $translate('Ouvrir seule', 'Open on its own'),
      onclick: () => {
        const page = new URL(location.href);
        page.searchParams.set('view', 'page');
        window.open(page.href, '_blank', 'noopener');
      } },
    // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
    ...(artifactId && gate?.owner?.isYou ? [{
      value: 'version', label: account?.artifacts ? $translate('Versions', 'Versions') :
        $translate('Publier une nouvelle version', 'Publish a new version'),
      onclick: () => { versionOpen = true; },
    }] : []),
    ...(page?.canDelete ? [{
      value: 'delete', label: $translate('Supprimer', 'Delete'), danger: true,
      disabled: pageActionBusy, onclick: removePage,
    }] : []),
  ]);
</script>

<ThemeProvider theme={entropicTheme}>
  {#snippet children()}
    <div class="app-surface" class:reader-surface={reader}>
      {#if !standalone}
        <AppChrome
          class="pages-chrome"
          brandName="Sentropic"
          productName="Pages"
          logoSrc="/SENT-logo-squared.svg"
          {nav}
          navAlign="center"
          locale={$locale}
          onLocaleChange={setLocale}
          localeLabel={$translate('Langue', 'Language')}
        >
          {#snippet identity()}
            <IdentityMenu
              isAuthenticated={!!account}
              user={account ?? undefined}
              compact
              onLogout={signOut}
              onLogin={() => location.assign(loginUrl())}
              loginLabel={$translate('Se connecter', 'Sign in')}
              logoutLabel={$translate('Se déconnecter', 'Sign out')}
            />
          {/snippet}
          {#snippet extraSelectors()}
            {#if page}
              {#if gate?.canShare}
                <button type="button" class="st-appHeader__control" aria-haspopup="dialog" onclick={() => { sharingOpen = true; }}>
                  {$translate('Partager', 'Share')}
                </button>
              {/if}
              <OverflowMenu items={actions} dense triggerLabel={$translate('Actions de la page', 'Page actions')} />
            {/if}
          {/snippet}
        </AppChrome>
      {/if}

      {#if error || copyStatus}
        <div class="header-feedback">
          {#if error}<Alert tone="error" title={error} />{:else}<Alert tone="success" title={copyStatus} />{/if}
        </div>
      {/if}

      {#if reader}<Reader bind:gate {accountReady} onLegacyAccount={(current) => { account = current; }} />{:else}<Upload {accountReady} />{/if}

      {#if sharingOpen && page && gate?.owner}
        <Sharing title={page.title} author={page.author} owner={gate.owner} onclose={() => { sharingOpen = false; }} />
      {/if}
      {#if versionOpen && managedArtifactId && page && gate?.owner?.isYou && account?.artifacts}
        <ArtifactPublication pageId={managedArtifactId} onclose={() => { versionOpen = false; }}
          onpublished={() => location.assign(location.pathname)} />
      {:else if versionOpen && artifactId && page && gate?.owner?.isYou}
        <!-- TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md -->
        <PublishVersion pageId={artifactId} pageTitle={page.title}
          onclose={() => { versionOpen = false; }} onpublished={() => location.reload()} />
      {/if}
    </div>
  {/snippet}
</ThemeProvider>
