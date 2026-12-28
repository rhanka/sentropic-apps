// Run only on the unprivileged build runner. Render the checked-out shell
// itself so the static document and backend HTML cannot silently diverge.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pagesFiles, pagesHeaders } from './pages.mjs';

export async function siteDocument(pages) {
  const { createShell } = await import(pathToFileURL(join(pages, 'shell/svelte/host.ts')));
  const router = readFileSync(join(pages, 'server/router.ts'), 'utf8');
  const permissions = /export const permissionsPolicy = '([^']+)'/.exec(router)?.[1];
  assert.ok(permissions, 'check the backend Permissions-Policy');
  let html;
  for (const host of ['preprod.pages.sent-tech.ca', 'pages.sent-tech.ca']) {
    const shell = createShell(`https://${host}`, host, 'v0');
    const root = await shell.render('/');
    assert.equal(root.status, 200);
    assert.deepEqual({ ...pagesHeaders(), 'content-type': 'text/html; charset=utf-8' },
      { 'strict-transport-security': 'max-age=31536000', ...Object.fromEntries(root.headers),
        'permissions-policy': permissions, 'cache-control': 'no-cache' });
    const body = await root.text();
    assert.match(body, /<body data-mode="site">/);
    assert.doesNotMatch(body, /data-artifact-id/);
    assert.match(body, /href="\/shell.css"/);
    assert.match(body, /src="\/shell.js"/);
    if (html) assert.equal(body, html, 'the two tiers need identical HTML');
    html = body;
  }
  return html;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , pages, output] = process.argv;
  const html = await siteDocument(resolve(pages));
  mkdirSync(output);
  writeFileSync(join(output, 'index.html'), html);
  for (const name of pagesFiles) {
    if (name !== 'index.html') copyFileSync(join(pages, 'dist', name), join(output, name));
  }
}
