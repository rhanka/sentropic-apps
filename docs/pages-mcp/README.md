# Manual: connect Pages to an assistant

Public page, in French and English, that explains how to connect the Pages MCP server to each assistant.

- `src/content.js`: every word and command, and the status of each tool.
- `src/Page.svelte`: the layout, with the design system components.
- `src/client.js`: language, theme, copy and table of contents.
- `images/`: screenshots. This repository is public: no name, address, account, private title, token or code in an image.

Build with `npm install && npm run build`. The page is `dist/index.html`, with no outside request; `dist/` is not committed.
Publish `dist/` as a new version of the page in Pages.

A tool is `ok` only when its sign-in was tried to the end, `test` when our sign-in service accepts it but the full try is pending, and `no` when it cannot connect yet.
The language is the one chosen on the page, or else the browser's. Taking the language chosen in Pages waits for that function in Pages.
