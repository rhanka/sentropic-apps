// The one reviewed hotfix image that may go to production without preproduction.
// legacy-hotfix.json holds [] or one entry with exactly these four strings:
//   digest: image to install, source_commit: 40 hex characters,
//   publication_run: ID of the run that published it, replaces: digest installed now.
import { readFileSync } from 'node:fs';
import { repository } from './legacy-inputs.mjs';
import { digestPattern, requireRelease as need } from './verify.mjs';

export const hotfixFile = new URL('legacy-hotfix.json', import.meta.url);
const patterns = { digest: digestPattern, source_commit: /^(?!0{40}$)[a-f0-9]{40}$/,
  publication_run: /^[1-9][0-9]{0,19}$/, replaces: digestPattern };

export function readHotfix(file = hotfixFile) {
  let entries;
  try { entries = JSON.parse(readFileSync(file, 'utf8')); } catch { /* Refused below. */ }
  need(Array.isArray(entries), 'The hotfix file is malformed.');
  need(entries.length <= 1, 'The hotfix file has more than one entry.');
  const [entry] = entries;
  if (!entries.length) return;
  need(entry && Object.keys(entry).sort().join() === Object.keys(patterns).sort().join() &&
    Object.entries(patterns).every(([key, pattern]) => typeof entry[key] === 'string' && pattern.test(entry[key])) &&
    entry.digest !== entry.replaces, 'The hotfix entry is malformed.');
  return entry;
}

export function findHotfix(digest, file) {
  const entry = readHotfix(file);
  need(entry, 'The hotfix file has no entry.');
  need(entry.digest === digest, 'The digest is not the reviewed hotfix digest.');
  return entry;
}

export const hotfixSummary = (entry, services) => [
  '## Hotfix image: PREPRODUCTION SKIPPED', '',
  '- Target: production, ' + services.join(' then '),
  '- Image: ' + repository,
  '- Digest: ' + entry.digest,
  '- Replaced digest: ' + entry.replaces,
  '- Source commit: ' + entry.source_commit,
  '- Publication run: ' + entry.publication_run, '',
  'Before approving, confirm that this run published this digest from this commit. The workflow does not check it.', '',
].join('\n');
