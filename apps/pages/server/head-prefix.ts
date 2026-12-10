// Bounded scan for the end of the <head> region, so parse5 only parses the
// document prefix, not a multi-MB body: index just past </head> (or a
// <body>/<frameset> start), skipping comments, quoted attrs and raw text.
const HEAD_OK = new Set(['html', 'head', 'base', 'basefont', 'bgsound', 'link', 'meta', 'title', 'noscript', 'noframes', 'style', 'script', 'template']);
const RAW = new Set(['script', 'style', 'title', 'noscript', 'noframes', 'xmp', 'iframe', 'noembed']);
const WS = new Set([' ', '\t', '\n', '\f', '\r']);
const isLetter = (c: string | undefined) => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
function scanToGt(html: string, from: number, brackets = false): number {
  let quote = '', depth = 0;
  for (let k = from; k < html.length; k++) { const c = html[k];
    if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (brackets && c === '[') depth++;
    else if (brackets && c === ']') depth = Math.max(0, depth - 1);
    else if (c === '>' && depth === 0) return k + 1;
  } return html.length;
}
function skipRaw(html: string, name: string, from: number): number {
  const re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />]|$)`, 'i'); re.lastIndex = from;
  const m = re.exec(html);
  return m ? scanToGt(html, m.index + 2 + name.length) : html.length; }
function tagName(html: string, from: number): { name: string; end: number } {
  let k = from;
  while (k < html.length && !WS.has(html[k]) && html[k] !== '/' && html[k] !== '>') k++;
  return { name: html.slice(from, k).toLowerCase(), end: k }; }
export function headPrefixEnd(html: string): number {
  let i = 0, depth = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) return html.length;
    if (depth === 0) for (let k = i; k < lt; k++) if (!WS.has(html[k])) return k;
    const c = html[lt + 1];
    if (c === '!') {
      if (html.startsWith('<!--', lt)) {
        if (html[lt + 4] === '>') { i = lt + 5; continue; }
        if (html.startsWith('<!--->', lt)) { i = lt + 6; continue; }
        const a = html.indexOf('-->', lt + 4), b = html.indexOf('--!>', lt + 4);
        const e = a === -1 ? b : b === -1 ? a : Math.min(a, b);
        if (e === -1) return html.length;
        i = e + (html[e + 2] === '>' ? 3 : 4); continue;
      }
      i = scanToGt(html, lt + 2, true); continue;
    }
    if (c === '?') { const gt = html.indexOf('>', lt + 2); if (gt === -1) return html.length; i = gt + 1; continue; }
    if (c === '/') {
      const d = html[lt + 2];
      if (isLetter(d)) {
        const { name, end } = tagName(html, lt + 2);
        const after = scanToGt(html, end);
        if (depth === 0 && (name === 'head' || name === 'body' || name === 'html')) return after;
        if (name === 'template' && depth > 0) depth--; i = after; continue;
      }
      if (d === '>') { i = lt + 3; continue; }
      const gt = html.indexOf('>', lt + 2); if (gt === -1) return html.length; i = gt + 1; continue;
    }
    if (isLetter(c)) {
      const { name, end } = tagName(html, lt + 1);
      const after = scanToGt(html, end);
      if (depth === 0) {
        if (name === 'body' || name === 'frameset') return after;
        if (!HEAD_OK.has(name)) return lt;
        if (name === 'template') { depth = 1; i = after; continue; }
      } else {
        if (name === 'template') depth++;
        else if (name === 'plaintext') return html.length;
      }
      if (RAW.has(name)) { i = skipRaw(html, name, after); continue; } i = after; continue;
    }
    if (depth === 0) return lt;
    i = lt + 1;
  } return html.length;
}
