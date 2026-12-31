// Renders Page.svelte to one self-contained dist/index.html, with the images next to it.
import { build } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { render } from "svelte/server";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url)), work = root + "build/", out = root + "dist/";
const theme = createRequire(import.meta.url).resolve("@sentropic/design-system-themes/css/sent-tech.css");
await build({ root, configFile: false, logLevel: "warn", plugins: [svelte({ configFile: false, compilerOptions: { css: "external" } })], resolve: { dedupe: ["svelte"] }, ssr: { noExternal: true, external: ["svelte"] },
  build: { ssr: root + "src/Page.svelte", outDir: work, emptyOutDir: true, ssrEmitAssets: true, cssCodeSplit: false, rollupOptions: { output: { entryFileNames: "page.mjs" } } } });
const { default: Page } = await import(pathToFileURL(work + "page.mjs"));
const logo = "data:image/svg+xml;base64," + readFileSync(root + "src/logo.svg").toString("base64");
const body = render(Page, { props: { logo } }).body.replace(/<!--[\s\S]*?-->/g, "");
const css = readdirSync(work, { recursive: true }).filter((f) => String(f).endsWith(".css")).map((f) => readFileSync(work + f, "utf8")).join("\n");
rmSync(out, { recursive: true, force: true }); mkdirSync(out + "images", { recursive: true });
for (const f of readdirSync(root + "images")) if (/\.(png|jpe?g|webp)$/.test(f)) cpSync(root + "images/" + f, out + "images/" + f);
writeFileSync(out + "index.html", `<!doctype html>
<html lang="fr" data-st-theme="sent-tech">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connecter Pages à votre assistant</title>
<meta name="description" content="Connecter Pages à Claude, Codex, Muse, Vibe et Antigravity. Connect Pages to your assistant."><link rel="icon" href="${logo}">
<style>${readFileSync(theme, "utf8")}\n${css}</style></head>
<body>${body}<script>${readFileSync(root + "src/client.js", "utf8")}</script></body></html>`);
console.log("dist/index.html", readFileSync(out + "index.html").length, "bytes");
