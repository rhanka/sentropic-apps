import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { compile } from 'svelte/compiler';

const app = fileURLToPath(new URL('../../', import.meta.url));

await build({
  absWorkingDir: app,
  entryPoints: { shell: 'shell/svelte/src/main.ts' },
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  plugins: [{
    name: 'svelte',
    setup(builder) {
      builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
        const source = await readFile(path, 'utf8');
        const { js, warnings } = compile(source, { filename: path, generate: 'client' });
        return { contents: js.code, warnings: warnings.map((warning) => ({ text: warning.message })) };
      });
    },
  }],
});
