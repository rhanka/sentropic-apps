<script lang="ts">
  import { AppChrome, ThemeProvider } from '@sentropic/design-system-svelte';
  import { entropicTheme } from '@sentropic/design-system-themes';
  import { artifactId } from './api.ts';
  import { locale, setLocale, translate } from './locale.ts';
  import Reader from './Reader.svelte';
  import Upload from './Upload.svelte';

  const reader = document.body.dataset.mode === 'artifact';
  const standalone = !!artifactId && new URLSearchParams(location.search).get('view') === 'page';
  let mobileMenuOpen = $state(false);

  $effect(() => { document.documentElement.lang = $locale; });
</script>

<ThemeProvider theme={entropicTheme}>
  {#snippet children()}
    <div class="app-surface">
      {#if !standalone}
        <AppChrome
          brandName="SENT"
          productName="Pages"
          logoSrc="/SENT-logo-squared.svg"
          locale={$locale}
          onLocaleChange={setLocale}
          localeLabel={$translate('Langue', 'Language')}
          menuLabel={$translate('Menu de navigation', 'Navigation menu')}
          {mobileMenuOpen}
          onMobileMenuToggle={() => { mobileMenuOpen = !mobileMenuOpen; }}
        />
      {/if}
      {#if reader}<Reader {standalone} />{:else}<Upload />{/if}
    </div>
  {/snippet}
</ThemeProvider>
