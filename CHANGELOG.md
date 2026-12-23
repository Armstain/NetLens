# Changelog

## 7.9

- Copy a full console log from its row, including captured arguments, millisecond timestamp, source and stack trace when available. The clipboard icon beside Console copies all matching occurrences.
- Filter by multiple log levels with live counts. Expand a repeat count to see individual timestamps.
- Inspect logs in Pretty, Raw and Stack views, each with its own copy action.
- Choose Standard, Deep or Extended object capture in Settings → Capture. Truncated logs show which limit was reached.

## 7.8

- Settings now groups controls under General, Capture, Toasts and AI. The Done button and automatic save notice stay visible as you scroll.
- General adds theme previews and keyboard shortcuts. Reset asks for confirmation and preserves AI access and custom decoding rules.
- AI guides you through connecting any local stdio MCP client, with copyable commands, connection status and separate permissions for replay and response overrides.
- Send test toast retries when the page has no listener and reports delivery problems. Previews work even with page toasts off or the live stack full.
- Toast timing fields keep the `ms` unit on one line in narrow panels.

## 7.6

- Light theme. Settings → General → Theme picks System (the default, follows the OS), Dark or Light. The panel opens in the saved theme without a flash.
- Every hardcoded colour in the panel is now a theme token, so highlights, confidence badges, SSR and match colours, diffs and log levels all adapt to the theme.
- Dropdowns share one style with a themed chevron and hover state.
- New toolbar icons: a broom for Clear, outlined pause and play for capture, a palette for Page styles and a history clock for Saved sessions.
- `npm run package` builds both store zips, `dist/netlens-chrome-<version>.zip` and `dist/netlens-firefox-<version>.zip`. The Firefox manifest drops the Chrome-only `side_panel`, `sidePanel` permission and service worker.

## 7.5

- The MCP server is packaged for npm as `@armstain/netlens-mcp`. Setup no longer needs a clone: `npx -y @armstain/netlens-mcp --token` prints the token, and AI clients start the server with `npx -y @armstain/netlens-mcp`. Running `mcp/server.js` from a checkout still works.
- The server's "not connected" help names the npx command when it was installed from npm.
- A `publish-mcp` workflow publishes the server to npm, with provenance, when an `mcp-v<version>` tag is pushed.
- MCP server 0.1.1 moves to zod 4, clearing the dependency audit (a high-severity zod memory issue, plus transitive fixes that fresh installs already pick up).
- The MCP server exits when its AI client goes away instead of staying in the background on its port.
- Reveal API source tries every kind of match on each field and keeps the best one, so a formatted date like "Sep 21, 2026" now finds `2026-09-21`, and attribute matches are no longer skipped for longer text.
- Reveal no longer matches part of a date: "21", "Sep" or "2026" don't point at every date field.
- Short values ("1", "No", "OK", numbers under 1000) show as Low unless a label, class or neighbouring field backs them up.
- Attribute matches need a whole path segment, so `data-testid="hotel-card"` no longer matches a field holding "card".
- A card's confidence comes from its strongest field. Several weak matches no longer add up to a HIGH MATCH.
- Inspect CSS no longer lists layout values the page never wrote: `width`, `height`, `top/right/bottom/left`, auto margins and transform/perspective origins only appear when a stylesheet or inline style sets them.
- Inspect compares each element against a clean one with the same `type`, `href`, `open` and `hidden` attributes, so links no longer show the browser's link colour and cursor, and checkboxes aren't compared against a text box.
- Children of flex and grid containers (and floated or absolutely positioned elements) no longer show a `display: block` the browser applied itself.
- CSS variables an element only inherits from its parent are no longer listed on every element.
- When a page stops the clean comparison frame from working, Inspect now says so instead of silently showing every property.

- Decoders are now **decoding rules**: each one can be limited to a URL pattern, and can be edited instead of only deleted. The rule form previews its result live on a pasted sample.
- Auto-detect tries stacks of up to three encodings and keeps the one that decodes to JSON, instead of stopping at the first decoder that returns anything.
- Auto-detect finds Caesar-shifted LZString payloads and works out the shift itself.
- New **Caesar shift** step with a configurable shift (1-25).
- Decoded results show how sure they are: `Rule: …`, a plain label for valid JSON, or `Possibly …` for plain-text guesses.
- **Save as rule** on any auto-detected result opens the rule form prefilled with its steps, site and sample.
- JS function rules with a URL pattern run automatically in the Decoded tab.
- Values wrapped in JSON quotes (a response body that is just a string) are unwrapped before decoding.
- Manual Decode defaults to Auto detect.
- New **Response override** in the Replay panel: edit a captured or replayed response, then **Push & reload** and the page receives your version instead of the server's for that method + URL. Overrides stay on in that tab across reloads until removed or the tab closes. Nothing is sent to the server.
- Overridden requests show an `OVR` tag, and the Replay panel lists every active override with a button to remove each one or all of them.
- fetch calls that match an override never reach the network, for any method. XHR calls are only overridden for GET, so an override never hides an XHR POST, PUT or DELETE that really changed data on the server. Overridden XHR GETs still go out, but the page reads the override's status, body and headers. Binary XHR responses (`arraybuffer`, `blob`) are not overridden.
- New MCP tools `override_response` and `clear_overrides`. Setting an override is **off unless you tick *Allow response overrides***; listing and clearing always work. MCP output now marks overridden entries.
- The Replay panel's buttons share one size, with press and keyboard-focus states.
- The **API** filter now shows every response except page assets (images, fonts, audio, video, CSS, JavaScript, source maps) and Next.js RSC page payloads. HTML responses and responses with no content type now count as API calls, so they appear under API and can raise error toasts.
- A rule saved with **Save as rule** now matches the URL it came from. A pattern ending in `/*` also matches the path without the trailing slash, so `api.x.com/graphql/*` matches `api.x.com/graphql`.
- The rule form explains that a JS function rule only runs on its own when it has a URL pattern.

## 7.4

- Fixed a tab's captures becoming unreadable after the page logged a `BigInt`, and captures going missing when it logged a `Symbol`.
- Fixed `/regex/g` filters (panel search and toast URL match) matching only every other request.
- Requests the page cancelled itself (`AbortController`, `xhr.abort()`) are shown as `CANCEL` instead of `ERR`. They no longer count as errors, raise toasts or appear under failed requests.
- Console capture is cheaper and more faithful: each logged object is walked once instead of twice, with a cap on total size, and getters are no longer run. `Date`, `RegExp`, `Map` and `Set` now show their contents instead of `{}`.
- Saved history no longer grows without limit during one long session: once a session passes 40 MB its oldest entries are dropped.
- NetLens no longer stores its settings in each site's `localStorage`, and removes the two keys earlier versions left there.
- The cross-origin stylesheet fetch used by Inspect CSS now only accepts `http(s)` URLs requested from a tab.
- Removed the Storage viewer (sessionStorage and cookies). NetLens no longer asks for the `cookies` permission.
- Removed the built-in "Caesar(9)+LZ" decoder. A saved chain decoder that used it as a step no longer decodes.
- Base64, Base64URL, Hex and JWT decoding now read text as UTF-8, so accented, CJK and emoji text decodes instead of being rejected or garbled.
- Standard Base64 values are labelled `Base64` instead of `Base64URL`.
- Manual Decode ignores surrounding whitespace in pasted values.
- A saved chain decoder that uses a removed step now says so in the decoder list.
- The decoder panel no longer claims JS function decoders run automatically; they run from Manual Decode only.
- Chain decoders are now built step by step in the order they run, and a step can be used more than once (e.g. `Base64 → LZString`, or `Base64 → Base64`). Before, steps always ran in a fixed built-in order.
- `npm test` runs the unit tests and `npm run test:mcp` the MCP server test; both run in CI on every push.

## 7.3

- Search now shows where it matched. A row that matches only in its body gets an "in response" or "in payload" chip, and in an open row every tab that contains the term gets a dot.
- An open row shows a match counter (e.g. `3/12`) with previous/next buttons. Enter and Shift+Enter in the search box step through the matches, and the current one is highlighted in solid amber. The full-screen view has the same counter.
- Matches inside collapsed JSON nodes are now found: nodes containing the term are expanded automatically.
- Faster search on large responses: highlighting skips the hidden Raw/Pretty copy, stops at 500 matches (shown as `500+`), and is not redone on every keystroke when the query hasn't changed.

## 7.2

- Fetch streams (`text/event-stream`, NDJSON) are now captured. Before, a streaming response showed up empty; now the row shows `streaming · size` while it is open, and the full stream is kept when it ends.
- New **Stream** tab on streaming requests: every event with its time offset, a summary (event count, first/last event, longest gap), and counts per event type.
- The Stream tab works out what a stream contains. Text sent in pieces (OpenAI, Anthropic, Gemini and similar) is joined into the final output. Lists sent in batches, like search results from several suppliers, are merged into one deduplicated list with a table of when each source arrived.
- Settings are split into General, Toasts, AI and Shortcuts tabs.
- Minimal toolbar: under **Settings → General → Toolbar**, hide any toolbar button, the request count, the credit or the scope tabs, or turn on Minimal to hide them all at once.

## 7.1

- Requests appear the moment they are sent, like in DevTools, instead of a second later or only once the response arrived. Fetch calls now get a pending row too.
- Fixed responses going missing and rows staying "pending" when a page fires several requests quickly (e.g. changing a counter fast). The panel dropped every capture for 2 seconds after each batch.
- Repeated calls to the same endpoint: older calls are dimmed so the latest stands out, and a call that finished after a newer one is flagged with ⚠, since the page may be showing that stale response.
- Fixed "Locate in panel" on a toast jumping to the row several times.
- An XHR cancelled by being reopened is now shown as cancelled instead of pending forever.

## 7.0

- AI access (MCP): a local MCP server in `mcp/` lets AI agents in Claude Code, Cursor, Claude Desktop and similar clients list, search and read captured requests, responses, socket frames and console logs, and optionally replay requests. Enable it under **Settings → AI access (MCP)**. It is off by default, local-only and token-authenticated, and credential headers are redacted.
- Body capture limits expanded: added 10 MB, 20 MB, and 50 MB capture options in Settings to handle large API payloads (flight search, analytics, GeoJSON, catalogs).
- Lazy JSON tree rendering: collapsed nodes in the JSON viewer now construct DOM elements on-demand, allowing 10–50 MB JSON responses to open instantly without freezing the panel.
- Body truncation details: truncation notices now display exact captured vs total size (e.g. `captured 5.0 MB of 8.2 MB`) to clarify whether a row hit the current limit or was captured under an older setting.
- Decoded tab enhancements: standard JSON responses containing Unicode escape sequences (`\uXXXX`) are no longer misclassified as raw Unicode Escape documents. Decoded string values that are valid JSON automatically render as interactive JSON trees.
- Performance safeguards: capped decoder recursion depth to 1,000 items, cached decoder checks per entry, and increased content-script ring buffer capacity to 64 MB.
- Adds the `alarms` permission so the extension can reconnect to the MCP server after Chrome suspends its service worker.

## 6.9

- Configurable body capture limit in Settings: 200 KB (default), 1 MB, or 5 MB per request/response body, with a warning about memory use and panel speed at the larger sizes. Applies to new requests without a reload.
- Firefox support: sidebar panel, background scripts, and Gecko settings in the manifest.
- Fixed the Console logs and Body capture limit settings being dimmed when page toasts are off.
- Fixed the 16/48/128 toolbar icons being non-square.

## 6.8

- Reveal API Source: opening a match now jumps to the matched field in the response and highlights it, clearing the search/scope filter if it would hide the row.
- Reveal results explain where a value came from (network request, WebSocket frame, or server-rendered payload) and stay stable while new traffic arrives, keeping expanded nodes and scroll position.
- Next.js App Router RSC flight responses (`?_rsc=`) are now parsed into structured data, so values they deliver trace back to their source.
- Long-running XHRs now appear as pending rows as soon as they start, instead of only after they finish.
- Fixed `text/plain` responses being excluded from the API filter.
- Fixed false Reveal matches from empty attributes, very short text, and repeated entities.

## 6.7

- Fixed the side panel jumping to a background tab whenever that tab logged network activity; it now only follows a Reveal or Inspect pick, and only within its own window.
- Fixed the server-rendered/SSR check reading the page's HTML after client scripts had already filled it in, which mislabelled API-sourced values as server-rendered; the snapshot is taken at `DOMContentLoaded` again.
- Fixed a pending Reveal/Inspect pick (saved when the side panel was closed) staying around indefinitely and firing in the wrong tab; it now expires after 30 seconds and only applies in its own window.
- Element pickers: arrow keys (`↑`/`↓`) walk to the parent/child element and `Enter` picks the highlighted one, so a card can be grabbed from a small span inside it. A hint bar shows the controls while picking.
- Element pickers now block `mousedown`/`pointerdown` too, so page menus, drag handlers, and links no longer fire while picking.
- Fixed arrow-key navigation doing nothing when a pick was started via keyboard shortcut before the mouse had moved.
- Fixed a WebSocket-sourced combined-field match in Reveal API Source being labelled as a plain network request.

## 6.6

- Streamlined filter bar: replaced cramped checkboxes with a clean segmented control (`All` | `API` | `Console`), giving the search input ample room to breathe.
- Full console log interception: captures `console.log`, `console.info`, `console.debug`, `console.warn`, and `console.error` with color-coded tags (`LOG`, `INFO`, `DBG`, `WARN`, `ERR`).
- Contextual log level filter: a clean dropdown appears when viewing the `Console` scope to quickly filter by `Errors`, `Warn`, `Info`, `Log`, or `Debug`.
- Configurable log capture: added a setting in Settings to enable/disable capturing verbose console logs (`log`, `info`, `debug`) alongside errors and warnings.
- Fixed Reveal API Source shortcut when side panel is closed: selecting an element via keyboard shortcut now seamlessly persists the target context and automatically opens the Reveal panel with matched data sources.

## 6.5

- Added "Reveal API Source" (crosshair icon): click any element on the page to trace exactly which API request or SSR hydration payload populated it. Computes path provenance (e.g. `data.products[0].price`), highlights matching values, and displays confidence rankings.
- Added SSR / Hydration State Extraction & Provenance: automatically traces embedded JSON hydration scripts such as Next.js `__NEXT_DATA__`, Nuxt `__NUXT_DATA__`, and Schema.org JSON-LD structured data when no client-side fetch is responsible for the rendered markup. SSR candidates feature distinct hydration badges, a "Copy SSR Payload" action, and interactive highlighted JSON trees.
- Added customizable keyboard shortcuts: trigger element selection directly from the webpage (`Alt+Shift+R` for Reveal, `Alt+Shift+C` for CSS Inspect) or the side panel. Configurable via dropdown selectors in Settings or through Chrome's global shortcuts page (`chrome://extensions/shortcuts`).
- In-page element pickers now toggle on/off cleanly with their respective shortcut and automatically open the side panel if it was closed when an element is locked.
- Element Inspector now automatically reveals its slide-in panel upon selection even when navigating other sidepanel tabs.

## 6.4

- Added request replay: edit a captured request's method, URL, headers and body, then resend it from the page's own context so it carries real cookies and origin. Results include a Diff tab showing exactly what changed, using a line diff that trims the shared prefix/suffix first, so a multi-megabyte body with one changed field still diffs instantly instead of bailing out.
- Added a saved sessions panel: captures now persist to IndexedDB as they arrive, so history survives closing the panel, navigating away, and closing the tab — previously it lived only in memory and was lost with the panel.
- Added WebSocket and EventSource capture, both entirely invisible before now. Frames render nested under one row per connection with a live sent/received count, rate-limited to 60/sec so a chatty feed can't make the panel the performance problem it exists to find.
- Added a Diagnostics panel (off by default, enable in Settings → Toolbar): failed requests, console errors, requests over 3s, and responses over 1MB — each a hard, measurable fact, with no guessing at what caused what. Click a finding to jump straight to its row.
- The on-page toast now renders response bodies as a collapsible JSON tree instead of flat text, and repairs bodies truncated at the 200KB capture cap so a clipped response still renders structured. Added a "Locate in panel" button that scrolls to and opens the matching row in the side panel.
- View storage is now opt-in like Diagnostics (Settings → Toolbar), and custom decoders moved from a toolbar icon into Settings — the toolbar was getting crowded.
- Fixed the Diagnostics toggle silently doing nothing: an author `display` rule on `.icon-btn` was beating the browser's `[hidden]` stylesheet rule.
- Fixed captures going missing after reloading the tab you're already watching. The panel only ever re-synced from the content script's buffer on tab switch, never on a same-tab reload, so a dropped message had nothing to fall back on until the panel itself was closed and reopened.
- Fixed a live socket's frames silently going nowhere: its connection row could get evicted by ordinary request-count pruning on a busy page, or reused across a reload before its per-load frame counter reset.
- Performance: capture no longer pays to clone full request/response bodies for a side panel that isn't open — sending backs off after a failed attempt and resumes the moment the panel is listening again. IndexedDB writes batch on a timer instead of opening a transaction on every 100ms flush.

## 6.3

- Reworked the on-page toast into a full settings panel (gear icon): status-class and method chips, a slow-call threshold, URL substring/regex match, GraphQL mutations-only mode, dismiss timers, max stack size, corner position, dedupe toggle, response-body preview, presets, and a test-toast button to preview it without live traffic.
- Method chips are grouped as Reads (GET, HEAD) and Writes (POST, PUT, PATCH, DELETE), with per-verb chips available behind a disclosure. Dropped the OPTIONS chip — a CORS preflight never reaches the patched `fetch`/`XHR`, so it could never have matched anything.
- Fixed the toast silently missing network failures: a failed `fetch` carries no `contentType`, so the old content-type check alone would never catch a dead endpoint, a CORS block, or an offline request.
- Toast is rendered in a shadow root, immune to page CSS. Repeated identical calls collapse into one toast with a `×N` counter; the stack caps at a configurable size; clicking a toast expands it into a card with the pretty-printed response body and a copy button; Esc clears the stack.
- Element inspector's CSS output is now grouped into collapsible categories (Position, Flex & Grid, Box Model, Typography, Appearance, Motion & Interaction, Other), matching how DevTools organizes computed styles.
- Added a screen-wide colour eyedropper to the Page Styles panel (native `EyeDropper` API); the full colour list is now collapsed by default in favor of it.
- Fixed the five drawer panels (inspect/palette/storage/decoders/settings) stacking on top of each other instead of one replacing another.
- "Errors only" / "API only" / "Console logs" filter checkboxes now persist across sessions instead of resetting every time the panel opens.
- Fixed the request-count badge showing the unfiltered total even when a filter hid every row, which looked identical to the capture having died. It now shows "N / total" when anything is hidden, with a distinct "no requests match this filter" empty state.
- The request filter box now accepts a `/regex/` pattern in addition to plain substring text.

## 6.2

- Element inspector now reports the CSS the page actually authored, instead of ten fixed properties: every computed property is diffed against a pristine element of the same tag in an isolated frame, so browser defaults drop out.
- Inspector output is a real CSS rule you can paste — grouped by concern, with four-sided longhands collapsed to shorthands (`margin`, `padding`, `inset`, `border-radius`, `border`) and inline colour swatches.
- Inspector now updates live as you hover, rather than only on click; clicking locks the element so you can read it.
- Added `::before` / `::after` styles, in their own collapsed section, skipped when no box is generated.
- Added `:hover` / `:focus` / `:active` and other state rules, read from the page's stylesheets since a computed style cannot show a state that isn't active. Cross-origin stylesheets are fetched by the service worker and re-parsed, and any that stay unreadable are reported rather than silently omitted.
- State rules carry their `@media` / `@supports` / `@container` conditions, and copy output wraps the rule in them.
- Added an optional "Toast API calls" toggle: JSON/XML/GraphQL responses show a short-lived toast on the page itself, so calls are visible with the side panel closed.
- Added a Page Styles panel: scans the page for every font stack and colour in use, with usage counts, a click-to-copy hex palette, and per-family sizes and weights.
- Extracted CSS formatting and selector parsing into `css-format.js`, shared by the panel and the content script, with assertions in `test_css_format.js`.

## 6.1

- Added a search box to the full-screen view, for searching within the currently open tab's content.

## 6.0

- Added a full-screen view button (expand icon) next to the Response/Payload/Headers/Decoded tabs — opens the current tab's content across the entire side panel for reading large bodies.
- "Console logs" filter is now off by default instead of on.
- Fixed duplicate/mismatched rows appearing when a page reused the same `XMLHttpRequest` instance for multiple requests.
- Fixed custom function decoders always failing under Manifest V3's Content Security Policy.
- Extracted the decoder engine into its own `decoders.js` module (no user-facing change).
- Fixed fetch response bodies being silently dropped, and SSE streams leaking memory over long-lived connections.
- Fixed the element-picker overlay drifting out of place under CSS-transformed ancestor elements.

## 5.1

- Fixed decoded URL parameters showing gibberish for plain path segments (e.g. `online-signature`) that only coincidentally matched the base64/base64url charset — the printable-output check let high-byte garbage through; now rejects it.
- Replaced toolbar emoji/glyph icons with proper SVG icons (crosshair, database, sliders, pause/play, trash, close) for consistent rendering across OSes.
- Restyled filter checkboxes (Errors only / API only / Console logs) to match the panel's dark theme instead of raw OS checkboxes; each now has its own accent color and hover/focus states.
- Row expand/collapse, decoder-type toggle, and collapsible section arrows now animate instead of snapping instantly.
- Added missing press/hover/focus feedback across several interactive elements (row headers, tabs, archived rows, form inputs).
