<script>
  import { Accordion, Badge, CodeSnippet, Header, LanguageToggle, TableOfContents } from "@sentropic/design-system-svelte";
  import { Moon, Sun } from "@lucide/svelte";
  import { tools, images, words, SERVER, CLIENT } from "./content.js";
  let { logo } = $props();
  const tones = { ok: "success", test: "info", no: "neutral" };
  const say = (v, l) => (typeof v === "string" ? v : v?.[l]);
  const ready = (g) => tools.filter((o) => o.group === g && o.status !== "no");
  const later = (g) => tools.filter((o) => o.group === g && o.status === "no").map((o) => o.name).join(", ");
  const links = (l) => [
    { id: `${l}-before`, label: words[l].before },
    ...["cli", "chat"].flatMap((g) => [{ id: `${l}-${g}`, label: words[l][g] }, ...ready(g).map((o) => ({ id: `${l}-${o.id}`, label: o.name, level: 2 })), { id: `${l}-${g}-later`, label: words[l].no, level: 2 }]),
    { id: `${l}-first`, label: words[l].first }, { id: `${l}-help`, label: words[l].help }];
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
  <div class="frame" lang={l} data-language={l}>
    <aside><TableOfContents title={m.toc} items={links(l)} /></aside>
    <main>
      <h1>{m.title}</h1>
      <p class="intro">{m.intro}</p>
      <div class="phone-toc"><Accordion items={[{ id: `${l}-toc`, title: m.toc, content: "" }]} /><div id={`st-accordion-panel-${l}-toc`} role="region" aria-labelledby={`st-accordion-trigger-${l}-toc`} hidden><TableOfContents items={links(l)} /></div></div>
      <section id={`${l}-before`}><h2>{m.before}</h2>
        <ol><li><p>{m.before1}</p><p><a class="link" href="https://pages.sent-tech.ca/">{m.open}</a></p></li>
          <li><p>{m.before2}</p><p class="name">{m.server}</p>{@render code(SERVER, m)}<p class="name">{m.client}</p>{@render code(CLIENT, m)}</li></ol>
      </section>
      <ul class="statuses">{#each m.statuses.filter(([s]) => s !== "no" && tools.some((o) => o.status === s)) as [s, text] (s)}<li><Badge tone={tones[s]}>{m[s]}</Badge> <span>{text}</span></li>{/each}</ul>
      {#each ["cli", "chat"] as g (g)}
        <section id={`${l}-${g}`}><h2>{m[g]}</h2>
          {#each ready(g) as o (o.id)}
            <article id={`${l}-${o.id}`}><h3>{o.name} <Badge tone={tones[o.status]}>{m[o.status]}</Badge></h3>
              <ol>{#each o.steps as e, i (i)}<li><h4>{say(e.title, l)}</h4>
                {#if e.before}<p>{say(e.before, l)}</p>{/if}
                {#if e.code}{@render code(say(e.code, l), m, e.language)}{/if}
                {#if e.between}<p>{say(e.between, l)}</p>{/if}
                {#if e.code2}{@render code(e.code2, m)}{/if}
                {#if e.text}<p>{say(e.text, l)}</p>{/if}
                {#each (images[o.id] ?? []).filter((x) => x.step === i) as x (x.file)}<figure><a href={`images/${x.file}`}><img src={`images/${x.file}`} alt={say(x.alt, l)} loading="lazy" /></a><figcaption>{say(x.alt, l)}</figcaption></figure>{/each}
              </li>{/each}</ol>
            </article>
          {/each}
          {#if later(g)}<article id={`${l}-${g}-later`}><h3>{m.no}</h3><p class="name">{later(g)}</p><p>{m.empty}</p></article>{/if}
        </section>
      {/each}
      <section id={`${l}-first`}><h2>{m.first}</h2><p>{m.firstText}</p>{@render code(m.example, m)}<p>{m.firstEnd}</p></section>
      <section id={`${l}-help`}><h2>{m.help}</h2><dl>{#each m.list as [q, r] (q)}<dt>{q}</dt><dd>{r}</dd>{/each}</dl></section>
    </main>
  </div>
{/each}

<style>
  :global(html) { scroll-padding-top: 6rem; }
  :global(body) { margin: 0; background: var(--st-semantic-surface-default); color: var(--st-semantic-text-primary); font-family: var(--st-font-family-sans, Inter, system-ui, sans-serif); line-height: 1.6; }
  :global(html[lang="fr"] [data-language="en"]), :global(html[lang="en"] [data-language="fr"]) { display: none; }
  :global(.st-header) { position: sticky; top: 0; z-index: 10; min-height: 5rem; box-sizing: border-box; padding: 0 1.5rem; background: var(--st-semantic-surface-default); border-bottom: 1px solid var(--st-semantic-border-subtle); }
  .brand { display: inline-flex; align-items: center; gap: .75rem; color: inherit; text-decoration: none; }
  .brand span { display: grid; line-height: 1.1; } .brand small { color: var(--st-semantic-text-secondary); font-weight: 650; font-size: .75rem; }
  .tool { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; border: 1px solid var(--st-semantic-border-subtle); border-radius: 6px; background: var(--st-semantic-surface-default); color: var(--st-semantic-text-secondary); cursor: pointer; }
  .tool:focus-visible { outline: 2px solid var(--st-semantic-border-interactive, currentColor); outline-offset: 2px; }
  .sun { display: none; } .moon, .sun { line-height: 0; }
  :global(html[data-color-mode="dark"]) .sun { display: inline; } :global(html[data-color-mode="dark"]) .moon { display: none; }
  .frame { display: grid; grid-template-columns: 15rem minmax(0, 46rem); gap: 3rem; max-width: 72rem; margin: 0 auto; padding: 2.5rem 1.5rem 5rem; }
  aside { position: sticky; top: 7rem; align-self: start; max-height: calc(100vh - 8rem); overflow: auto; }
  h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 .75rem; } h2 { font-size: 1.375rem; margin: 3rem 0 1rem; } h3 { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; font-size: 1.125rem; margin: 0 0 1rem; } h4 { font-size: 1rem; margin: 0 0 .5rem; }
  .intro { font-size: 1.125rem; margin: 0; }
  .statuses { list-style: none; margin: 2rem 0 0; padding: 0; color: var(--st-semantic-text-secondary); font-size: .875rem; } .statuses li { margin: 0 0 .5rem; padding: 0; }
  .phone-toc { display: none; margin-top: 1.5rem; }
  .name { font-weight: 600; margin: .75rem 0 .25rem; } .link { color: var(--st-semantic-text-link, var(--st-semantic-action-primary)); }
  article { border-top: 1px solid var(--st-semantic-border-subtle); padding: 1.5rem 0; }
  ol { margin: 0; padding-left: 1.5rem; } li { margin-bottom: 1.5rem; padding-left: .25rem; } li::marker { font-weight: 600; } p { margin: .5rem 0; }
  /* Long commands wrap instead of hiding under the copy button (default of CodeSnippet). */
  :global(html .st-codeSnippet), :global(html .st-codeSnippet .st-codeSnippet__code) { white-space: pre-wrap; overflow-wrap: anywhere; } :global(html .st-codeSnippet__wrapper .st-codeSnippet) { padding-right: 6.5rem; max-height: none; }
  figure { margin: 1rem 0 0; } figure img { display: block; max-width: 100%; height: auto; border: 1px solid var(--st-semantic-border-subtle); } figcaption { color: var(--st-semantic-text-secondary); font-size: .875rem; margin-top: .5rem; }
  dt { font-weight: 600; margin-top: 1.25rem; } dd { margin: .25rem 0 0; }
  @media (max-width: 60rem) { .frame { grid-template-columns: minmax(0, 1fr); gap: 1.5rem; padding: 1.5rem 1rem 4rem; } aside { position: static; max-height: none; display: none; } .phone-toc { display: block; } h1 { font-size: 1.625rem; } :global(.st-header) { padding: 0 1rem; min-height: 4rem; } }
  @media (max-width: 600px) { :global(html .st-codeSnippet__wrapper) { display: flex; flex-direction: column; } :global(html .st-codeSnippet__wrapper .st-codeSnippet__copy) { order: -1; position: static; align-self: flex-end; margin-bottom: .25rem; } :global(html .st-codeSnippet__wrapper .st-codeSnippet) { padding-right: .875rem; } }
</style>
