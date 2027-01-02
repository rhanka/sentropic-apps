// All the words and commands of the page. The layout is in Page.svelte.
export const SERVER = "https://pages.sent-tech.ca/api/v1/mcp/apps/pages";
export const CLIENT = "pages-mcp";
const SCOPES = "pages:artifacts:read,pages:artifacts:write,offline_access";
const t = (fr, en) => ({ fr, en });
const add = t("Ajouter Pages", "Add Pages"), signIn = t("Se connecter", "Sign in"), check = t("Vérifier", "Check");
const browser = t("Le navigateur s’ouvre. Connectez-vous à Pages, puis choisissez « Autoriser ».", "The browser opens. Sign in to Pages, then choose “Approve”.");
const listed = t("« pages » apparaît dans la liste.", "“pages” appears in the list.");
const example = t("Crée une page privée intitulée « essai » avec Pages, puis lis-moi son contenu.", "Create a private page called “essai” with Pages, then read its contents back to me.");
const tryInChat = { title: check, before: t("Dans une nouvelle discussion, demandez :", "In a new chat, ask:"), code: example };
const tryWhenConnected = { title: check, before: t("Si vous arrivez à connecter Pages, demandez :", "If you can connect Pages, ask:"), code: example };

// Chat statuses distinguish a verified connection, a verified sign-in with a publishing issue, and an untested connection.
// Terminal statuses retain the existing distinction between sign-in accepted and connection unavailable.
export const tools = [
  { id: "claude-ai", name: "claude.ai", group: "chat", status: "ok", steps: [
    { title: add, before: t("Dans les réglages de Claude sur le Web, ouvrez les connecteurs et ajoutez un connecteur personnalisé. Si le connecteur « Pages » est déjà présent, choisissez de le reconnecter. Pour un nouveau connecteur, collez cette adresse :", "In Claude’s web settings, open Connectors and add a custom connector. If “Pages” is already there, choose to reconnect it. For a new connector, paste this address:"), code: SERVER },
    { title: signIn, text: t("Connectez-vous avec votre compte. L’écran « Authorize application » affiche « Pages MCP ». Choisissez « Autoriser ».", "Sign in with your account. The “Authorize application” screen shows “Pages MCP”. Choose “Approve”.") },
    { ...tryInChat, text: t("Claude vous demande de choisir « Allow once » pour chaque outil utilisé.", "Claude asks you to choose “Allow once” for each tool it uses.") }] },
  { id: "chatgpt", name: "ChatGPT", group: "chat", status: "signInOnly", steps: [
    { title: add, before: t("Dans ChatGPT sur le Web, ouvrez « Plugins », puis « Add » et « Add custom MCP server ». Donnez le nom « Pages » et collez cette adresse :", "In ChatGPT on the web, open “Plugins”, then “Add” and “Add custom MCP server”. Name it “Pages” and paste this address:"), code: SERVER,
      text: t("Cochez « I understand and want to continue », puis choisissez « Create as a plugin ».", "Tick “I understand and want to continue”, then choose “Create as a plugin”.") },
    { title: signIn, text: t("Choisissez « Continue ». Connectez-vous avec votre compte, puis choisissez « Accepter ».", "Choose “Continue”. Sign in with your account, then choose “Accept”.") },
    { ...tryInChat, before: t("Quand la publication fonctionnera, ouvrez une discussion non temporaire et demandez :", "Once publishing works, open a non-temporary chat and ask:") }] },
  { id: "gemini", name: "Gemini", group: "chat", status: "untried", steps: [tryWhenConnected] },
  { id: "muse", name: "Muse", group: "chat", status: "untried", steps: [tryWhenConnected] },
  { id: "vibe", name: "Vibe", group: "chat", status: "ok", steps: [
    { title: add, before: t("Sur chat.mistral.ai, ouvrez « Connecteurs », puis « Nouveau connecteur » et « Ajouter un connecteur personnalisé ». Collez cette adresse :", "On chat.mistral.ai, open “Connectors”, then “New connector” and “Add custom connector”. Paste this address:"), code: SERVER,
      text: t("Vibe trouve le titre et détecte OAuth 2.1 automatiquement. Choisissez « Ajouter un connecteur ».", "Vibe fills in the title and detects OAuth 2.1 automatically. Choose “Add connector”.") },
    { title: signIn, text: t("La page d’autorisation s’ouvre. Connectez-vous avec votre compte, puis choisissez « Accepter ».", "The approval page opens. Sign in with your account, then choose “Accept”.") },
    { ...tryInChat, text: t("La création, la lecture et la modification d’une page ont été vérifiées. Vibe ne demande pas de confirmation pour chaque outil.", "Creating, reading and editing a page worked in Vibe without confirmation for each tool.") }] },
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

// Add screenshots here when they match the current steps.
export const images = {
  "claude-ai": [
    { step: 1, file: "claude-ai-1.png", alt: t("L’écran d’autorisation : l’application demande à lire et à publier vos pages.", "The approval screen: the application asks to read and publish your pages.") },
    { step: 2, file: "claude-ai-2.png", alt: t("Claude demande à utiliser un outil de Pages : « Autoriser une fois ».", "Claude asks to use a Pages tool: “Allow once”, shown in French.") }],
  "chatgpt": [
    { step: 0, file: "chatgpt-1.png", alt: t("La fenêtre « Add custom MCP server » de ChatGPT.", "The “Add custom MCP server” window in ChatGPT.") },
    { step: 1, file: "chatgpt-2.png", alt: t("Le bouton « Continue » vers Pages.", "The “Continue” button to Pages.") }],
  "vibe": [
    { step: 0, file: "vibe-1.png", alt: t("La fenêtre « Ajouter un connecteur personnalisé » de Vibe.", "The “Add custom connector” window in Vibe, shown in French.") },
    { step: 1, file: "vibe-2.png", alt: t("L’écran d’autorisation : l’assistant demande l’accès à Pages.", "The approval screen: the assistant asks for access to Pages.") }],
};

export const words = {
  fr: { title: "Connecter Pages à votre assistant", intro: "Votre assistant peut publier une page, la modifier et lire ses commentaires. Il suffit de le connecter à Pages avec votre compte.",
    toc: "Sommaire", before: "Avant de commencer", before1: "Connectez-vous une fois au site Pages avec votre compte. Sans cette première visite, chaque demande de l’assistant est refusée.", open: "Ouvrir Pages",
    before2: "Les assistants peuvent s’enregistrer automatiquement auprès de Pages sur auth.sent-tech.ca. Copiez l’adresse du serveur. Utilisez l’identifiant client uniquement si les étapes de votre outil l’indiquent.", before3: "Choisissez votre assistant dans le sommaire.", server: "Adresse du serveur", client: "Identifiant client",
    cli: "Terminal", chat: "Chats", ok: "Vérifié", signInOnly: "Connexion vérifiée", untried: "À essayer", test: "À confirmer", no: "Pas encore possible",
    statuses: { ok: "La connexion a été essayée jusqu’au bout.", signInOnly: "Vous pouvez vous connecter à Pages. La publication échoue pour le moment dans ChatGPT. Un correctif est en cours.", untried: "La connexion à Pages reste à essayer avec un compte connecté à cet assistant.", test: "Pages accepte cet outil. Un essai complet, avec une vraie demande, reste à faire.", no: "Pages n’accepte pas encore la connexion depuis cet outil. Les étapes seront ajoutées ici quand ce sera possible." }, close: "Fermer",
    first: "Premier essai", firstText: "Si la publication est disponible dans votre assistant, demandez-lui :", example: example.fr, firstEnd: "La page est privée : vous seul pouvez l’ouvrir tant que vous ne la partagez pas.",
    help: "En cas de problème", list: [["Voir vos connexions ou en couper une", "Ouvrez « Mes connexions » : auth.sent-tech.ca/auth/connections."], ["Chaque demande répond « access_denied »", "Ouvrez le site Pages dans votre navigateur, connectez-vous, puis recommencez."], ["« insufficient_scope »", "Reconnectez l’assistant et choisissez « Autoriser »."], ["« redirect_uri is not registered »", "Si les étapes indiquent un identifiant client, vérifiez-le. Pour Claude Code, vérifiez aussi le port 33418."], ["L’assistant était connecté avant le 31 décembre 2026", "Reconnectez-le une fois."], ["L’assistant veut supprimer une page", "Pages vous demande de confirmer dans le navigateur. Confirmez vous-même, jamais par l’assistant."]],
    copy: "Copier", copied: "Copié", language: "Langue", theme: "Changer de thème", header: "En-tête Sentropic Pages" },
  en: { title: "Connect Pages to your assistant", intro: "Your assistant can publish a page, edit it and read its comments. You only need to connect it to Pages with your account.",
    toc: "Contents", before: "Before you start", before1: "Sign in once to the Pages site with your account. Without this first visit, every request from the assistant is refused.", open: "Open Pages",
    before2: "Assistants can register automatically with Pages at auth.sent-tech.ca. Copy the server address. Use the client ID only if the steps for your tool call for it.", before3: "Choose your assistant in the contents.", server: "Server address", client: "Client ID",
    cli: "Terminal", chat: "Chats", ok: "Verified", signInOnly: "Sign-in verified", untried: "Untested", test: "To be confirmed", no: "Not possible yet",
    statuses: { ok: "The sign-in was tried to the end.", signInOnly: "You can sign in to Pages. Publishing from ChatGPT fails for now, and a fix is underway.", untried: "The Pages connection still needs to be tested while signed in to this assistant.", test: "Pages accepts this tool. A full trial, with a real request, is still to be done.", no: "Pages does not accept a connection from this tool yet. The steps will be added here when it is possible." }, close: "Close",
    first: "First try", firstText: "If your assistant can publish pages, ask it:", example: example.en, firstEnd: "The page is private: only you can open it until you share it.",
    help: "If something goes wrong", list: [["See your connections or remove one", "Open “My connections”: auth.sent-tech.ca/auth/connections."], ["Every request answers “access_denied”", "Open the Pages site in your browser, sign in, then try again."], ["“insufficient_scope”", "Connect the assistant again and choose “Approve”."], ["“redirect_uri is not registered”", "If the steps give a client ID, check it. For Claude Code, also check port 33418."], ["The assistant was connected before 31 December 2026", "Connect it again once."], ["The assistant wants to delete a page", "Pages asks you to confirm in the browser. Confirm it yourself, never through the assistant."]],
    copy: "Copy", copied: "Copied", language: "Language", theme: "Change theme", header: "Sentropic Pages header" },
};
