<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, Card, Header, Input, Link } from '@sentropic/design-system-svelte';
  import type { PageSummary } from '../../../core/src/ports/pages.ts';
  import { pageError, pages, v0Pages, type SiteAccount } from './api.ts';
  import AccountBar from './AccountBar.svelte';

  let { account }: { account: SiteAccount } = $props();
  const workspaceRef = 'personal';
  let entries = $state<PageSummary[] | undefined>();
  let adminView = $state(false);
  let title = $state('');
  let fileInput = $state<HTMLInputElement>();
  let publishedUrl = $state('');
  let busy = $state(false);
  let uploadError = $state('');
  let listError = $state('');
  let copyStatus = $state('');

  async function loadList(all: boolean) {
    busy = true;
    listError = '';
    try {
      entries = all ? await v0Pages.all() : await pages.artifacts_list({ workspaceRef });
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
    const input = fileInput;
    const file = input?.files?.[0];
    if (busy || !input || !file || !title.trim()) return;
    busy = true;
    uploadError = '';
    publishedUrl = '';
    try {
      const result = await v0Pages.publish(title.trim(), file);
      publishedUrl = result.url;
      title = '';
      input.value = '';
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
    if (busy || !window.confirm(`Supprimer « ${entry.title} » et ses commentaires ?`)) return;
    busy = true;
    listError = '';
    copyStatus = '';
    try {
      if (adminView) await v0Pages.delete(entry.id);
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

<Header class="app-header" label="Pages" lang="fr">
  {#snippet logo()}<h1 class="app-title">Pages</h1>{/snippet}
  {#snippet actions()}<AccountBar {account} />{/snippet}
</Header>
<main class="workspace" lang="fr">
  {#if account.approved}
    <Card class="panel" aria-labelledby="publish-heading">
      <h2 id="publish-heading">Publier une page</h2>
      <form class="field-stack" onsubmit={publish}>
        <Input label="Titre" bind:value={title} maxlength={200} required disabled={busy} />
        <label>Fichier HTML ou ZIP
          <input class="native-control" bind:this={fileInput} type="file" accept=".html,.zip" aria-describedby="upload-limits" required disabled={busy}>
        </label>
        <p class="field-hint" id="upload-limits">4 Mio par fichier. Un ZIP peut contenir jusqu’à 120 fichiers et doit inclure un index.html à la racine. Limite de 16 Mio avant et après extraction.</p>
        <Button type="submit" disabled={busy}>Publier</Button>
      </form>
      {#if uploadError}<Alert tone="error" title={uploadError} />{/if}
      {#if publishedUrl}
        <Alert tone="success" title="Page publiée."><Link href={publishedUrl}>Ouvrir la page</Link></Alert>
      {/if}
    </Card>
  {:else}
    <Alert title="Vérifiez votre adresse e-mail pour publier une page." />
  {/if}
  <Card class="panel" aria-labelledby="pages-heading">
    <h2 id="pages-heading">{adminView ? 'Toutes les pages' : 'Mes pages'}</h2>
    {#if account.admin}
      <nav class="page-actions" aria-label="Liste des pages">
        <Button size="sm" variant={!adminView ? 'primary' : 'secondary'} onclick={() => showList(false)} aria-pressed={!adminView} disabled={busy}>Mes pages</Button>
        <Button size="sm" variant={adminView ? 'primary' : 'secondary'} onclick={() => showList(true)} aria-pressed={adminView} disabled={busy}>Toutes les pages</Button>
      </nav>
    {/if}
    {#if listError}
      <Alert tone="error" title={listError}>
        {#snippet actions()}<Button size="sm" variant="secondary" onclick={() => showList(adminView)} disabled={busy}>Réessayer</Button>{/snippet}
      </Alert>
    {/if}
    {#if entries}
      {#if entries.length}
        <ul class="page-list" role="list">
          {#each entries as entry (entry.id)}
            <li>
              <Link href={'/p/' + entry.id}>{entry.title}</Link>
              <div class="page-actions">
                <Button size="sm" variant="secondary" onclick={() => copy(entry)}>Copier le lien</Button>
                <Button size="sm" variant="danger" onclick={() => remove(entry)} disabled={busy}>Supprimer</Button>
              </div>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty-state">Aucune page publiée.</p>
      {/if}
    {/if}
    {#if copyStatus}<Alert title={copyStatus} />{/if}
  </Card>
</main>
