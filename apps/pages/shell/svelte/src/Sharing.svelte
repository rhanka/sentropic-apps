<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, Card, Input } from '@sentropic/design-system-svelte';
  import type { PageAccessChange, PageAccessEntry, SharePerson } from '../../../core/src/ports/pages.ts';
  import { pageError, sharing } from './api.ts';
  import { translate } from './locale.ts';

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
        person_not_shareable: $translate('Impossible d’identifier ce compte. Saisissez son adresse e-mail exacte.', 'Could not identify this account. Enter its exact email address.'),
        rate_limited: $translate('Trop de recherches. Réessayez plus tard.', 'Too many searches. Try again later.'),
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

<Card class="panel" aria-label={$translate('Partager la page', 'Share page')}>
  {#if error}<Alert tone="error" title={error} />{/if}
  <form class="field-stack" onsubmit={lookup}>
    <Input label={$translate('Nom ou e-mail', 'Name or email')} type="search" bind:value={query} minlength={2} maxlength={254} required />
    <Button type="submit" disabled={busy || query.trim().length < 2}>{$translate('Rechercher', 'Search')}</Button>
  </form>
  {#if matches?.length}
    <ul class="access-list" aria-label={$translate('Résultats de recherche', 'Search results')}>
      {#each matches as person (person.userRef)}
        <li>{person.displayName} {person.emailHint}
          {#if person.requiresEmail}
            <span>{$translate('Saisissez l’adresse e-mail exacte pour confirmer.', 'Enter the exact email address to confirm.')}</span>
          {:else}
            <Button size="sm" variant="secondary" onclick={() => change({ userRef: person.userRef })} disabled={busy}>{$translate('Ajouter', 'Add')}</Button>
          {/if}
        </li>
      {/each}
    </ul>
  {:else if matches}
    <p>{$translate('Aucun résultat.', 'No results.')}</p>
  {/if}
  <form class="field-stack" onsubmit={(event) => { event.preventDefault(); change({ email: email.trim() }); }}>
    <Input label={$translate('Adresse e-mail exacte', 'Exact email address')} inputmode="email" bind:value={email} maxlength={254} required />
    <Button type="submit" disabled={busy}>{$translate('Ajouter par e-mail', 'Add by email')}</Button>
  </form>
  <h2>{$translate('Personnes ayant accès', 'People with access')}</h2>
  <ul class="access-list" aria-label={$translate('Accès accordés', 'Granted access')}>
    {#each access as entry (entry.grantId)}
      <li>{entry.displayName} {entry.emailHint}{entry.pending ? $translate(' (en attente de connexion)', ' (awaiting sign-in)') : ''}
        <Button size="sm" variant="secondary" onclick={() => change({ revoke: entry.grantId })} disabled={busy}>{$translate('Retirer', 'Remove')}</Button>
      </li>
    {/each}
  </ul>
</Card>
