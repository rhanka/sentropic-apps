import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const app = fileURLToPath(new URL('./', import.meta.url));
const distUi = new URL('./dist/ui/', import.meta.url);
const distAssets = new URL('./dist/ui/assets/', import.meta.url);
const require = createRequire(import.meta.url);

await mkdir(distUi, { recursive: true });
await mkdir(distAssets, { recursive: true });
await build({
  absWorkingDir: app,
  entryPoints: {
    app: 'src/ui/shell/app.ts',
    'step-up-return': 'src/ui/step-up/return.ts',
  },
  outdir: 'dist/ui/assets',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});
await Promise.all([
  copyFile(new URL('./src/ui/shell/index.html', import.meta.url), new URL('./dist/ui/index.html', import.meta.url)),
  copyFile(new URL('./src/ui/step-up/return.html', import.meta.url), new URL('./dist/ui/step-up-return.html', import.meta.url)),
  copyFile(new URL('./src/ui/catalogue/remote.css', import.meta.url), new URL('./dist/ui/assets/remote.css', import.meta.url)),
  copyFile(require.resolve('@xterm/xterm/css/xterm.css'), new URL('./dist/ui/assets/xterm.css', import.meta.url)),
]);
