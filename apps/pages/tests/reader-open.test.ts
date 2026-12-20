import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack, watchReader } from './fixtures/v0/reader-stack.ts';
import { sameOrigin, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const pageHtml = '<!doctype html><title>Open</title><h1>Published page</h1>';

// Consent screen copy before this change: none of it may show on open any more.
const consentCopy = /Ouvrir la page publiée|Autoriser la lecture|Open the published page|Allow reader/;

function grantsOf(page: Page) {
  const grants: number[] = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/reader-consents/grant') grants.push(response.status());
  });
  return grants;
}

test('opening a page displays it with no consent click, and access control is unchanged',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, port, sign } = await startReaderStack(t, 'pages_reader_open');
    const owner = await sign('owner');
    const viewer = await sign('viewer');
    const stranger = await sign('stranger');
    const published = await call('/upload/publish?title=Open', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'text/html' }, body: pageHtml,
    });
    assert.equal(published.status, 201, published.body);
    const { artifactId } = JSON.parse(published.body);
    const share = await call('/api/artifacts_set_access', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: artifactId, email: 'viewer@example.test', role: 'viewer' }),
    });
    assert.equal(share.status, 204, share.body);
    const gateFor = async (session: string) => {
      const gate = await call(`/reader-gate?pageId=${artifactId}`, { headers: { Cookie: session } });
      return { status: gate.status, consentRequired: gate.status === 200 ? JSON.parse(gate.body).consentRequired : undefined };
    };
    // Nobody has consented yet, not even the owner.
    assert.deepEqual(await gateFor(owner), { status: 200, consentRequired: true });
    assert.deepEqual(await gateFor(viewer), { status: 200, consentRequired: true });
    assert.deepEqual(await gateFor(stranger), { status: 404, consentRequired: undefined });

    for (const [name, session] of [['owner', owner], ['viewer', viewer]]) {
      const page = await openPagesBrowser(t, port, session, { width: 390, height: 800 }, 'fr');
      const log = watchReader(page);
      const grants = grantsOf(page);
      await page.goto(`${site}/p/${artifactId}`);
      await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
        .waitFor({ timeout: 30_000 }).catch((cause) => { throw new Error(`${name}: ${cause}\n${log.join('\n')}`); });
      assert.equal(await page.getByText(consentCopy).count(), 0, name);
      assert.equal(await page.getByRole('button').filter({ hasText: consentCopy }).count(), 0, name);
      assert.deepEqual(grants, [204], name);
      // The consent the open recorded is the server's own, as with the former button.
      assert.deepEqual(await gateFor(session), { status: 200, consentRequired: false }, name);
    }

    // A signed-in reader without access gets no page, and no consent is written.
    const page = await openPagesBrowser(t, port, stranger, { width: 390, height: 800 }, 'fr');
    const grants = grantsOf(page);
    // The site refuses the reader page itself: the shell never even loads.
    assert.equal((await page.goto(`${site}/p/${artifactId}`))?.status(), 404);
    assert.equal(await page.locator('iframe').count(), 0);
    assert.deepEqual(grants, []);
    // Even a forged grant for the stranger is refused by the server.
    const forged = await call('/reader-consents/grant', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: stranger, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: artifactId, releaseId: artifactId }),
    });
    assert.notEqual(forged.status, 204);
    assert.deepEqual(await gateFor(stranger), { status: 404, consentRequired: undefined });
  });
