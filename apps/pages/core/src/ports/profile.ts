import type { Asset } from './pages.ts';

export const maxFileBytes = 4 * 1024 * 1024;
const maxReleaseBytes = 16 * 1024 * 1024;
const reserved = new Set(['api', '__artifacts', '__reader', 'livez', 'health', '_reader']);

export function assetMime(path: string): string {
  switch (path.split('.').at(-1)?.toLowerCase()) {
    case 'html': return 'text/html';
    case 'css': return 'text/css';
    case 'js': case 'mjs': return 'text/javascript';
    case 'json': return 'application/json';
    case 'svg': return 'image/svg+xml';
    case 'png': return 'image/png';
    case 'woff2': return 'font/woff2';
    default: return '';
  }
}

export function bundleError(assets: Asset[], requireEntry: boolean): string {
  if (assets.length > 120) return 'A release can contain up to 120 files.';
  let bytes = 0;
  const paths = new Set<string>();
  for (const { path, size, mime } of assets) {
    const segments = path.split('/');
    if (reserved.has(segments[0]) || segments.some((segment) =>
      !segment || segment === '.' || segment === '..' || /[\\%?#\u0000-\u001f\u007f]/u.test(segment))) {
      return 'File path is outside pages-site.v2.';
    }
    if (paths.has(path)) return 'File paths must be unique.';
    paths.add(path);
    if (!mime || assetMime(path) !== mime) return 'File type is outside pages-site.v2.';
    if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) return 'A file can be up to 4 MiB.';
    bytes += size;
  }
  if (bytes > maxReleaseBytes) return 'A release can be up to 16 MiB.';
  if (requireEntry && !paths.has('index.html')) return 'Add index.html before publishing.';
  return '';
}
