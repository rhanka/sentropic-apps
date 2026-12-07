# Pages MCP server

The Pages MCP server exposes the publishing tools over Streamable HTTP behind
OAuth, so an MCP client can list the available tools and publish a page under
the signed-in account.

Resource URIs (the token audience is exactly the URI of the tier):

- production: `https://pages.sent-tech.ca/api/v1/mcp/apps/pages`
- preprod: `https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages`

## Claude Code

```bash
claude mcp add --transport http --client-id pages-mcp --callback-port 33418 pages https://pages.sent-tech.ca/api/v1/mcp/apps/pages
```

For preprod, use the preprod URL with the same client ID and callback port.
The loopback redirect `http://localhost:33418/callback` is registered for
this client; keep the default port so the sign-in can return to the CLI.

## Claude Desktop and hosted clients

Add a connector with the resource URI above. Enter the client ID `pages-mcp`
in the Advanced settings. The client discovers the authorization server from
the `WWW-Authenticate: resource_metadata="..."` challenge on the resource,
then follows the protected-resource metadata to the authorization server
metadata.

## Sign-in and consent

The first connection opens the sign-in page (passkey) and a consent screen
for the `pages:artifacts:read` and `pages:artifacts:write` scopes. Consent is
remembered per account, client and scopes, so later connections skip it.

Publishing needs the write scope; listing and reading work with the read
scope. A token with neither scope is refused with `insufficient_scope`, and a
token for another audience is refused with `invalid_token`.

## Refresh and restart

After the single passkey sign-in, publishing needs no browser: the client
uses the refresh grant to mint new access tokens automatically, and a
restarted session reconnects with the stored credentials and no new passkey.
Refresh tokens rotate on every use and the whole family expires after 15
days, so a passkey sign-in is needed at most once every 15 days.
If a call answers 401, refresh the access token and retry the same call.

## Troubleshooting

- `401 invalid_token` with a `resource_metadata` parameter: follow that URL;
  it serves the protected-resource metadata (`resource`, `authorization_servers`,
  `scopes_supported`).
- `403 insufficient_scope`: the token lacks the scope the tool needs; sign in
  again consenting to both scopes.
- Tool calls need `Content-Type: application/json` and the `Authorization:
  Bearer <token>` header on every request.
