// Language: ?lang=, then the choice made on this page, then the link, then the browser. Theme, copy and table of contents.
(() => {
  const h = document.documentElement, $ = s => document.querySelector(s);
  const read = k => { try { return localStorage.getItem(k); } catch { return null; } };
  const write = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const words = { fr: { language: "Langue", theme: "Changer de thème" }, en: { language: "Language", theme: "Change theme" } };
  const sel = $("#language"), bt = $("#theme");
  function setLanguage(l) {
    const before = location.hash.slice(1); h.lang = l;
    document.title = $(`[data-language="${l}"] h1`).textContent;
    if (sel) { sel.value = l; sel.setAttribute("aria-label", words[l].language); } bt.setAttribute("aria-label", words[l].theme);
    if (/^(fr|en)-/.test(before) && !before.startsWith(l + "-")) { const id = l + before.slice(2); try { history.replaceState(null, "", "#" + id); } catch {} document.getElementById(id)?.scrollIntoView(); }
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
  for (const b of document.querySelectorAll(".phone-toc .st-accordion__trigger")) { const panel = document.getElementById(b.getAttribute("aria-controls")), show = on => { b.setAttribute("aria-expanded", on); b.closest(".st-accordion__item").classList.toggle("st-accordion__item--open", on); panel.hidden = !on; }; b.addEventListener("click", () => show(panel.hidden)); panel.addEventListener("click", e => { if (e.target.closest("a")) show(false); }); }
  const links = [...document.querySelectorAll("aside a[href^='#']")];
  const follow = () => { const v = links.filter(a => a.closest("[data-language]").dataset.language === h.lang); let c = v[0]; for (const a of v) { const x = document.getElementById(a.hash.slice(1)); if (x && x.getBoundingClientRect().top < 140) c = a; } for (const a of links) a === c ? a.setAttribute("aria-current", "location") : a.removeAttribute("aria-current"); };
  addEventListener("scroll", () => requestAnimationFrame(follow), { passive: true }); follow();
})();
