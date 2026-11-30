import { createServer } from 'node:http';
import { createShell } from './host.ts';

const site = process.env.PAGES_SITE_ORIGIN ?? 'https://preprod.pages.sent-tech.ca';
const rawBase = process.env.PAGES_RAW_BASE ?? 'preprod.artefacts.sent-tech.ca';
const shell = createShell(site, rawBase);
const port = Number(process.env.PORT ?? 8080);

createServer(async (req, res) => {
  try {
    if (!await shell.handle(req, res)) res.writeHead(404).end();
  } catch {
    res.writeHead(500).end();
  }
}).listen(port, '0.0.0.0');
