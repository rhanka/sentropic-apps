<script lang="ts">
  import { onMount } from 'svelte';
  import { canComment, type ArtifactSession, type Comment, type ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, siteLogin, type SiteAccount } from './api.ts';
  import AccountBar from './AccountBar.svelte';
  import Sharing from './Sharing.svelte';
  import { controlReaderBridge } from './reader-bridge.ts';

  let session = $state<ArtifactSession>();
  let account = $state<SiteAccount>();
  let gate = $state<ReaderGate>();
  let bridge = $state<HTMLIFrameElement>();
  let reading = $state(false);
  let handshake = $state(0);
  let comments = $state<Comment[]>([]);
  let text = $state('');
  let saving = $state(false);
  let loadingComments = $state(true);
  let error = $state('');
  let commentError = $state('');
  let handleMessage: ((event: MessageEvent) => Promise<void>) | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const mayPost = $derived(account?.approved ?? (session ? canComment(session) : false));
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
    renewal = setTimeout(() => {
      handshake += 1;
      renew();
    }, 40_000);
  }

  async function load() {
    try {
      let id = artifactId;
      if (id) {
        const current = await siteLogin.siteAccount();
        if (!current) {
          location.replace(loginUrl());
          return;
        }
        account = current;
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
        session = current;
        id = current.artifactId;
      }
      const access = await pages.readerGate();
      handleMessage = controlReaderBridge(
        () => bridge,
        { artifactId: id, releaseId: access.releaseId, targetOrigin: access.targetOrigin, channel: 'stable' },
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
      if (!access.consentRequired) renew();
    } catch (cause) {
      error = artifactId ? pageError(cause, readerError) : readerError;
    }
    if (account || session) {
      try {
        comments = await pages.listComments();
      } catch (cause) {
        commentError = artifactId ? pageError(cause, 'Impossible de charger les commentaires.') : 'Comments could not be loaded.';
      } finally {
        loadingComments = false;
      }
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

  async function post(event: SubmitEvent) {
    event.preventDefault();
    const id = artifactId ?? session?.artifactId;
    if (!id || !mayPost || !text.trim() || saving || loadingComments) return;
    saving = true;
    commentError = '';
    try {
      const comment = await pages.postComment({ target: { kind: 'artifact', id }, text: text.trim() });
      comments = [...comments, comment];
      text = '';
    } catch (cause) {
      commentError = artifactId ? pageError(cause, 'Impossible de publier le commentaire.', {
        rate_limited: 'Vous avez envoyé trop de commentaires. Réessayez dans une minute.',
      }) : 'The comment could not be posted.';
    } finally {
      saving = false;
    }
  }

  async function removeComment(commentId: string) {
    if (saving) return;
    saving = true;
    commentError = '';
    try {
      await pages.deleteComment({ commentId });
      comments = comments.filter(({ id }) => id !== commentId);
    } catch (cause) {
      commentError = pageError(cause, 'Impossible de supprimer le commentaire.', {
        forbidden: 'Seuls l’auteur et les administrateurs peuvent supprimer ce commentaire.',
      });
    } finally {
      saving = false;
    }
  }
</script>

<main lang={artifactId ? 'fr' : undefined}>
  <header>
    <h1>Pages</h1>
    {#if account}
      <a href="/">Accueil</a>
      <AccountBar {account} />
    {/if}
    {#if session}<p>{session.account.displayName} · {session.account.email}</p>{/if}
  </header>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if artifactId && gate?.canShare}<Sharing />{/if}
  {#if gate?.consentRequired}
    <section>
      <h2>{artifactId ? 'Ouvrir la page publiée' : 'Reader consent'}</h2>
      <p>{artifactId ? 'Le contenu publié s’affiche dans un cadre séparé après votre accord.' : 'Allow this published page to open in the Pages reader.'}</p>
      <button type="button" onclick={consent} disabled={saving}>{artifactId ? 'Autoriser la lecture' : 'Allow reader'}</button>
    </section>
  {:else if gate}
    {#key handshake}
      <iframe bind:this={bridge} title={artifactId ? 'Connexion au lecteur' : 'Reader bridge'} src={gate.targetOrigin + '/_reader/bridge'} {sandbox} hidden></iframe>
    {/key}
    {#if reading}
      <iframe class="published-page" title={artifactId ? 'Page publiée' : 'Published page'} src={gate.targetOrigin + '/index.html'} {sandbox} allow="clipboard-write"></iframe>
    {/if}
  {/if}
  {#if account || session}
    <section>
      <h2>{artifactId ? 'Commentaires' : 'Comments'}</h2>
      {#if commentError}<p role="alert">{commentError}</p>{/if}
      <ul class="comments" aria-label={artifactId ? 'Commentaires' : 'Comments'}>
        {#each comments as comment (comment.id)}
          <li>
            <strong>{comment.author}</strong><p>{comment.text}</p>
            {#if account}
              <button type="button" onclick={() => removeComment(comment.id)} disabled={saving}>Supprimer le commentaire</button>
            {/if}
          </li>
        {/each}
      </ul>
      {#if mayPost}
        <form onsubmit={post}>
          <label>{artifactId ? 'Commentaire' : 'Comment'} <textarea bind:value={text} maxlength="4000" required></textarea></label>
          <button type="submit" disabled={saving || loadingComments || !text.trim()}>{artifactId ? 'Publier le commentaire' : 'Post comment'}</button>
        </form>
      {/if}
    </section>
  {/if}
</main>
