<script lang="ts">
  import { onMount } from 'svelte';
  import type { ArtifactScope, Asset, Workspace } from '../../../core/src/ports/pages.ts';
  import { bundleError } from '../../../core/src/ports/profile.ts';
  import { loginUrl, pages, siteLogin, type SiteAccount } from './api.ts';
  import PersonalPages from './PersonalPages.svelte';

  let loaded = $state(false);
  let account = $state<SiteAccount | null>(null);
  let workspaces = $state<Workspace[]>([]);
  let workspaceRef = $state('');
  let title = $state('');
  let scope = $state<ArtifactScope>();
  let uploadUrl = $state('');
  let assets = $state<Asset[]>();
  let publishedUrl = $state('');
  let busy = $state(false);
  let error = $state('');
  let copied = $state(false);
  const validation = $derived(assets ? bundleError(assets, true) : '');

  async function run(action: () => Promise<void>) {
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Pages request failed.';
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void run(async () => {
      try {
        account = await siteLogin.siteAccount();
      } catch {
        error = 'Impossible de vérifier votre connexion.';
      } finally {
        loaded = true;
      }
      if (account?.approved && account.admin === undefined) {
        workspaces = (await pages.workspaces_list()).filter((workspace) => workspace.canPublish);
      }
    });
  });

  function prepare(event: SubmitEvent) {
    event.preventDefault();
    void run(async () => {
      const { artifactId } = await pages.artifacts_ensure({ workspaceRef, title: title.trim() });
      const nextScope = { artifactId, workspaceRef };
      const { url } = await pages.artifacts_create_upload_page(nextScope);
      const uploadPage = new URL(url, location.origin);
      if (uploadPage.origin !== location.origin) throw new Error('Upload page must open on the Pages site.');
      scope = nextScope;
      uploadUrl = uploadPage.href;
    });
  }

  function review() {
    if (!scope) return;
    const currentScope = scope;
    assets = undefined;
    void run(async () => { assets = await pages.artifacts_list_assets(currentScope); });
  }

  function publish() {
    if (!scope || !assets || validation) return;
    const input = { ...scope, assets };
    void run(async () => {
      try {
        const { url } = await pages.artifacts_publish_bundle_v2(input);
        const expected = `https://${input.artifactId}.${location.host}/`;
        if (url !== expected) throw new Error('Pages returned an invalid publication link.');
        publishedUrl = url;
      } catch (cause) {
        // Require a fresh list if the staged bundle changed in the upload tab.
        assets = undefined;
        throw cause;
      }
    });
  }

  async function copyLink() {
    copied = false;
    try {
      await navigator.clipboard.writeText(publishedUrl);
      copied = true;
    } catch {
      error = 'Select and copy the Pages link below.';
    }
  }
</script>

{#if account && account.admin !== undefined}
  <PersonalPages {account} />
{:else}
<main lang={loaded && !account ? 'fr' : undefined}>
  <h1>Pages</h1>
  {#if account}
    <p>{account.displayName} · {account.email}</p>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if publishedUrl}
    <section>
      <h2>Page published</h2>
      <label>Pages link <input type="url" value={publishedUrl} readonly></label>
      <button type="button" onclick={copyLink}>Copy Pages link</button>
      {#if copied}<p role="status">Link copied.</p>{/if}
      <a href={publishedUrl}>Open published page</a>
    </section>
  {:else if scope}
    <section>
      <h2>Upload files</h2>
      <a href={uploadUrl} target="_blank" rel="noopener">Open upload page</a>
      <button type="button" onclick={review} disabled={busy}>Review files</button>
      {#if assets}
        <ul aria-label="Staged files">
          {#each assets as asset (asset.path)}<li>{asset.path}</li>{/each}
        </ul>
        {#if validation}<p role="status">{validation}</p>{/if}
        <button type="button" onclick={publish} disabled={busy || !!validation}>Publish page</button>
      {/if}
    </section>
  {:else if loaded && !account}
    <a href={loginUrl()}>Se connecter</a>
  {:else if account?.approved && workspaces.length}
    <form onsubmit={prepare}>
      <h2>Publish a page</h2>
      <label>Workspace
        <select bind:value={workspaceRef} required>
          <option value="">Choose a workspace</option>
          {#each workspaces as workspace (workspace.ref)}
            <option value={workspace.ref}>{workspace.name}</option>
          {/each}
        </select>
      </label>
      <label>Title <input bind:value={title} required></label>
      <button type="submit" disabled={busy || !workspaceRef || !title.trim()}>Prepare upload</button>
    </form>
  {:else if loaded}
    <p>Publishing access is unavailable for this account.</p>
  {/if}
</main>
{/if}
