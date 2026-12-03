<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, Card, Input, Link } from '@sentropic/design-system-svelte';
  import type { PageSummary } from '../../../core/src/ports/pages.ts';
  import { artifactPublication, pageError, pages, v0Pages, type SiteAccount } from './api.ts';
  import { locale, translate } from './locale.ts';
  import PageUploadFile, { uploadFileError } from './PageUploadFile.svelte';
  import PublishVersion from './PublishVersion.svelte';
  import ArtifactPublication from './ArtifactPublication.svelte';

  let { account }: { account: SiteAccount } = $props();
  const workspaceRef = 'personal';
  let entries = $state<PageSummary[] | undefined>();
  let adminView = $state(false);
  let title = $state('');
  let files = $state<File[]>([]);
  let publishedUrl = $state('');
  let busy = $state(false);
  let uploadError = $state('');
  let listError = $state('');
  let copyStatus = $state('');
  // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
  let versionPage = $state<PageSummary>();
  let creatingArtifact = $state(false);
  const dateFormat = $derived(new Intl.DateTimeFormat($locale, { dateStyle: 'medium' }));
  const file = $derived(files[0]);
  const fileError = $derived(uploadFileError(file));

  async function loadList(all: boolean) {
    busy = true;
    listError = '';
    try {
      entries = all ? await v0Pages.all() :
        account.artifacts ? await artifactPublication.list() : await pages.artifacts_list({ workspaceRef });
    } catch (cause) {
      listError = pageError(cause, 'Impossible de charger les pages.');
    } finally {
      busy = false;
    }
  }

  onMount(() => { void loadList(false); });

  function showList(all: boolean) {
    if (all !== adminView) {
      adminView = all;
      entries = undefined;
      copyStatus = '';
    }
    void loadList(all);
  }

  async function publish(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !file || fileError || !title.trim()) return;
    busy = true;
    uploadError = '';
    publishedUrl = '';
    try {
      const result = await v0Pages.publish(title.trim(), file);
      publishedUrl = result.url;
      title = '';
      files = [];
      await loadList(adminView);
    } catch (cause) {
      uploadError = cause instanceof Error ? cause.message : 'Impossible de publier la page.';
    } finally {
      busy = false;
    }
  }

  async function copy(entry: PageSummary) {
    try {
      await navigator.clipboard.writeText(new URL(`/p/${entry.id}`, location.origin).href);
      copyStatus = `Lien copié pour « ${entry.title} ».`;
    } catch {
      copyStatus = 'Impossible de copier le lien. Ouvrez la page pour copier son adresse.';
    }
  }

  async function remove(entry: PageSummary) {
    if (busy || !window.confirm(`Supprimer « ${entry.title} » ?`)) return;
    busy = true;
    listError = '';
    copyStatus = '';
    try {
      if (adminView) await v0Pages.delete(entry.id);
      else if (account.artifacts) await artifactPublication.remove(entry.id);
      else await pages.artifacts_delete({ artifactId: entry.id, workspaceRef });
      entries = entries?.filter(({ id }) => id !== entry.id);
      if (publishedUrl && new URL(publishedUrl).pathname === `/p/${entry.id}`) publishedUrl = '';
    } catch (cause) {
      listError = pageError(cause, 'Impossible de supprimer la page.');
    } finally {
      busy = false;
    }
  }
</script>

<main class="workspace">
  <header class="workspace-header">
    <h1 id="pages-heading">{adminView ? $translate('Toutes les pages', 'All pages') : $translate('Mes pages', 'My pages')}</h1>
  </header>
  {#if account.approved}
    <Card class="panel" aria-label={$translate('Publication', 'Publishing')}>
      {#if account.artifacts}
        <Button onclick={() => { creatingArtifact = true; }} disabled={busy}>{$translate('Publier une page', 'Publish a page')}</Button>
      {:else}
        <form class="field-stack" onsubmit={publish}>
          <Input label={$translate('Titre', 'Title')} bind:value={title} maxlength={200} required disabled={busy} />
          <PageUploadFile bind:files {busy} />
          <Button type="submit" disabled={busy || !file || !!fileError}>{$translate('Publier une page', 'Publish a page')}</Button>
        </form>
      {/if}
      {#if uploadError}<Alert tone="error" title={uploadError} />{/if}
      {#if publishedUrl}
        <Alert tone="success" title={$translate('Page publiée.', 'Page published.')}><Link href={publishedUrl}>{$translate('Ouvrir la page', 'Open page')}</Link></Alert>
      {/if}
    </Card>
  {:else}
    <Alert title={$translate('Vérifiez votre adresse e-mail pour publier une page.', 'Verify your email address to publish a page.')} />
  {/if}
  <section class="workspace-pages" aria-labelledby="pages-heading">
    {#if account.admin}
      <nav class="page-actions" aria-label={$translate('Liste des pages', 'Page lists')}>
        <Button size="sm" variant={!adminView ? 'primary' : 'secondary'} onclick={() => showList(false)} aria-pressed={!adminView} disabled={busy}>{$translate('Mes pages', 'My pages')}</Button>
        <Button size="sm" variant={adminView ? 'primary' : 'secondary'} onclick={() => showList(true)} aria-pressed={adminView} disabled={busy}>{$translate('Toutes les pages', 'All pages')}</Button>
      </nav>
    {/if}
    {#if listError}
      <Alert tone="error" title={listError}>
        {#snippet actions()}<Button size="sm" variant="secondary" onclick={() => showList(adminView)} disabled={busy}>{$translate('Réessayer', 'Retry')}</Button>{/snippet}
      </Alert>
    {/if}
    {#if entries}
      {#if entries.length}
        <ul class="page-list" role="list">
          {#each entries as entry (entry.id)}
            <li>
              <Card class="page-card">
                <h2><Link href={'/p/' + entry.id}>{entry.title}</Link></h2>
                <p class="field-hint">
                  <time datetime={entry.createdAt}>{dateFormat.format(Date.parse(entry.createdAt))}</time>
                </p>
                <div class="page-actions">
                  <Button size="sm" variant="secondary" onclick={() => copy(entry)}>{$translate('Copier le lien', 'Copy link')}</Button>
                  <!-- TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md -->
                  {#if !adminView}
                    <Button size="sm" variant="secondary" onclick={() => { versionPage = entry; }}
                      aria-haspopup="dialog" disabled={busy || !account.approved}>
                      {account.artifacts ? $translate('Versions', 'Versions') : $translate('Publier une nouvelle version', 'Publish a new version')}
                    </Button>
                  {/if}
                  <Button size="sm" variant="danger" onclick={() => remove(entry)} disabled={busy}>{$translate('Supprimer', 'Delete')}</Button>
                </div>
              </Card>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty-state">{$translate('Aucune page publiée.', 'No published pages.')}</p>
      {/if}
    {/if}
    {#if copyStatus}<Alert title={copyStatus} />{/if}
  </section>
</main>

<!-- TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md -->
{#if account.artifacts && (creatingArtifact || versionPage)}
  <ArtifactPublication pageId={versionPage?.id}
    onclose={() => { creatingArtifact = false; versionPage = undefined; }}
    onpublished={(url) => {
      if (url) publishedUrl = url;
      creatingArtifact = false;
      versionPage = undefined;
      void loadList(adminView);
    }} />
{:else if versionPage}
  <PublishVersion pageId={versionPage.id} pageTitle={versionPage.title}
    onclose={() => { versionPage = undefined; }}
    onpublished={() => {
      versionPage = undefined;
      copyStatus = $translate('Nouvelle version publiée.', 'New version published.');
      void loadList(adminView);
    }} />
{/if}
