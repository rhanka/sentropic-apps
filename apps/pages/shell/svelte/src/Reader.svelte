<script lang="ts">
  import { onMount } from 'svelte';
  import { canComment, type ArtifactSession, type Comment, type ReaderGate } from '../../../core/src/ports/pages.ts';
  import { pages, siteLogin } from './api.ts';
  import { controlReaderBridge } from './reader-bridge.ts';

  let session = $state<ArtifactSession>();
  let gate = $state<ReaderGate>();
  let bridge = $state<HTMLIFrameElement>();
  let reading = $state(false);
  let comments = $state<Comment[]>([]);
  let text = $state('');
  let saving = $state(false);
  let error = $state('');
  let commentError = $state('');
  let handleMessage: ((event: MessageEvent) => Promise<void>) | undefined;
  const sandbox = 'allow-scripts allow-same-origin';

  onMount(() => {
    const onMessage = (event: MessageEvent) => { void handleMessage?.(event); };
    window.addEventListener('message', onMessage);
    void load();
    return () => window.removeEventListener('message', onMessage);
  });

  async function load() {
    try {
      const current = await siteLogin.artifactSession();
      if (!current) {
        location.replace('/_session/start');
        return;
      }
      if (!current.canRead) {
        error = 'You do not have access to this page.';
        return;
      }
      session = current;
      const access = await pages.readerGate();
      handleMessage = controlReaderBridge(
        () => bridge,
        { artifactId: current.artifactId, releaseId: access.releaseId, targetOrigin: access.targetOrigin, channel: 'stable' },
        pages,
        () => { reading = true; },
        () => { reading = false; error = 'The reader could not open this page.'; },
      );
      gate = access;
    } catch {
      error = 'The reader could not open this page.';
    }
    if (session) {
      try {
        comments = await pages.listComments();
      } catch {
        commentError = 'Comments could not be loaded.';
      }
    }
  }

  async function consent() {
    if (!gate || saving) return;
    saving = true;
    error = '';
    try {
      await pages.grantReaderConsent();
      gate.consentRequired = false;
    } catch {
      error = 'Reader consent could not be saved.';
    } finally {
      saving = false;
    }
  }

  async function post(event: SubmitEvent) {
    event.preventDefault();
    if (!session || !canComment(session) || !text.trim() || saving) return;
    saving = true;
    commentError = '';
    try {
      const comment = await pages.postComment({ target: { kind: 'artifact', id: session.artifactId }, text: text.trim() });
      comments = [...comments, comment];
      text = '';
    } catch {
      commentError = 'The comment could not be posted.';
    } finally {
      saving = false;
    }
  }
</script>

<main>
  <header>
    <h1>Pages</h1>
    {#if session}<p>{session.account.displayName} · {session.account.email}</p>{/if}
  </header>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if gate?.consentRequired}
    <section>
      <h2>Reader consent</h2>
      <p>Allow this published page to open in the Pages reader.</p>
      <button type="button" onclick={consent} disabled={saving}>Allow reader</button>
    </section>
  {:else if gate}
    <iframe bind:this={bridge} title="Reader bridge" src={gate.targetOrigin + '/_reader/bridge'} {sandbox} hidden></iframe>
    {#if reading}
      <iframe class="published-page" title="Published page" src={gate.targetOrigin + '/index.html'} {sandbox}></iframe>
    {/if}
  {/if}
  {#if session}
    <section>
      <h2>Comments</h2>
      {#if commentError}<p role="alert">{commentError}</p>{/if}
      <ul aria-label="Comments">
        {#each comments as comment (comment.id)}
          <li><strong>{comment.author}</strong><p>{comment.text}</p></li>
        {/each}
      </ul>
      {#if canComment(session)}
        <form onsubmit={post}>
          <label>Comment <textarea bind:value={text} maxlength="4000" required></textarea></label>
          <button type="submit" disabled={saving || !text.trim()}>Post comment</button>
        </form>
      {/if}
    </section>
  {/if}
</main>
