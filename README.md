# NetLens

See your page's API calls  payloads, responses, headers  in a browser side panel. No DevTools, no debugger banner, and load-time calls are captured retroactively.

[![Chrome Web Store](https://img.shields.io/badge/Chrome_Web_Store-Install-4285F4?logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/netlens/kbiecdabbjcgihmjaaffdicamemneppf)
[![Firefox Add-ons](https://img.shields.io/badge/Firefox_Add--ons-Install-FF7139?logo=firefoxbrowser&logoColor=white)](https://addons.mozilla.org/en-GB/firefox/addon/netlens-api-inspector/)

## Install

- **Chrome** (and Chromium browsers): [Chrome Web Store](https://chromewebstore.google.com/detail/netlens/kbiecdabbjcgihmjaaffdicamemneppf)
- **Firefox**: [Firefox Add-ons](https://addons.mozilla.org/en-GB/firefox/addon/netlens-api-inspector/)

Pin the NetLens icon and click it to open the side panel (the sidebar on Firefox), then reload any page.

### From source (unpacked)

1. Go to `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select this folder
4. Pin the NetLens icon, click it to open the side panel
5. Reload any page — its fetch/XHR calls appear instantly

## What it does

- Patches `fetch` and `XMLHttpRequest` in the page's main world at `document_start`, so nothing fired during page load is missed
- Keeps a 200-entry ring buffer per tab in the content script — open the panel *after* the page loads and the load-time calls are still there (the thing DevTools can't do)
- Batches captures every 100ms; bodies are capped at 200KB by default (1MB or 5MB in Settings) and only JSON-parsed when you expand a row
- Status rail on every row: emerald = 2xx, amber = 3xx, red = 4xx/5xx/failed
- Filter by URL/method/headers/body (always searched, no toggle) — plain text or a `/regex/` pattern, plus All / API / Console tabs, pause and clear
- Copy any request as a `curl` command or a `fetch()` snippet
- Replay any captured request: edit the URL, headers and body, resend it from the page itself so it carries the real session, and diff the new response against the original
- Captures `WebSocket` and `EventSource` traffic too, grouped one row per connection with frames nested underneath
- Saved sessions persist to IndexedDB, so history survives closing the panel, navigating away and closing the tab

## Console logs

Use the copy icon on a log row to copy the timestamp, level, captured arguments, and any available source and stack trace. You can leave the row collapsed. Expand it for **Pretty**, **Raw**, and, when available, **Stack** views with their own copy buttons.

In **Console**, select one or more levels or choose **All** to reset them. The counts reflect the current search. Click a repeat count to see individual timestamps. The clipboard icon next to **Console** copies every matching occurrence in display order, even when grouped.

Under **Settings → Capture → Object capture**, choose how much of each new log to keep. The item limit applies to each collection. Value and text budgets are shared across arguments.

| Preset | Depth | Items | Values | Text characters |
| --- | ---: | ---: | ---: | ---: |
| Standard (default) | 4 | 50 | 2,000 | 1,048,576 |
| Deep | 8 | 200 | 6,000 | 2,097,152 |
| Extended | 12 | 500 | 12,000 | 5,242,880 |

**Truncated** indicates that some data was omitted during capture. The full-log copy includes the reason. A shortened row preview alone has no effect on what gets copied. Review copied logs for sensitive data before sharing.

## Inspect CSS

- Click the crosshair in the top bar, then hover anything on the page — the side panel shows its CSS live, and clicking locks the element so you can read and copy it
- Shows only what the page actually authored: every computed property is diffed against a pristine element of the same tag in an isolated frame, so the ~340 properties a browser reports collapse to the handful someone wrote
- Output is a pasteable rule, grouped into collapsible DevTools-style categories (Position, Flex & Grid, Box Model, Typography, Appearance, Motion & Interaction), with four-sided longhands collapsed (`margin`, `padding`, `inset`, `border-radius`, `border`) and inline colour swatches
- `::before` / `::after` get their own section, and `:hover` / `:focus` / `:active` rules are read straight from the page's stylesheets, since a computed style can't show a state that isn't active. Cross-origin stylesheets are fetched by the service worker and re-parsed; any that stay unreadable are reported, not silently skipped
- State rules keep their `@media` / `@supports` / `@container` conditions, and copying wraps the rule in them
- The palette icon scans the whole page for fonts and colours in use, with usage counts, a click-to-copy hex palette, and the sizes and weights each family appears at — or grab any colour on screen with the built-in eyedropper

## Page toast

- Optional on-page toast for matching API calls, so activity is visible with the side panel closed. Configure it from the settings gear: status class, method (grouped as Reads/Writes, or per-verb), a slow-call threshold, a URL substring or `/regex/` match, and a GraphQL mutations-only mode
- Catches network failures too — a dead endpoint, a CORS block, or an offline request all toast even though they carry no response body to inspect
- Rendered in a shadow root, so page CSS can't reach it. Repeated identical calls collapse into one toast with a `×N` counter; click a toast to expand it into a card with the response body and a copy button; Esc clears the stack
- A "send test toast" button previews it with sample data, no live traffic or even the feature being enabled required

## Decode

- Query params, path segments, headers, and bodies are auto-scanned. Auto-detect tries stacks of up to three encodings (e.g. `Base64 → Hex`) plus Caesar-shifted LZString, and works out the shift by itself
- Built-in steps: Base64, Base64URL, Hex, JWT, Unicode escapes, URL encoding, LZString, Caesar shift (any shift 1-25) and JSON
- Each result is labelled by how sure it is: **Rule: …** (one of your rules), a plain label (decoded to valid JSON), or **Possibly …** (decoded to readable text, which can be a coincidence)
- Every request gets a **Decode a value by hand** box: paste a value and pick Auto detect, a single step, or one of your rules
- **Decoding rules** (⚙ → Manage decoding rules) handle a site's own scheme. A rule has a name, an optional URL pattern (`api.example.com/plans/*`, or empty for every site), and either a chain of steps or a JS function. Rules run before auto-detect, only on matching URLs. JS function rules with a URL pattern run automatically in the Decoded tab, in an isolated sandbox with no access to the page, tabs, or extension storage. The rule form has a live preview: paste a sample and see the result as you build the rule
- Anything auto-detect finds has a **Save as rule** button that opens the rule form prefilled with the steps, the site and the sample

## AI access (MCP)

Let the AI agent in your editor read NetLens's captures, so it can look up the network request itself instead of asking you to check the Network tab. A request like "check what `/transfer/search` sent and got back" becomes something it can answer.

The `mcp/` folder has a small [MCP](https://modelcontextprotocol.io) server. Your AI client starts it, and the extension connects to it on `127.0.0.1` only:

```
AI client ──stdio──▶ netlens-mcp ◀──ws://127.0.0.1:17373── NetLens extension
```

**Setup** (Node 18 or newer)

1. Register NetLens in any MCP client that can launch a local server over stdio. Set the command to `npx` and supply two arguments, `-y` and `@armstain/netlens-mcp`.
   - Claude Code: `claude mcp add netlens -- npx -y @armstain/netlens-mcp`
   - Cursor, Claude Desktop and others:
     ```json
     { "mcpServers": { "netlens": { "command": "npx", "args": ["-y", "@armstain/netlens-mcp"] } } }
     ```
2. Run this command in a terminal and copy the token it prints. The first run creates the token and saves it to `~/.netlens-mcp/token`.
   ```sh
   npx -y @armstain/netlens-mcp --token
   ```
3. In the NetLens side panel, open **Settings → AI** and paste the token under **Connection setup**.
4. Turn on **Connect to NetLens MCP**. Once your AI client starts the server, the panel shows **Connected** and lists the server.

To run it from a checkout instead, `cd mcp && npm install`, then use `node /path/to/NetLens/mcp/server.js` in place of `npx -y @armstain/netlens-mcp` above.

**Tools**

| Tool | What it does |
| --- | --- |
| `list_tabs` | Open tabs and their ids |
| `list_requests` | Captured fetch/XHR calls (or sockets, or console logs) in a tab. Searches URL, headers and bodies as text or `/regex/`, and filters by method, status (`404`, `5xx`) or errors only |
| `get_request` | One entry in full: headers, pretty-printed bodies, timing and a `curl` command |
| `replay_request` | Re-sends a request from the page with its real session, with optional changes. **Off unless you tick *Allow replay*** |
| `override_response` | Makes the page receive a substituted response for one method + URL (XHR: GET only), reloading the tab to show it. Lasts until cleared or the tab closes. **Off unless you tick *Allow response overrides*** |
| `clear_overrides` | Removes one or all response overrides in a tab |
| `get_page_styles` | Fonts and colours used on the page |
| `netlens_status` | Whether the extension is connected, and how to connect it if not |

Without a `tab_id`, tools use the active tab of the focused window.

**Security**

- Off by default.
- The server listens only on `127.0.0.1` and refuses any WebSocket that isn't from an extension origin, so websites can't reach it.
- Both sides prove they hold the same token (HMAC challenge/response) before any data moves. The token itself is never sent.
- `Authorization`, `Cookie`, `Set-Cookie` and API-key headers are redacted in tool output unless the agent asks for them with `include_secrets`.
- The token lives in `~/.netlens-mcp/token`. Override it with `NETLENS_MCP_TOKEN`, and the base port with `NETLENS_MCP_PORT`, which must match the base port set in the extension.
- Each AI client runs its own server copy on the first free port in a span of 15 (17373-17387). The extension connects to all of them and lists each in Settings as client, project folder and port.

## Why not just DevTools?

NetLens doesn't replace DevTools. It covers what DevTools doesn't:

- Load-time calls are already there when you open the panel. The Network tab only records while DevTools is open, so you'd have to reload
- Click an element on the page to see which response, and which field in it, its value came from
- Replay a request with the page's real session and diff the new response against the original
- Base64, JWT, LZString and custom-encoded values are decoded inline
- The AI agent in your editor can read captures itself over MCP

If F12 already covers what you need, it's the right tool.

## How it captures

NetLens doesn't use `chrome.debugger`, `chrome.devtools` or `webRequest`. It wraps the page's own `fetch`, `XMLHttpRequest`, `WebSocket` and `EventSource` at `document_start`, before any page script runs. Those are web platform APIs, so a browser can't change them incompatibly without breaking the sites that use them.

The extension APIs it relies on are standard Manifest V3 ones (`sidePanel`, or `sidebar_action` on Firefox, plus `tabs`, `storage` and `scripting`). The side panel is the part most likely to change, and that would mean a UI fix, not a new way of capturing.

The trade-offs of this approach:

- The capture scripts run on every page from load, whether or not the panel is open. What they hold is bounded per tab — see [Performance design](#performance-design)
- Requests the page's own scripts don't make are out of reach: service workers and other extensions (see [Known limits](#known-limits))

## Performance design

- The `fetch` wrapper records metadata synchronously and calls through immediately — the page receives the untouched promise
- Response bodies are read from `response.clone()` in a microtask *after* the page has its response; `clone()` shares the stream buffer
- Non-text content types (images, binaries) are never read
- With the panel closed there is no receiver, but `sendMessage` still clones the whole batch before finding that out, so sending backs off after a failed attempt and resumes the moment the panel speaks. Nothing is lost: the panel pulls the ring buffer when it opens
- The ring buffer caps on total bytes as well as entry count, so it can't pin tens of megabytes of response bodies in the page's process
- A request burst is flushed early rather than cloned as one giant message
- Socket frames are rate limited to 60/sec and capped at 8KB each — a game or trading feed must not make NetLens the performance problem it exists to find

## Known limits

- Can't capture on `chrome://` pages or the Chrome Web Store
- Misses requests from service workers and other extensions
- Only the top frame is captured: requests made inside an `<iframe>` (embedded widgets, payment forms) don't appear
- Console capture wraps `console.*`, so DevTools attributes every log line to `injected.js` instead of the file that logged it. Getters on a logged object are shown as `[Getter]`, not read
- `FormData`/`Blob` request bodies are shown as placeholders, not serialized
- Binary socket frames are recorded by size, not decoded — reading a `Blob` back is asynchronous and costs more than the capture is worth at frame rates
- Named `EventSource` events are only captured for types the page itself subscribes to; there is no way to enumerate the rest
- Frame payloads aren't reached by the deep body search, which covers request and response bodies

## Development

There is no build step. The tests are plain Node scripts (Node 22 or newer):

```sh
npm test            # unit tests for the extension's pure logic
npm run test:mcp    # installs the MCP server's dependencies and runs its end-to-end test
```

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

