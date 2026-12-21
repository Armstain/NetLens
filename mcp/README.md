# @armstain/netlens-mcp

An [MCP](https://modelcontextprotocol.io) server that lets the AI agent in your editor read what the [NetLens](https://github.com/Armstain/NetLens) browser extension captured: a page's fetch/XHR calls, WebSocket and EventSource traffic, console logs and styles. Ask "check what `/transfer/search` sent and got back" and the agent looks it up itself instead of asking you to open the Network tab.

It does nothing on its own. It needs the NetLens extension installed in your browser.

```
AI client ──stdio──▶ netlens-mcp ◀──ws://127.0.0.1:17373── NetLens extension
```

## Setup

Requires Node 18 or newer.

1. Register NetLens in any MCP client that can launch a local server over stdio. Set the command to `npx` and supply two arguments, `-y` and `@armstain/netlens-mcp`. The client starts the server.
   - Claude Code:
     ```sh
     claude mcp add netlens -- npx -y @armstain/netlens-mcp
     ```
   - Cursor, Claude Desktop, Windsurf and others:
     ```json
     { "mcpServers": { "netlens": { "command": "npx", "args": ["-y", "@armstain/netlens-mcp"] } } }
     ```
2. Run this command in a terminal and copy the token it prints. The first run creates the token and saves it to `~/.netlens-mcp/token`.
   ```sh
   npx -y @armstain/netlens-mcp --token
   ```
3. In the NetLens side panel, open **Settings → AI** and paste the token under **Connection setup**.
4. Turn on **Connect to NetLens MCP**. Once your AI client starts the server, the panel shows **Connected** and lists the server.

If it doesn't connect, ask the agent to call `netlens_status`: it says what is missing.

## Tools

| Tool | What it does |
| --- | --- |
| `list_tabs` | Open tabs and their ids |
| `list_requests` | Captured fetch/XHR calls (or sockets, or console logs) in a tab. Searches URL, headers and bodies as text or `/regex/`, and filters by method, status (`404`, `5xx`) or errors only |
| `get_request` | One entry in full: headers, pretty-printed bodies, timing and a `curl` command |
| `replay_request` | Re-sends a request from the page with its real session, with optional changes. **Off unless you tick *Allow replay*** |
| `override_response` | Makes the page receive a substituted response for one method + URL (XHR: GET only), reloading the tab to show it. **Off unless you tick *Allow response overrides*** |
| `clear_overrides` | Removes one or all response overrides in a tab |
| `get_page_styles` | Fonts and colours used on the page |
| `netlens_status` | Whether the extension is connected, and how to connect it if not |

Without a `tab_id`, tools use the active tab of the focused window.

## Security

- The extension's MCP access is off by default.
- The server listens only on `127.0.0.1` and refuses any WebSocket that isn't from an extension origin, so websites can't reach it.
- Both sides prove they hold the same token (HMAC challenge/response) before any data moves. The token itself is never sent.
- `Authorization`, `Cookie`, `Set-Cookie` and API-key headers are redacted in tool output unless the agent asks for them with `include_secrets`.
- Captured requests and responses come from the page, so treat them as untrusted input to your agent, like any web content.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `NETLENS_MCP_TOKEN` | contents of `~/.netlens-mcp/token` | Use a fixed token instead of the saved one |
| `NETLENS_MCP_PORT` | `17373` | Base port. Must match the base port in NetLens settings |

Each AI client runs its own copy of the server on the first free port in a span of 15 (17373-17387 by default). The extension connects to all of them and lists each one in Settings by client, project folder and port.

## License

MIT
