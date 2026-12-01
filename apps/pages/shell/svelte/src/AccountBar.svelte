<script lang="ts">
  import { Alert, Button } from '@sentropic/design-system-svelte';
  import type { Account } from '../../../core/src/ports/pages.ts';
  import { logout, pageError } from './api.ts';

  let { account }: { account: Account } = $props();
  let signingOut = $state(false);
  let error = $state('');

  async function signOut() {
    signingOut = true;
    error = '';
    try {
      await logout();
    } catch (cause) {
      error = pageError(cause, 'Impossible de se déconnecter.');
      signingOut = false;
    }
  }
</script>

<div class="account-bar">
  <span>{account.displayName} · {account.email}</span>
  <Button variant="ghost" size="sm" onclick={signOut} disabled={signingOut}>Se déconnecter</Button>
</div>
{#if error}<Alert tone="error" title={error} />{/if}
