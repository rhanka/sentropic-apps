<script>
  // One page at a time, with the design system's navigation pane (a native popover on a phone). Words are in content.js.
  import { Badge, CodeSnippet, Header, LanguageToggle, NavShell, NavSection, NavItem } from "@sentropic/design-system-svelte";
  import { Menu, Moon, Sun, X } from "@lucide/svelte";
  import { tools, images, words, SERVER, CLIENT } from "./content.js";
  let { logo } = $props();
  const tones = { ok: "success", signInOnly: "info", untried: "neutral", test: "info", no: "neutral" };
  const say = (v, l) => (typeof v === "string" ? v : v?.[l]);
  const of = (g) => tools.filter((o) => o.group === g);
</script>

{#snippet brand()}<a class="brand" href="https://pages.sent-tech.ca/" aria-label="Sentropic Pages"><img src={logo} alt="" width="32" height="32" /><span><b>Sentropic</b><small>Pages</small></span></a>{/snippet}
{#snippet actions()}
  <button type="button" class="tool" id="theme" aria-label={words.fr.theme}><span class="moon"><Moon size={18} /></span><span class="sun"><Sun size={18} /></span></button>
  <LanguageToggle locale="fr" label={words.fr.language} selectId="language" />
{/snippet}
{#snippet code(value, m, language)}<CodeSnippet code={value} {language} copyLabel={m.copy} copiedLabel={m.copied} />{/snippet}

<Header hostMode="preserve" label={words.fr.header} logo={brand} {actions} />
{#each ["fr", "en"] as l (l)}
  {@const m = words[l]}
  <div lang={l} data-language={l}>
    <div class="bar"><button type="button" popovertarget={`${l}-pane`}><Menu size={18} aria-hidden="true" /><span class="here">{m.before}</span></button></div>
    <div class="frame">
      <div class="pane" id={`${l}-pane`} popover>
        <button type="button" class="close" popovertarget={`${l}-pane`} popovertargetaction="hide" aria-label={m.close}><X size={18} /></button>
        <NavShell label={m.toc}><nav aria-label={m.toc}>
          <NavItem href={`#${l}-before`} title={m.before} />
          {#each ["chat", "cli"] as g (g)}<NavSection label={m[g]} as="h2">{#each of(g) as o (o.id)}<NavItem href={`#${l}-${o.id}`} title={o.name} caption={o.status === "no" ? m.no : undefined} />{/each}</NavSection>{/each}
          <NavItem href={`#${l}-first`} title={m.first} />
          <NavItem href={`#${l}-help`} title={m.help} />
        </nav></NavShell>
      </div>
      <main>
        <section id={`${l}-before`} tabindex="-1"><h1>{m.title}</h1><p class="intro">{m.intro}</p><h2>{m.before}</h2>
          <ol><li><p>{m.before1}</p><p><a class="link" href="https://pages.sent-tech.ca/">{m.open}</a></p></li>
            <li><p>{m.before2}</p><div class="named"><p class="name">{m.server}</p>{@render code(SERVER, m)}</div><div class="named"><p class="name">{m.client}</p>{@render code(CLIENT, m)}</div></li>
            <li><p>{m.before3}</p></li></ol>
        </section>
        {#each tools as o (o.id)}
          <section id={`${l}-${o.id}`} tabindex="-1"><h1>{o.name}</h1>
            <p class="status"><Badge tone={tones[o.status]}>{m[o.status]}</Badge> <span>{m.statuses[o.status]}</span></p>
            {#if o.steps.length}<ol>{#each o.steps as e, i (i)}<li><h2>{say(e.title, l)}</h2>
              {#if e.before}<p>{say(e.before, l)}</p>{/if}
              {#if e.code}{@render code(say(e.code, l), m, e.language)}{/if}
              {#if e.between}<p>{say(e.between, l)}</p>{/if}
              {#if e.code2}{@render code(say(e.code2, l), m)}{/if}
              {#if e.text}<p>{say(e.text, l)}</p>{/if}
              {#each (images[o.id] ?? []).filter((x) => x.step === i) as x (x.file)}<figure><a href={`images/${x.file}`}><img src={`images/${x.file}`} alt={say(x.alt, l)} loading="lazy" /></a><figcaption>{say(x.alt, l)}</figcaption></figure>{/each}
            </li>{/each}</ol>{/if}
          </section>
        {/each}
        <section id={`${l}-first`} tabindex="-1"><h1>{m.first}</h1><p>{m.firstText}</p>{@render code(m.example, m)}<p>{m.firstEnd}</p></section>
        <section id={`${l}-help`} tabindex="-1"><h1>{m.help}</h1><dl>{#each m.list as [q, r] (q)}<dt>{q}</dt><dd>{r}</dd>{/each}</dl></section>
      </main>
    </div>
  </div>
{/each}

<style>
  :global(body) { margin: 0; background: var(--st-semantic-surface-default); color: var(--st-semantic-text-primary); font-family: var(--st-font-family-sans, Inter, system-ui, sans-serif); line-height: 1.6; }
  :global(.st-header) { position: sticky; top: 0; z-index: 10; min-height: 4rem; box-sizing: border-box; padding: 0 1.5rem; background: var(--st-semantic-surface-default); border-bottom: 1px solid var(--st-semantic-border-subtle); }
  :global(html[lang="fr"] [data-language="en"]), :global(html[lang="en"] [data-language="fr"]) { display: none; }
  .brand { display: inline-flex; align-items: center; gap: .75rem; color: inherit; text-decoration: none; }
  .brand span { display: grid; line-height: 1.1; } .brand small { color: var(--st-semantic-text-secondary); font-weight: 650; font-size: .75rem; }
  .tool { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; border: 1px solid var(--st-semantic-border-subtle); border-radius: 6px; background: var(--st-semantic-surface-default); color: var(--st-semantic-text-secondary); cursor: pointer; }
  .tool:focus-visible { outline: 2px solid var(--st-semantic-border-interactive, currentColor); outline-offset: 2px; }
  .sun { display: none; } .moon, .sun { line-height: 0; }
  :global(html[data-color-mode="dark"]) .sun { display: inline; } :global(html[data-color-mode="dark"]) .moon { display: none; }
  .name { font-weight: 600; margin: .75rem 0 .25rem; } .link { color: var(--st-semantic-text-link, var(--st-semantic-action-primary)); }
  :global(html .st-codeSnippet), :global(html .st-codeSnippet .st-codeSnippet__code) { white-space: pre-wrap; overflow-wrap: anywhere; } :global(html .st-codeSnippet__wrapper .st-codeSnippet) { padding-right: 6.5rem; max-height: none; }
  figure { margin: 1rem 0 0; } figure img { display: block; max-width: 100%; height: auto; border: 1px solid var(--st-semantic-border-subtle); } figcaption { color: var(--st-semantic-text-secondary); font-size: .875rem; margin-top: .5rem; }
  dt { font-weight: 600; margin-top: 1.25rem; } dd { margin: .25rem 0 0; }
  @media (max-width: 600px) { :global(html .st-codeSnippet__wrapper) { display: flex; flex-direction: column; } :global(html .st-codeSnippet__wrapper .st-codeSnippet__copy) { order: -1; position: static; align-self: flex-end; margin-bottom: .25rem; } .named .name { margin-bottom: -2rem; padding-right: 6rem; min-height: 2rem; } :global(html .st-codeSnippet__wrapper .st-codeSnippet) { padding-right: .875rem; } }
  .frame { display: grid; grid-template-columns: 17rem minmax(0, 46rem); gap: 3rem; max-width: 72rem; margin: 0 auto; padding: 0 1.5rem 4rem; }
  .bar, .close { display: none; }
  /* Desktop: the popover is an ordinary fixed pane. */
  .pane[popover] { display: block; position: sticky; inset: auto; top: 4rem; align-self: start; box-sizing: border-box; width: auto; height: calc(100dvh - 4rem); margin: 0; padding: 1.5rem 0; border: 0; overflow: auto; background: transparent; color: inherit; }
  .pane :global(.st-navShell) { border: 0; background: transparent; }
  /* Two temporary repairs of NavItem 0.77.0, to remove with the next design system version: underlined link, dark selected text. */
  .pane :global(a.st-selectableRow) { text-decoration: none; } .pane :global(.st-selectableRow--selected) { color: var(--st-semantic-text-link); }
  .pane :global(.st-navSection) { margin: 1rem 0; }
  main { padding-top: 2rem; min-width: 0; } section { outline: none; scroll-margin-top: 10rem; } :global(html:not([data-ready])) section { margin-bottom: 4rem; } :global(html[data-ready]) section:not([data-here]) { display: none; }
  h1 { font-size: 1.75rem; line-height: 1.2; margin: 0 0 1rem; } h2 { font-size: 1.125rem; margin: 0 0 .5rem; } .intro { font-size: 1.125rem; margin: 0 0 2rem; }
  .status { color: var(--st-semantic-text-secondary); margin: 0 0 2rem; } .link { color: var(--st-semantic-text-link); }
  ol { margin: 0; padding-left: 1.5rem; } li { margin-bottom: 2rem; padding-left: .25rem; } li::marker { font-weight: 600; } p { margin: .5rem 0; }
  @media (max-width: 48rem) {
    :global(.st-header) { padding: 0 1rem; } .frame { display: block; padding: 0 1rem 3rem; } main { padding-top: 1.5rem; }
    .bar { display: block; position: sticky; top: 4rem; z-index: 9; background: var(--st-semantic-surface-default); border-bottom: 1px solid var(--st-semantic-border-subtle); }
    .bar button { display: flex; align-items: center; gap: .75rem; width: 100%; min-height: 44px; padding: 0 1rem; border: 0; background: none; color: inherit; font: inherit; font-weight: 600; text-align: left; }
    .pane[popover] { position: fixed; inset: 0 auto 0 0; width: min(20rem, 86vw); height: 100dvh; padding: 3.5rem .75rem 1rem; background: var(--st-semantic-surface-default); border-right: 1px solid var(--st-semantic-border-subtle); }
    .pane[popover]:not(:popover-open) { display: none; } .pane::backdrop { background: rgb(0 0 0 / .45); }
    .close { display: inline-flex; align-items: center; justify-content: center; position: absolute; top: .5rem; right: .5rem; width: 44px; height: 44px; border: 0; background: none; color: inherit; }
  }
</style>
