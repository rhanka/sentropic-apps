<script lang="ts">
  import { onMount } from 'svelte';
  import type { PageAccessChange, PageAccessEntry, SharePerson } from '../../../core/src/ports/pages.ts';
  import { pageError, sharing } from './api.ts';

  let query = $state('');
  let email = $state('');
  let matches = $state<SharePerson[]>();
  let access = $state<PageAccessEntry[]>([]);
  let busy = $state(false);
  let error = $state('');

  async function run(action: () => Promise<void>, fallback: string) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error = pageError(cause, fallback, {
        invalid_email: 'Saisissez une adresse e-mail valide.',
        person_not_shareable: 'Impossible d’identifier ce compte. Essayez la recherche par nom.',
      });
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void run(async () => { access = await sharing.listAccess(); }, 'Impossible de charger les accès.');
  });

  function lookup(event: SubmitEvent) {
    event.preventDefault();
    void run(async () => {
      matches = undefined;
      matches = await sharing.lookupPeople(query.trim());
    }, 'La recherche a échoué.');
  }

  function change(input: PageAccessChange) {
    void run(async () => {
      await sharing.setAccess(input);
      access = await sharing.listAccess();
      if ('email' in input) email = '';
    }, 'Impossible de modifier le partage.');
  }
</script>

<details>
  <summary>Partager</summary>
  {#if error}<p role="alert">{error}</p>{/if}
  <form onsubmit={lookup}>
    <label>Nom ou e-mail <input type="search" bind:value={query} minlength="2" maxlength="120" required /></label>
    <button type="submit" disabled={busy || query.trim().length < 2}>Rechercher</button>
  </form>
  {#if matches?.length}
    <ul aria-label="Résultats de recherche">
      {#each matches as person (person.userRef)}
        <li>{person.displayName} {person.emailHint}
          <button type="button" onclick={() => change({ userRef: person.userRef })} disabled={busy}>Ajouter</button>
        </li>
      {/each}
    </ul>
  {:else if matches}
    <p>Aucun résultat.</p>
  {/if}
  <form onsubmit={(event) => { event.preventDefault(); change({ email: email.trim() }); }}>
    <label>Adresse e-mail exacte <input type="email" bind:value={email} maxlength="254" required /></label>
    <button type="submit" disabled={busy}>Ajouter par e-mail</button>
  </form>
  <h2>Personnes ayant accès</h2>
  <ul aria-label="Accès accordés">
    {#each access as entry (entry.grantId)}
      <li>{entry.displayName} {entry.emailHint}{entry.pending ? ' (en attente de connexion)' : ''}
        <button type="button" onclick={() => change({ revoke: entry.grantId })} disabled={busy}>Retirer</button>
      </li>
    {/each}
  </ul>
</details>
