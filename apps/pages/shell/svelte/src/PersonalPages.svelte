<script lang="ts">
  import { onMount } from 'svelte';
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

<main lang="fr">
  <header>
    <h1>Pages</h1>
    <AccountBar {account} />
  </header>
  {#if account.approved}
    <section aria-labelledby="publish-heading">
      <h2 id="publish-heading">Publier une page</h2>
      <form onsubmit={publish}>
        <label>Titre <input bind:value={title} maxlength="200" required disabled={busy}></label>
        <label>Fichier HTML ou ZIP
          <input bind:this={fileInput} type="file" accept=".html,.zip" required disabled={busy}>
        </label>
        <button type="submit" disabled={busy}>Publier</button>
      </form>
      {#if uploadError}<p role="alert">{uploadError}</p>{/if}
      {#if publishedUrl}<p role="status">Page publiée. <a href={publishedUrl}>Ouvrir la page</a></p>{/if}
    </section>
  {:else}
    <p>Vérifiez votre adresse e-mail pour publier une page.</p>
  {/if}
  {#if account.admin}
    <nav aria-label="Liste des pages">
      <button type="button" onclick={() => showList(false)} aria-pressed={!adminView} disabled={busy}>Mes pages</button>
      <button type="button" onclick={() => showList(true)} aria-pressed={adminView} disabled={busy}>Toutes les pages</button>
    </nav>
  {/if}
  <section aria-labelledby="pages-heading">
    <h2 id="pages-heading">{adminView ? 'Toutes les pages' : 'Mes pages'}</h2>
    {#if listError}
      <p role="alert">{listError}</p>
      <button type="button" onclick={() => showList(adminView)} disabled={busy}>Réessayer</button>
    {/if}
    {#if entries}
      {#if entries.length}
        <ul class="page-list">
          {#each entries as entry (entry.id)}
            <li>
              <a href={'/p/' + entry.id}>{entry.title}</a>
              <div class="page-actions">
                <button type="button" onclick={() => copy(entry)}>Copier le lien</button>
                <button type="button" onclick={() => remove(entry)} disabled={busy}>Supprimer</button>
              </div>
            </li>
          {/each}
        </ul>
      {:else}
        <p>Aucune page publiée.</p>
      {/if}
    {/if}
    {#if copyStatus}<p role="status">{copyStatus}</p>{/if}
  </section>
</main>
