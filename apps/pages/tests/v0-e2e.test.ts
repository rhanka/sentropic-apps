import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { startBrowserServer } from './fixtures/v0/browser-server.ts';
import { END_SESSION } from './fixtures/v0/oidc.ts';
import { rawBase, signIn, site } from './fixtures/v0/server-http.ts';

const fixture = (path: string) => fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url));
const html = fixture('static-page/index.html');
const study = fixture('static-page/study.html');
const zip = fixture('v0/album.zip');
const frameSelector = 'iframe[title="Page publiée"]';
const sessionName = '__Host-pages_session';

const scenarios = [
  { title: 'Album en ZIP', file: zip, heading: 'Album ZIP' },
  { title: 'Notes de terrain', file: html, heading: 'Field notes' },
  { title: 'Dossier Focus', file: study, heading: /^Pages et h2a/ },
];

async function publish(page: Page, title: string, file: string, status: number) {
  await page.getByLabel('Titre', { exact: true }).fill(title);
  await page.getByLabel('Fichier HTML ou ZIP').setInputFiles(file);
  const [response] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/upload/publish'),
    page.getByRole('button', { name: 'Publier une page', exact: true }).click(),
  ]);
  assert.equal(response.status(), status, `Publication de ${title}`);
}

function row(page: Page, title: string) {
  return page.getByRole('listitem').filter({ has: page.getByRole('link', { name: title, exact: true }) });
}

test('V0 publishes HTML, ZIP and Focus, renews mobile access, and shares pages through OIDC sessions', { timeout: 120_000 }, async (t) => {
  let launching: Promise<Browser> | undefined;
  t.after(async () => {
    const browser = await launching?.catch(() => undefined);
    await browser?.close();
  });
  const options = await browserOptions(t);
  t.signal.throwIfAborted();
  const hosts = await startBrowserServer(t);
  t.signal.throwIfAborted();
  launching = chromium.launch({
    ...options,
    args: [`--host-resolver-rules=MAP *.sent-tech.ca 127.0.0.1:${hosts.tlsPort}`, '--no-proxy-server'],
  });
  const browser = await launching;
  const mobile = {
    ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  };
  const adminContext = await browser.newContext(mobile);
  const admin = await adminContext.newPage();
  await admin.goto(site);
  await admin.getByRole('link', { name: 'Se connecter' }).click();
  await admin.getByRole('button', { name: 'Compte de Pages Tester' }).waitFor();
  assert.equal(hosts.idp.tokenRequests, 1);

  const publisherContext = await browser.newContext(mobile);
  const styleCspErrors: string[] = [];
  publisherContext.on('console', (message) => {
    if (message.type() === 'error' && /Content Security Policy/i.test(message.text()) && /style-src/i.test(message.text())) {
      styleCspErrors.push(message.text());
    }
  });
  await publisherContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: site });
  const session = await hosts.signInPublisher();
  await publisherContext.addCookies([{
    name: sessionName, value: session.slice(sessionName.length + 1), url: site,
    secure: true, httpOnly: true, sameSite: 'Lax',
  }]);
  const publisher = await publisherContext.newPage();
  await publisher.goto(site);
  await publisher.getByRole('button', { name: 'Compte de Camille' }).waitFor();
  assert.equal(await publisher.getByRole('button', { name: 'Toutes les pages' }).count(), 0);

  const links = new Map<string, string>();
  let lazyZip: (() => Promise<void>) | undefined;
  // Open the ZIP first so its renewal timer runs while the other pages are exercised.
  for (const { title, file, heading } of scenarios) {
    await publish(publisher, title, file, 201);
    const listed = row(publisher, title);
    await listed.getByRole('button', { name: 'Copier le lien' }).click();
    await publisher.getByText(`Lien copié pour « ${title} ».`).waitFor();
    const link = await publisher.evaluate(() => navigator.clipboard.readText());
    assert.match(link, /^https:\/\/preprod\.pages\.sent-tech\.ca\/p\/[\da-f-]{36}$/);
    assert.equal(await listed.getByRole('link').getAttribute('href'), new URL(link).pathname);
    links.set(title, link);

    const id = new URL(link).pathname.split('/').at(-1)!;
    const host = `${id}.${rawBase}`;
    const raw = `https://${host}`;
    const reads = hosts.s3Fetch.requests.filter(({ accessKey }) => accessKey === 'reader').length;
    assert.equal((await hosts.call('/index.html', { host })).status, 404);
    assert.equal(hosts.s3Fetch.requests.filter(({ accessKey }) => accessKey === 'reader').length, reads);

    const reader = await publisherContext.newPage();
    const rawRequests: string[] = [];
    reader.on('request', (request) => {
      if (new URL(request.url()).origin === raw) rawRequests.push(request.url());
    });
    await reader.goto(link);
    const consent = reader.getByRole('button', { name: 'Autoriser la lecture' });
    await consent.waitFor();
    assert.equal(await reader.getByRole('link', { name: title, exact: true }).getAttribute('aria-current'), 'page');
    assert.equal(await reader.getByRole('link', { name: 'Accueil' }).count(), 0);
    assert.equal(await reader.locator('iframe').count(), 0);
    assert.deepEqual(rawRequests, []);
    const [activation, index] = await Promise.all([
      reader.waitForResponse(`${raw}/_reader/activate`),
      reader.waitForResponse(`${raw}/index.html`),
      consent.click(),
    ]);
    assert.equal(activation.status(), 204);
    assert.equal(index.status(), 200);
    const rawCookies = (await index.request().allHeaders()).cookie ?? '';
    assert.match(rawCookies, /__Host-artifacts_grant=/);
    assert.doesNotMatch(rawCookies, /__Host-pages_/);
    assert.equal((await hosts.call('/index.html', { host, headers: {
      Cookie: rawCookies, 'Sec-Fetch-Dest': 'document',
    } })).status, 403);
    const iframe = reader.locator(frameSelector);
    assert.equal(await iframe.getAttribute('allow'), 'clipboard-write');
    assert.deepEqual(await reader.locator('iframe').evaluateAll((frames) => frames.map((frame) =>
      [frame.getAttribute('sandbox'), frame.hasAttribute('hidden')])), [
      ['allow-scripts allow-same-origin', true], ['allow-scripts allow-same-origin', false],
    ]);
    const release = reader.frameLocator(frameSelector);
    const releaseHeading = release.getByRole('heading', { level: 1, name: heading });
    await releaseHeading.waitFor();
    for (const width of [390, 430]) {
      await reader.setViewportSize({ width, height: 844 });
      const box = await iframe.boundingBox();
      const header = await reader.getByRole('banner').boundingBox();
      assert.ok(box && header);
      assert.deepEqual(box, { x: 0, y: header.y + header.height, width, height: 844 - header.height });
      const frameWidth = box.width;
      assert.equal(await reader.locator('html').evaluate((root) => root.scrollWidth), width);
      assert.equal(await release.locator('html').evaluate((root) => root.scrollWidth), frameWidth);
      // The page title stays readable in the narrow header instead of collapsing to « T… ».
      const titleWidth = await reader.getByRole('link', { name: title, exact: true })
        .evaluate((link) => link.getBoundingClientRect().width);
      assert.ok(titleWidth >= 140 || await reader.getByRole('link', { name: title, exact: true })
        .evaluate((link) => link.scrollWidth <= link.clientWidth + 1), `page title only ${titleWidth}px wide at ${width}px`);
    }

    if (file === zip) {
      await index.frame().waitForLoadState('load');
      assert.equal(await releaseHeading.evaluate((element) => getComputedStyle(element).color), 'rgb(20, 91, 80)');
      // The test's fixture server signs milliseconds in the grant payload.
      const token = rawCookies.split('; ').find((cookie) => cookie.startsWith('__Host-artifacts_grant='))!;
      const { exp } = JSON.parse(Buffer.from(token.slice('__Host-artifacts_grant='.length).split('.')[0], 'base64url').toString());
      const firstDocument = await release.locator('html').elementHandle();
      lazyZip = async () => {
        await delay(Math.max(0, exp - Date.now() + 50), undefined, { signal: t.signal });
        const [lazy] = await Promise.all([
          reader.waitForResponse(`${raw}/suite.json`),
          release.getByRole('button', { name: 'Charger la suite' }).click(),
        ]);
        assert.equal(lazy.status(), 200);
        await release.getByRole('status').filter({ hasText: 'Suite chargée' }).waitFor();
        assert.equal(await firstDocument.evaluate((root) => root === document.documentElement), true);
        assert.equal(rawRequests.filter((url) => url === `${raw}/_reader/nonce`).length, 2);
        assert.equal(rawRequests.filter((url) => url === `${raw}/index.html`).length, 1);
        assert.notEqual((await lazy.request().allHeaders()).cookie, rawCookies);
        await reader.close();
      };
    } else {
      if (file === study) {
        const answer = release.getByRole('radio', { name: /Clé partout tout de suite/ }).first();
        await answer.press('Enter');
        assert.equal(await answer.getAttribute('aria-checked'), 'true');
        await release.getByRole('button', { name: 'Copier la ligne' }).click();
        await release.getByText('Réponse copiée.', { exact: true }).waitFor();
      }

      await reader.getByRole('button', { name: 'Actions de la page' }).click();
      if (file === html) {
        await reader.getByRole('menuitem', { name: 'Copier le lien' }).click();
        assert.equal(await reader.evaluate(() => navigator.clipboard.readText()), link);
      } else {
        const [alone] = await Promise.all([
          publisherContext.waitForEvent('page'),
          reader.getByRole('menuitem', { name: 'Ouvrir seule' }).click(),
        ]);
        await alone.frameLocator(frameSelector).getByRole('heading', { level: 1, name: heading }).waitFor();
        assert.equal(await alone.getByRole('banner').count(), 0);
        assert.deepEqual(await alone.locator(frameSelector).boundingBox(), { x: 0, y: 0, width: 390, height: 844 });
        await alone.close();
      }
      await reader.reload();
      await releaseHeading.waitFor();
      assert.equal(await consent.count(), 0);
      await reader.close();
    }
  }

  await publish(publisher, 'Une page de trop', html, 409);
  await publisher.getByRole('alert').filter({ hasText: 'nombre maximal de pages' }).waitFor();
  await publish(publisher, 'Un envoi de trop', html, 429);
  await publisher.getByRole('alert').filter({ hasText: 'limite d’envois par heure' }).waitFor();

  await admin.getByText('Aucune page publiée.').waitFor();
  await admin.getByRole('button', { name: 'Toutes les pages' }).click();
  await row(admin, 'Dossier Focus').getByRole('link').click();
  await admin.getByRole('button', { name: 'Autoriser la lecture' }).waitFor();
  await admin.getByRole('button', { name: 'Partager' }).click();
  await admin.getByRole('dialog', { name: /^Partager « / }).waitFor();
  await admin.getByRole('button', { name: 'Fermer' }).click();

  const inviteeContext = await browser.newContext(mobile);
  const inviteeSession = await signIn(hosts.call, (url) => hosts.idp.authorize(url, {
    claims: { sub: 'share-invitee', email: 'louise@example.test', name: 'Louise Test' },
  }));
  await signIn(hosts.call, (url) => hosts.idp.authorize(url, {
    claims: { sub: 'share-homonym', email: 'louise-z@example.test', name: 'Louise Test' },
  }));
  await inviteeContext.addCookies([{
    name: sessionName, value: inviteeSession.slice(sessionName.length + 1), url: site,
    secure: true, httpOnly: true, sameSite: 'Lax',
  }]);
  const invitee = await inviteeContext.newPage();
  const focusLink = links.get('Dossier Focus')!;
  assert.equal((await invitee.goto(focusLink))?.status(), 404);
  const ownerReader = await publisherContext.newPage();
  await ownerReader.goto(focusLink);
  await ownerReader.getByText('Partager', { exact: true }).click();
  const dialog = ownerReader.getByRole('dialog', { name: /^Partager « / });
  const who = dialog.getByRole('combobox', { name: 'Nom ou e-mail' });
  await who.fill('Louise');
  const results = dialog.getByRole('listbox', { name: 'Résultats de recherche' });
  await results.getByText('l***@example.test').nth(1).waitFor();
  assert.equal(await results.getByText('Saisissez l’adresse e-mail exacte pour confirmer.').count(), 2);
  assert.equal(await results.locator('[role=option][aria-disabled=true]').count(), 2);
  await who.fill('louise@example.test');
  await results.getByRole('option', { name: /Louise Test/ }).click();
  await dialog.getByRole('button', { name: 'Partager', exact: true }).click();
  const granted = dialog.getByRole('list', { name: 'Accès' });
  await granted.getByText('l***@example.test').waitFor();
  assert.equal((await invitee.goto(focusLink))?.status(), 200);
  await invitee.getByRole('button', { name: 'Actions de la page' }).click();
  assert.equal(await invitee.getByRole('menuitem', { name: 'Supprimer' }).count(), 0);
  assert.equal(await invitee.getByText('Partager', { exact: true }).count(), 0);
  await granted.getByRole('button', { name: 'Retirer Louise Test' }).click();
  await granted.getByText('l***@example.test').waitFor({ state: 'detached' });
  assert.equal((await invitee.reload())?.status(), 404);
  await inviteeContext.close();
  await ownerReader.close();

  await admin.getByRole('link', { name: 'Sentropic Pages' }).click();
  await admin.getByRole('button', { name: 'Toutes les pages' }).click();
  admin.once('dialog', (dialog) => void dialog.accept());
  await row(admin, 'Dossier Focus').getByRole('button', { name: 'Supprimer' }).click();
  await row(admin, 'Dossier Focus').waitFor({ state: 'detached' });
  assert.equal((await admin.goto(links.get('Dossier Focus')!))?.status(), 404);

  publisher.once('dialog', (dialog) => void dialog.accept());
  await row(publisher, 'Notes de terrain').getByRole('button', { name: 'Supprimer' }).click();
  await row(publisher, 'Notes de terrain').waitFor({ state: 'detached' });
  assert.equal((await hosts.call(new URL(links.get('Notes de terrain')!).pathname, { headers: { Cookie: session } })).status, 404);

  await admin.goto(site);
  await admin.getByRole('button', { name: 'Compte de Pages Tester' }).click();
  const [logout, endSession, done] = await Promise.all([
    admin.waitForResponse(`${site}/auth/logout`),
    admin.waitForResponse((response) => new URL(response.url()).pathname === END_SESSION),
    admin.waitForResponse(`${site}/auth/logout/done`),
    admin.getByRole('menuitem', { name: 'Se déconnecter' }).click(),
  ]);
  assert.equal(logout.request().method(), 'POST');
  assert.equal(logout.status(), 200);
  assert.match(logout.headers()['content-type'], /^application\/json/);
  assert.equal(new URL(endSession.url()).searchParams.get('post_logout_redirect_uri'), `${site}/auth/logout/done`);
  assert.equal(done.status(), 302);
  await admin.getByRole('link', { name: 'Se connecter' }).waitFor();
  assert.equal((await adminContext.cookies(site)).some(({ name }) => name === sessionName), false);
  assert.ok(lazyZip);
  await lazyZip();
  assert.deepEqual(styleCspErrors, []);
});
