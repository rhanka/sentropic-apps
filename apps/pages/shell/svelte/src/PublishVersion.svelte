<script lang="ts">
  // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
  import { Alert, Button, Input, Modal } from '@sentropic/design-system-svelte';
  import { v0Pages } from './api.ts';
  import { translate } from './locale.ts';
  import PageUploadFile, { uploadFileError } from './PageUploadFile.svelte';

  let { pageId, pageTitle, onclose, onpublished }: {
    pageId: string;
    pageTitle: string;
    onclose: () => void;
    onpublished: () => void;
  } = $props();
  let title = $state('');
  let files = $state<File[]>([]);
  let busy = $state(false);
  let error = $state('');
  const file = $derived(files[0]);
  const fileError = $derived(uploadFileError(file));

  async function publish(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !file || fileError) return;
    busy = true;
    error = '';
    try {
      await v0Pages.publish(title.trim(), file, pageId);
      onpublished();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : $translate('Impossible de publier la nouvelle version.', 'The new version could not be published.');
    } finally {
      busy = false;
    }
  }
</script>

<Modal open title={$translate('Publier une nouvelle version', 'Publish a new version')}
  closeLabel={$translate('Fermer', 'Close')} dismissible={!busy} onclose={() => { if (!busy) onclose(); }}>
  <form class="field-stack" onsubmit={publish}>
    <Input label={$translate('Nouveau titre (facultatif)', 'New title (optional)')} placeholder={pageTitle} bind:value={title} maxlength={200} disabled={busy} />
    <PageUploadFile bind:files {busy} />
    {#if error}<Alert tone="error" title={error} />{/if}
    <Button type="submit" disabled={busy || !file || !!fileError}>{$translate('Publier la version', 'Publish version')}</Button>
  </form>
</Modal>
