<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, Card, CommentAuthorship, CommentComposer, Link } from '@sentropic/design-system-svelte';
  import { canComment, COMMENT_MAX_CHARS, type ArtifactSession, type Comment, type ReaderGate } from '../../../core/src/ports/pages.ts';
  import { artifactId, grantPageConsent, loginUrl, pageError, pages, siteLogin, type SiteAccount } from './api.ts';
  import AccountBar from './AccountBar.svelte';
  import { locale, translate } from './locale.ts';
  import Sharing from './Sharing.svelte';
  import { controlReaderBridge } from './reader-bridge.ts';

  let { standalone }: { standalone: boolean } = $props();
  let session = $state<ArtifactSession>();
  let account = $state<SiteAccount>();
  let gate = $state<ReaderGate>();
  let bridge = $state<HTMLIFrameElement>();
  let reading = $state(false);
  let handshake = $state(0);
  let comments = $state<Comment[]>([]);
  let saving = $state(false);
  let loadingComments = $state(true);
  let error = $state('');
  let commentError = $state('');
  let sharingOpen = $state(false);
  let pageActionBusy = $state(false);
  let pageActionError = $state('');
  let copied = $state(false);
  let handleMessage: ((event: MessageEvent) => Promise<void>) | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const mayPost = $derived(account?.approved ?? (session ? canComment(session) : false));
  const dateFormat = $derived(new Intl.DateTimeFormat($locale, { dateStyle: 'medium' }));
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
    if (!standalone && (account || session)) {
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

  function commentAuthor(id: string, displayLabel: string) {
    return { actorId: id, kind: 'human' as const, displayLabel, color: '' };
  }

  async function post(text: string) {
    const id = artifactId ?? session?.artifactId;
    if (!id || !mayPost || saving || loadingComments) return;
    if (text.length > COMMENT_MAX_CHARS) {
      throw new Error(artifactId ? $translate(`Le commentaire est limité à ${COMMENT_MAX_CHARS} caractères.`, `Comments are limited to ${COMMENT_MAX_CHARS} characters.`) : `Comments are limited to ${COMMENT_MAX_CHARS} characters.`);
    }
    saving = true;
    commentError = '';
    try {
      const comment = await pages.postComment({ target: { kind: 'artifact', id }, text });
      comments = [...comments, comment];
    } catch (cause) {
      throw new Error(artifactId ? pageError(cause, $translate('Impossible de publier le commentaire.', 'The comment could not be posted.'), {
        rate_limited: $translate('Vous avez envoyé trop de commentaires. Réessayez dans une minute.', 'You sent too many comments. Try again in a minute.'),
      }) : 'The comment could not be posted.');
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

  async function copyPage() {
    copied = false;
    pageActionError = '';
    try {
      await navigator.clipboard.writeText(new URL(location.pathname, location.origin).href);
      copied = true;
    } catch {
      pageActionError = $translate('Impossible de copier le lien.', 'The link could not be copied.');
    }
  }

  async function removePage() {
    if (!artifactId || !gate?.page?.canDelete || pageActionBusy || !window.confirm($translate(
      `Supprimer « ${gate.page.title} » et ses commentaires ?`, `Delete “${gate.page.title}” and its comments?`,
    ))) return;
    pageActionBusy = true;
    pageActionError = '';
    try {
      await pages.artifacts_delete({ artifactId, workspaceRef: 'personal' });
      location.assign('/');
    } catch (cause) {
      pageActionError = pageError(cause, $translate('Impossible de supprimer la page.', 'The page could not be deleted.'));
      pageActionBusy = false;
    }
  }
</script>

<main class="reader" class:standalone lang={artifactId ? undefined : 'en'}>
  {#if !standalone && (account || session)}
    <header class="reader-header">
      {#if account}
        <div class="workspace-header">
          <Link href="/">{$translate('Accueil', 'Home')}</Link>
          <AccountBar {account} />
        </div>
      {:else if session}
        <span>{session.account.displayName} · {session.account.email}</span>
      {/if}
      {#if gate?.page}
        <h1>{gate.page.title}</h1>
        <p class="field-hint">{gate.page.author} · <time datetime={gate.page.createdAt}>{dateFormat.format(Date.parse(gate.page.createdAt))}</time></p>
        <div class="page-actions">
          <Button size="sm" variant="secondary" onclick={copyPage}>{$translate('Copier le lien', 'Copy link')}</Button>
          <Link href={location.pathname + '?view=page'} target="_blank" rel="noopener">{$translate('Ouvrir seule', 'Open on its own')}</Link>
          {#if gate.canShare}
            <Button size="sm" variant="secondary" aria-expanded={sharingOpen} aria-controls="sharing-panel" onclick={() => { sharingOpen = !sharingOpen; }}>{$translate('Partager', 'Share')}</Button>
          {/if}
          {#if gate.page.canDelete}
            <Button size="sm" variant="danger" disabled={pageActionBusy} onclick={removePage}>{$translate('Supprimer', 'Delete')}</Button>
          {/if}
        </div>
        {#if copied}<Alert tone="success" title={$translate('Lien copié.', 'Link copied.')} />{/if}
        {#if pageActionError}<Alert tone="error" title={pageActionError} />{/if}
      {/if}
    </header>
    {#if artifactId && gate?.canShare}
      <div class="sharing-panel" id="sharing-panel" hidden={!sharingOpen}>
        {#if sharingOpen}<Sharing />{/if}
      </div>
    {/if}
  {/if}
  {#if error}<Alert class="reader-error" tone="error" title={error} />{/if}
  <div class="reader-layout">
    <div class="reader-content">
      {#if gate?.consentRequired}
        <Card class="panel" aria-labelledby="reader-heading">
          <h2 id="reader-heading">{artifactId ? $translate('Ouvrir la page publiée', 'Open the published page') : 'Reader consent'}</h2>
          <p>{artifactId ? $translate('Le contenu publié s’affiche dans un cadre séparé après votre accord.', 'Published content loads in a separate frame after you give consent.') : 'Allow this published page to open in the Pages reader.'}</p>
          <Button onclick={consent} disabled={saving}>{artifactId ? $translate('Autoriser la lecture', 'Allow reader') : 'Allow reader'}</Button>
        </Card>
      {:else if gate}
        {#key handshake}
          <iframe bind:this={bridge} title={artifactId ? 'Connexion au lecteur' : 'Reader bridge'} src={gate.targetOrigin + '/_reader/bridge'} {sandbox} hidden></iframe>
        {/key}
        {#if reading}
          <iframe class="published-page" title={artifactId ? 'Page publiée' : 'Published page'} src={gate.targetOrigin + '/index.html'} {sandbox} allow="clipboard-write"></iframe>
        {/if}
      {/if}
    </div>
    {#if !standalone && (account || session)}
      {@const author = account ?? session?.account}
      {@const commentsLabel = artifactId ? $translate('Commentaires', 'Comments') : 'Comments'}
      <Card class="panel comments-panel" aria-labelledby="comments-heading">
        <h2 id="comments-heading">{commentsLabel}</h2>
        {#if commentError}<Alert tone="error" title={commentError} />{/if}
        <ul class="comments" role="list" aria-label={commentsLabel}>
          {#each comments as comment (comment.id)}
            <li>
              <CommentAuthorship author={commentAuthor(comment.id, comment.author)} />
              <p>{comment.text}</p>
              {#if account}
                <Button size="sm" variant="danger" onclick={() => removeComment(comment.id)} disabled={saving}>{$translate('Supprimer le commentaire', 'Delete comment')}</Button>
              {/if}
            </li>
          {/each}
        </ul>
        {#if mayPost && author}
          <CommentComposer
            author={commentAuthor(author.email, author.displayName)}
            label={artifactId ? $translate('Commentaire', 'Comment') : 'Comment'}
            placeholder={artifactId ? $translate('Ajouter un commentaire…', 'Add a comment…') : 'Add a comment…'}
            submitLabel={artifactId ? $translate('Publier le commentaire', 'Post comment') : 'Post comment'}
            autofocus={false}
            trapFocus={false}
            disabled={loadingComments}
            submitting={saving}
            onSubmit={post}
          />
        {/if}
      </Card>
    {/if}
  </div>
</main>
