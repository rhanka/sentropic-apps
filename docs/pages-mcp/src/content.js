// All the words and commands of the page. The layout is in Page.svelte.
export const SERVER = "https://pages.sent-tech.ca/api/v1/mcp/apps/pages";
export const CLIENT = "pages-mcp";
const SCOPES = "pages:artifacts:read,pages:artifacts:write,offline_access";
const t = (fr, en) => ({ fr, en });
const add = t("Ajouter Pages", "Add Pages"), signIn = t("Se connecter", "Sign in"), check = t("Vérifier", "Check");
const browser = t("Le navigateur s’ouvre. Connectez-vous à Pages, puis choisissez « Autoriser ».", "The browser opens. Sign in to Pages, then choose “Approve”.");
const listed = t("« pages » apparaît dans la liste.", "“pages” appears in the list.");

// status: "ok" = sign-in tried to the end; "test" = accepted by our sign-in service, full try pending; "no" = not possible yet
export const tools = [
  { id: "claude-ai", name: "claude.ai", group: "chat", status: "ok", steps: [
    { title: add, before: t("Pour le site claude.ai et les applications Claude, pas pour Claude Code. Ouvrez les réglages, puis les connecteurs, et ajoutez un connecteur personnalisé. Collez cette adresse :", "For the claude.ai site and the Claude apps, not for Claude Code. Open the settings, then the connectors, and add a custom connector. Paste this address:"), code: SERVER,
      between: t("Puis cet identifiant client, dans les réglages avancés. Laissez le secret vide.", "Then this client ID, in the advanced settings. Leave the secret empty."), code2: CLIENT },
    { title: signIn, text: t("Choisissez de connecter Pages. Connectez-vous avec votre compte, puis choisissez « Autoriser ».", "Choose to connect Pages. Sign in with your account, then choose “Approve”.") },
    { title: check, before: t("Dans une nouvelle discussion, demandez :", "In a new chat, ask:"), code: t("Liste mes pages.", "List my pages.") }] },
  { id: "chatgpt", name: "ChatGPT", group: "chat", status: "test", steps: [
    { title: add, before: t("Dans ChatGPT sur le Web, ouvrez « Plugins », puis « Add » et « Add custom MCP server ». Donnez le nom « Pages » et collez cette adresse :", "In ChatGPT on the web, open “Plugins”, then “Add” and “Add custom MCP server”. Name it “Pages” and paste this address:"), code: SERVER,
      between: t("Ouvrez « Advanced OAuth settings » et collez cet identifiant client. ChatGPT a le sien : n’utilisez pas « pages-mcp ». Laissez le secret vide.", "Open “Advanced OAuth settings” and paste this client ID. ChatGPT has its own: do not use “pages-mcp”. Leave the secret empty."), code2: "https://chatgpt.com/oauth/client.json",
      text: t("Dans « Base scopes », écrivez « offline_access » pour rester connecté. Cochez « I understand and want to continue », puis choisissez « Create as a plugin ».", "In “Base scopes”, write “offline_access” to stay connected. Tick “I understand and want to continue”, then choose “Create as a plugin”.") },
    { title: signIn, text: t("Choisissez « Continue to Pages ». Connectez-vous avec votre compte, puis choisissez « Autoriser ». ChatGPT demande aussi votre identité et votre adresse e-mail.", "Choose “Continue to Pages”. Sign in with your account, then choose “Approve”. ChatGPT also asks for your identity and email address.") },
    { title: check, before: t("Dans une nouvelle discussion, pas une discussion temporaire, demandez :", "In a new chat, not a temporary chat, ask:"), code: t("Liste mes pages avec le plugin Pages.", "List my pages with the Pages plugin.") }] },
  { id: "gemini", name: "Gemini", group: "chat", status: "no", steps: [] },
  { id: "muse", name: "Muse", group: "chat", status: "no", steps: [] },
  { id: "vibe", name: "Vibe", group: "chat", status: "test", steps: [
    { title: add, before: t("Sur chat.mistral.ai, ouvrez « Connecteurs », puis « Nouveau connecteur » et « Ajouter un connecteur personnalisé ». Collez cette adresse dans « Serveur » et écrivez « Pages » dans « Titre » :", "On chat.mistral.ai, open the connectors, then add a new custom connector. Paste this address as the server and write “Pages” as the title:"), code: SERVER,
      between: t("Vibe détecte la connexion, puis demande un identifiant client. Vibe a le sien : n’utilisez pas « pages-mcp ». Laissez le secret vide.", "Vibe detects the sign-in, then asks for a client ID. Vibe has its own: do not use “pages-mcp”. Leave the secret empty."), code2: "vibe-chat-pages",
      text: t("Choisissez « Ajouter un connecteur ».", "Choose to add the connector.") },
    { title: signIn, text: t("La page d’autorisation s’ouvre. Connectez-vous avec votre compte, puis choisissez « Autoriser ».", "The approval page opens. Sign in with your account, then choose “Approve”.") },
    { title: check, before: t("Sur la page du connecteur, choisissez « Essayer maintenant », puis demandez :", "On the connector’s page, choose to try it now, then ask:"), code: t("Liste mes pages.", "List my pages.") }] },
  { id: "claude-code", name: "Claude Code", group: "cli", status: "test", steps: [
    { title: add, code: `claude mcp add --transport http --client-id ${CLIENT} --callback-port 33418 pages ${SERVER}`,
      text: t("Gardez le port 33418 : la connexion revient à l’outil par ce port. Ajoutez « --scope user » après « add » pour avoir Pages dans tous vos dossiers.", "Keep port 33418: the sign-in comes back to the tool through it. Add “--scope user” after “add” to have Pages in all your folders.") },
    { title: signIn, code: "/mcp", text: t("Tapez cette commande dans Claude Code, choisissez « pages », puis la connexion. Le navigateur s’ouvre : connectez-vous, puis choisissez « Autoriser ».", "Type this command in Claude Code, choose “pages”, then sign in. The browser opens: sign in, then choose “Approve”.") },
    { title: check, code: "claude mcp list", text: t("La ligne « pages » indique que le serveur est connecté.", "The “pages” line says that the server is connected.") }] },
  { id: "codex", name: "Codex", group: "cli", status: "test", steps: [
    { title: add, code: `codex mcp add pages --url ${SERVER} --oauth-client-id ${CLIENT}`,
      text: t("Gardez l’adresse telle quelle, sans barre à la fin. La page de connexion peut s’ouvrir dès cette étape.", "Keep the address as it is, with no slash at the end. The sign-in page may open at this step.") },
    { title: signIn, code: `codex mcp login pages --scopes ${SCOPES}`, text: browser },
    { title: check, code: "codex mcp list", text: listed }] },
  { id: "muse-code", name: "Muse Code", group: "cli", status: "test", steps: [
    { title: add, code: `muse mcp add pages --url ${SERVER}` },
    { title: signIn, code: `muse mcp login pages --oauth-client-id ${CLIENT} --scope ${SCOPES}`, text: browser },
    { title: check, code: "muse mcp list", text: listed }] },
  { id: "vibe-cli", name: "Vibe CLI", group: "cli", status: "test", steps: [
    { title: add, before: t("Ajoutez ce bloc au fichier ~/.vibe/config.toml :", "Add this block to the file ~/.vibe/config.toml:"), language: "toml",
      code: `[[mcp_servers]]\nname = "pages"\ntransport = "streamable-http"\nurl = "${SERVER}"\n\n[mcp_servers.auth]\ntype = "oauth"\nclient_id = "${CLIENT}"\nscopes = ["pages:artifacts:read", "pages:artifacts:write", "offline_access"]`,
      text: t("La commande « vibe mcp add » ne suffit pas : elle ne permet pas d’indiquer l’identifiant client.", "The command “vibe mcp add” is not enough: it has no option for the client ID.") },
    { title: signIn, code: "/mcp login pages", text: t("Tapez cette commande dans Vibe. Le navigateur s’ouvre : connectez-vous, puis choisissez « Autoriser ».", "Type this command in Vibe. The browser opens: sign in, then choose “Approve”.") }] },
  { id: "antigravity", name: "Antigravity", group: "cli", status: "test", steps: [
    { title: add, before: t("Ajoutez l’entrée « pages » au fichier ~/.gemini/config/mcp_config.json :", "Add the “pages” entry to the file ~/.gemini/config/mcp_config.json:"), language: "json",
      code: `{\n  "mcpServers": {\n    "pages": {\n      "url": "${SERVER}",\n      "oauth": { "clientId": "https://antigravity.google/oauth/client-metadata.json" }\n    }\n  }\n}`,
      text: t("Antigravity a son propre identifiant client : gardez celui de ce bloc.", "Antigravity has its own client ID: keep the one in this block.") },
    { title: signIn, text: t("Après la connexion, le navigateur affiche un code à coller dans l’outil. Ne le collez que pour une connexion que vous avez lancée vous-même.", "After the sign-in, the browser shows a code to paste into the tool. Paste it only for a sign-in that you started yourself.") }] },
  { id: "gemini-cli", name: "Gemini CLI", group: "cli", status: "no", steps: [] },
];

// Screenshots: { "claude-code": [{ step: 0, file: "claude-code-1.png", alt: t("…", "…") }] }
export const images = {
  "claude-ai": [{ step: 1, file: "claude-ai-2.png", alt: t("L’écran d’autorisation : claude.ai demande à lire et à publier vos pages.", "The approval screen, shown in French: claude.ai asks to read and publish your pages.") }],
  vibe: [{ step: 0, file: "vibe-1.png", alt: t("Le formulaire de Vibe, avant de saisir l’identifiant client.", "The Vibe form, shown in French, before the client ID is entered.") }],
  chatgpt: [{ step: 0, file: "chatgpt-1.png", alt: t("Le formulaire de ChatGPT, avec « offline_access » dans « Base scopes ».", "The ChatGPT form, with “offline_access” in “Base scopes”.") }],
};

export const words = {
  fr: { title: "Connecter Pages à votre assistant", intro: "Votre assistant peut publier une page, la modifier et lire ses commentaires. Il suffit de le connecter à Pages avec votre compte.",
    toc: "Sommaire", before: "Avant de commencer", before1: "Connectez-vous une fois au site Pages avec votre compte. Sans cette première visite, chaque demande de l’assistant est refusée.", open: "Ouvrir Pages",
    before2: "Gardez ces deux valeurs sous la main. L’identifiant client est public : il n’y a aucun mot de passe à copier.", before3: "Choisissez votre assistant dans le sommaire.", server: "Adresse du serveur", client: "Identifiant client",
    cli: "Terminal", chat: "Chats", ok: "Vérifié", test: "À confirmer", no: "Pas encore possible",
    statuses: { ok: "La connexion a été essayée jusqu’au bout.", test: "Pages accepte cet outil. Un essai complet, avec une vraie demande, reste à faire.", no: "Pages n’accepte pas encore la connexion depuis cet outil. Les étapes seront ajoutées ici quand ce sera possible." }, close: "Fermer",
    first: "Premier essai", firstText: "Une fois connecté, demandez à votre assistant :", example: "Publie une page de test intitulée « Bonjour » et donne-moi son lien.", firstEnd: "La page est privée : vous seul pouvez l’ouvrir tant que vous ne la partagez pas.",
    help: "En cas de problème", list: [["Chaque demande répond « access_denied »", "Ouvrez le site Pages dans votre navigateur, connectez-vous, puis recommencez."], ["« insufficient_scope »", "Reconnectez l’assistant et choisissez « Autoriser »."], ["« redirect_uri is not registered »", "Vérifiez l’identifiant client et, pour Claude Code, le port 33418."], ["L’assistant était connecté avant le 31 décembre 2026", "Reconnectez-le une fois."], ["L’assistant veut supprimer une page", "Pages vous demande de confirmer dans le navigateur. Confirmez vous-même, jamais par l’assistant."]],
    copy: "Copier", copied: "Copié", language: "Langue", theme: "Changer de thème", header: "En-tête Sentropic Pages" },
  en: { title: "Connect Pages to your assistant", intro: "Your assistant can publish a page, edit it and read its comments. You only need to connect it to Pages with your account.",
    toc: "Contents", before: "Before you start", before1: "Sign in once to the Pages site with your account. Without this first visit, every request from the assistant is refused.", open: "Open Pages",
    before2: "Keep these two values at hand. The client ID is public: there is no password to copy.", before3: "Choose your assistant in the contents.", server: "Server address", client: "Client ID",
    cli: "Terminal", chat: "Chats", ok: "Verified", test: "To be confirmed", no: "Not possible yet",
    statuses: { ok: "The sign-in was tried to the end.", test: "Pages accepts this tool. A full trial, with a real request, is still to be done.", no: "Pages does not accept a connection from this tool yet. The steps will be added here when it is possible." }, close: "Close",
    first: "First try", firstText: "Once connected, ask your assistant:", example: "Publish a test page called “Hello” and give me its link.", firstEnd: "The page is private: only you can open it until you share it.",
    help: "If something goes wrong", list: [["Every request answers “access_denied”", "Open the Pages site in your browser, sign in, then try again."], ["“insufficient_scope”", "Connect the assistant again and choose “Approve”."], ["“redirect_uri is not registered”", "Check the client ID and, for Claude Code, port 33418."], ["The assistant was connected before 31 December 2026", "Connect it again once."], ["The assistant wants to delete a page", "Pages asks you to confirm in the browser. Confirm it yourself, never through the assistant."]],
    copy: "Copy", copied: "Copied", language: "Language", theme: "Change theme", header: "Sentropic Pages header" },
};
