import { readFileSync } from 'node:fs';
import { buildInstallScript } from './runner.ts';

export function v0ImportInstallScript() {
  const filename = '0007_v0_import.sql';
  return buildInstallScript('pages_app', [{ filename,
    sql: readFileSync(new URL(filename, import.meta.url), 'utf8') }]);
}
