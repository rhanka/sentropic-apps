// Language: ?lang=, then the choice made on this page, then the link, then the browser. Theme, copy and navigation.
(() => {
  const h = document.documentElement, $ = s => document.querySelector(s);
  const read = k => { try { return localStorage.getItem(k); } catch { return null; } };
  const write = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const words = { fr: { language: "Langue", theme: "Changer de thème" }, en: { language: "Language", theme: "Change theme" } };
  const sel = $("#language"), bt = $("#theme");
  function setLanguage(l) {
    const before = location.hash.slice(1); h.lang = l;
    if (sel) { sel.value = l; sel.setAttribute("aria-label", words[l].language); } bt.setAttribute("aria-label", words[l].theme);
    if (/^(fr|en)-/.test(before) && !before.startsWith(l + "-")) { const id = l + before.slice(2); try { history.replaceState(null, "", "#" + id); } catch {} }
  }
  const asked = new URLSearchParams(location.search).get("lang"), linked = /^#(fr|en)-/.exec(location.hash)?.[1];
  const nav = (navigator.languages?.[0] ?? navigator.language ?? "en").toLowerCase().startsWith("fr") ? "fr" : "en";
  setLanguage([asked, read("pages-manual-language"), linked, nav].find(x => x === "fr" || x === "en"));
  sel?.addEventListener("change", () => { write("pages-manual-language", sel.value); setLanguage(sel.value); });
  const dark = matchMedia("(prefers-color-scheme: dark)"); const chosen = read("pages-manual-theme");
  h.dataset.colorMode = chosen === "dark" || chosen === "light" ? chosen : dark.matches ? "dark" : "light";
  bt.addEventListener("click", () => { h.dataset.colorMode = h.dataset.colorMode === "dark" ? "light" : "dark"; write("pages-manual-theme", h.dataset.colorMode); });
  document.addEventListener("click", async e => {
    const b = e.target.closest(".st-copyButton"); if (!b) return;
    const code = b.closest(".st-codeSnippet__wrapper").querySelector("code"), lab = b.querySelector(".st-copyButton__label"), word = lab.textContent;
    try { await navigator.clipboard.writeText(code.textContent); }
    catch { const r = document.createRange(); r.selectNodeContents(code); const s = getSelection(); s.removeAllRanges(); s.addRange(r); if (!document.execCommand("copy")) return; }
    const done = h.lang === "fr" ? "Copié" : "Copied"; if (word === done) return; lab.textContent = done; setTimeout(() => { lab.textContent = word; }, 1600);
  });
  // One page at a time; without this script every page stays visible, one after the other.
  const show = first => {
    const box = $(`[data-language="${h.lang}"]`), all = [...box.querySelectorAll("main > section")], pane = box.querySelector(".pane"), s = all.find(x => "#" + x.id === location.hash) ?? all[0];
    for (const x of document.querySelectorAll("main > section")) x.toggleAttribute("data-here", x === s);
    for (const a of pane.querySelectorAll("a[href^='#']")) { const on = a.hash === "#" + s.id; a.classList.toggle("st-selectableRow--selected", on); on ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"); }
    const name = s === all[0] ? pane.querySelector("a").textContent.trim() : s.querySelector("h1").textContent; box.querySelector(".here").textContent = name;
    document.title = s === all[0] ? s.querySelector("h1").textContent : name + " – " + all[0].querySelector("h1").textContent;
    if (pane.matches(":popover-open")) pane.hidePopover();
    if (!first) { scrollTo(0, 0); s.focus({ preventScroll: true }); }
  };
  sel?.addEventListener("change", () => show(true));
  h.setAttribute("data-ready", ""); addEventListener("hashchange", () => show(false)); show(true);
})();
