import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';

const build = new URL('../../dist/', import.meta.url);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const assets = new Map([
  ['/shell.js', 'text/javascript; charset=utf-8'],
  ['/shell.css', 'text/css; charset=utf-8'],
]);

export function createShell(siteOrigin: string, rawBase: string) {
  const site = new URL(siteOrigin);
  const rawOrigin = (id: string) => `https://${id}.${rawBase}${site.port ? ':' + site.port : ''}`;

  function artifactId(host = ''): string | undefined {
    const suffix = '.' + site.host;
    const label = host.endsWith(suffix) ? host.slice(0, -suffix.length) : '';
    return uuid.test(label) ? label : undefined;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const id = artifactId(req.headers.host);
    if (req.method !== 'GET' || (!id && req.headers.host !== site.host)) return false;
    const path = req.url?.split('?', 1)[0] ?? '';
    if (path === '/') {
      const frame = id ? rawOrigin(id) : "'none'";
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src ${frame}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      }).end(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pages</title>
<link rel="stylesheet" href="/shell.css">
<body data-mode="${id ? 'artifact' : 'site'}">
<script type="module" src="/shell.js"></script>
</body>
</html>`);
      return true;
    }
    const type = assets.get(path);
    if (!type) return false;
    const bytes = await readFile(new URL(path.slice(1), build));
    res.writeHead(200, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' }).end(bytes);
    return true;
  }

  return { handle, artifactId, rawOrigin };
}
