// Shared formatting and classification for captured requests. Pure functions,
// no DOM — loaded into both the side panel and the page's content script so the
// toast and the request list agree on what counts as an error, an API call, or
// a write.

function fmtDuration(ms) {
  if (ms == null) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusClass(d) {
  // Cancelled by the page itself, so neither a failure nor a status class
  // any toast filter is keyed on.
  if (d.aborted) return 'aborted';
  if (d.failed || d.status === 0) return 'failed';
  if (d.status >= 500) return 's5xx';
  if (d.status >= 400) return 's4xx';
  if (d.status >= 300) return 's3xx';
  if (d.status >= 200) return 's2xx';
  return '';
}

function isError(d) {
  if (d.kind === 'log') return d.level === 'error';
  // An unclean close is a dropped connection, which is worth surfacing; a
  // frame is just payload and is never an error by itself.
  if (d.kind === 'ws') return d.event === 'error' || (d.event === 'close' && d.wasClean === false);
  if (d.kind === 'wsframe') return false;
  if (d.aborted) return false;
  return d.failed || d.status === 0 || d.status >= 400;
}

function isSocket(d) {
  return d.kind === 'ws' || d.kind === 'wsframe';
}

function isLog(d) {
  return d.kind === 'log';
}

function logTime(startedAt) {
  const t = new Date(startedAt);
  if (!Number.isFinite(t.getTime())) return '';
  return t.toTimeString().slice(0, 8) + '.' + String(t.getMilliseconds()).padStart(3, '0');
}

// A log's message is a capped preview. Always read the captured arguments
// directly, including values hidden under a collapsed tree node.
function logText(d, pretty = false) {
  if (!Array.isArray(d.args) || !d.args.length) return d.message || '';
  return d.args.map((v) => typeof v === 'string' ? v : JSON.stringify(v, null, pretty ? 2 : 0))
    .join(pretty ? '\n' : ' ');
}

function formatLog(d) {
  const time = logTime(d.startedAt);
  const body = logText(d, true);
  const lines = [(time ? '[' + time + '] ' : '') + (d.level || 'log').toUpperCase(), body];
  if (d.source) lines.push('Source: ' + d.source);
  if (d.stack && !body.includes(d.stack)) lines.push('Stack:\n' + d.stack);
  if (d.logTruncated) lines.push('[Truncated: ' + d.logTruncated + ']');
  return lines.join('\n');
}

function sameLog(a, b) {
  return isLog(a) && isLog(b) && !a.logTruncated && !b.logTruncated &&
    a.level === b.level && a.message === b.message && a.source === b.source &&
    a.stack === b.stack && JSON.stringify(a.args) === JSON.stringify(b.args);
}

function matchesScope(d, scope, levels) {
  if (scope === 'api') return !isLog(d) && (isSocket(d) || !!d.pending || isApi(d));
  if (scope === 'console') return isLog(d) && (!levels.size || levels.has(d.level));
  return true;
}

function isApi(d) {
  const ct = d.contentType || '';
  if (/^(image|font|audio|video)\/|text\/css|javascript|ecmascript|wasm|source-?map/i.test(ct)) return false;
  return !(/text\/x-component/i.test(ct) && d.method === 'GET');
}

// Hard, measurable signals only — no guessing that request X caused error Y.
// A slow or oversized response is a fact about that one entry; correlating it
// with something else on the page is a different, much less reliable feature.
const SLOW_MS = 3000;
const LARGE_BYTES = 1024 * 1024;

function isSlow(d, thresholdMs = SLOW_MS) {
  // A socket's duration is how long it stayed connected, which says nothing
  // about latency — flagging a healthy long-lived socket as slow is noise.
  if (isLog(d) || isSocket(d)) return false;
  return typeof d.duration === 'number' && d.duration >= thresholdMs;
}

function isLarge(d, thresholdBytes = LARGE_BYTES) {
  if (isLog(d) || isSocket(d)) return false;
  return typeof d.responseSize === 'number' && d.responseSize >= thresholdBytes;
}

// Buckets a capture list into the diagnostic categories. A single entry can
// land in more than one bucket (failed AND slow), each bucket is independent.
function diagnose(list) {
  const out = { failed: [], consoleErrors: [], slow: [], large: [] };
  for (const d of list || []) {
    if (isLog(d)) {
      if (d.level === 'error') out.consoleErrors.push(d);
      continue;
    }
    if (isError(d)) out.failed.push(d);
    if (isSlow(d)) out.slow.push(d);
    if (isLarge(d)) out.large.push(d);
  }
  return out;
}

function pathOf(url) {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

function isGraphql(d) {
  return /graphql/i.test(d.url) || /graphql/i.test(d.contentType || '');
}

// ponytail: keyword sniff, parse the document if a query named e.g. mutationLog misfires
function isGqlMutation(d) {
  return /(^|[\s"{[(])mutation[\s({]/.test(d.requestBody || '');
}

// ------------------------------------------------------------ toast settings
// No OPTIONS: a CORS preflight is issued by the browser itself, never through
// the patched fetch/XHR in injected.js, and there's no webRequest permission —
// so an OPTIONS chip could never match anything.
const TOAST_METHOD_GROUPS = {
  reads: ['GET', 'HEAD'],
  writes: ['POST', 'PUT', 'PATCH', 'DELETE'],
};
const TOAST_METHODS = [...TOAST_METHOD_GROUPS.reads, ...TOAST_METHOD_GROUPS.writes];
const TOAST_STATUS_CLASSES = ['s2xx', 's3xx', 's4xx', 's5xx', 'failed'];
const TOAST_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];

const ALL_METHODS_ON = { GET: true, HEAD: true, POST: true, PUT: true, PATCH: true, DELETE: true };

const DEFAULT_TOAST_SETTINGS = {
  enabled: false,
  status: { s2xx: false, s3xx: false, s4xx: true, s5xx: true, failed: true },
  methods: { ...ALL_METHODS_ON },
  slowMs: 0,
  urlMatch: '',
  gqlMutationsOnly: false,
  dismissMs: 4000,
  errorDismissMs: 8000,
  maxStack: 4,
  dedupe: true,
  position: 'bottom-right',
  bodyPeek: false,
};

const TOAST_PRESETS = {
  errors: {
    status: { s2xx: false, s3xx: false, s4xx: true, s5xx: true, failed: true },
    methods: { ...ALL_METHODS_ON },
    slowMs: 0,
    gqlMutationsOnly: false,
  },
  mutations: {
    status: { s2xx: true, s3xx: true, s4xx: true, s5xx: true, failed: true },
    methods: { GET: false, HEAD: false, POST: true, PUT: true, PATCH: true, DELETE: true },
    slowMs: 0,
    gqlMutationsOnly: true,
  },
  slow: {
    status: { s2xx: false, s3xx: false, s4xx: false, s5xx: false, failed: false },
    methods: { ...ALL_METHODS_ON },
    slowMs: 1000,
    gqlMutationsOnly: false,
  },
  all: {
    status: { s2xx: true, s3xx: true, s4xx: true, s5xx: true, failed: true },
    methods: { ...ALL_METHODS_ON },
    slowMs: 0,
    gqlMutationsOnly: false,
  },
};

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Stored settings are merged over the defaults rather than trusted wholesale, so
// a field added in a later version still has a value on an old saved object.
function normalizeToastSettings(raw) {
  const d = DEFAULT_TOAST_SETTINGS;
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: !!s.enabled,
    status: { ...d.status, ...(s.status || {}) },
    methods: { ...d.methods, ...(s.methods || {}) },
    slowMs: clampNum(s.slowMs, d.slowMs, 0, 600000),
    urlMatch: typeof s.urlMatch === 'string' ? s.urlMatch : '',
    gqlMutationsOnly: !!s.gqlMutationsOnly,
    dismissMs: clampNum(s.dismissMs, d.dismissMs, 500, 120000),
    errorDismissMs: clampNum(s.errorDismissMs, d.errorDismissMs, 500, 120000),
    maxStack: clampNum(s.maxStack, d.maxStack, 1, 20),
    dedupe: s.dedupe !== false,
    position: TOAST_POSITIONS.includes(s.position) ? s.position : d.position,
    bodyPeek: !!s.bodyPeek,
  };
}

// `/pattern/flags` is treated as a regex, anything else as a case-insensitive
// substring. A regex that does not compile falls back to substring rather than
// throwing on every single request.
function buildUrlTest(src) {
  const re = /^\/(.*)\/([a-z]*)$/i.exec(src);
  if (re) {
    try {
      const compiled = new RegExp(re[1], re[2]);
      // A g or y flag makes test() resume from lastIndex, so the same regex
      // would match one request and miss the next identical one.
      return (url) => { compiled.lastIndex = 0; return compiled.test(url); };
    } catch {}
  }
  const needle = src.toLowerCase();
  return (url) => String(url).toLowerCase().includes(needle);
}

let urlTestCache = { src: null, test: null };

function urlAllows(settings, url) {
  const src = settings.urlMatch || '';
  if (!src) return true;
  if (urlTestCache.src !== src) urlTestCache = { src, test: buildUrlTest(src) };
  return urlTestCache.test(url);
}

// A fetch rejection carries no contentType, so isApi() alone would drop exactly
// the calls worth interrupting for: dead endpoints, CORS blocks, offline.
// An unlisted method (PROPFIND, custom verbs) passes unless explicitly unticked.
function toastMatch(d, settings) {
  const s = settings;
  if (!s || !s.enabled || d.kind === 'log' || d.aborted) return false;
  if (!isApi(d) && !d.failed) return false;
  if (s.methods[d.method] === false) return false;
  if (s.gqlMutationsOnly && isGraphql(d) && !isGqlMutation(d)) return false;
  if (!urlAllows(s, d.url)) return false;
  if (s.status[statusClass(d)]) return true;
  if (s.slowMs > 0 && d.duration > s.slowMs) return true;
  return false;
}

// Headers are edited as text, so they have to survive a round trip through it.
// Split on the FIRST colon only: values routinely contain colons (URLs, IPv6,
// timestamps) and splitting on all of them silently corrupts the header.
function parseHeaderLines(text) {
  const out = {};
  const raw = text == null ? '' : String(text);
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf(':');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    if (k) out[k] = t.slice(i + 1).trim();
  }
  return out;
}

function formatHeaderLines(headers) {
  return Object.keys(headers || {}).map((k) => `${k}: ${headers[k]}`).join('\n');
}

// Pretty-prints a JSON body so it can be edited and diffed line by line.
// Returns null for anything that is not JSON, so callers can fall back to the
// raw text rather than mangling form-encoded or plain-text bodies.
function prettyJson(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t || (t[0] !== '{' && t[0] !== '[')) return null;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return null;
  }
}

// The cap on the *differing middle section* after trimming, not on the raw
// input — see below. This is the real safety valve, for the rare body where
// changes are spread throughout rather than localized to a few fields.
const DIFF_MAX_LINES = 2500;

function lcsDiff(a, b) {
  const n = a.length;
  const m = b.length;
  const dp = [];
  for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: ' ', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: '-', text: a[i] }); i++; }
    else { out.push({ type: '+', text: b[j] }); j++; }
  }
  while (i < n) { out.push({ type: '-', text: a[i] }); i++; }
  while (j < m) { out.push({ type: '+', text: b[j] }); j++; }
  return out;
}

// Longest-common-subsequence line diff, over just the part that actually
// changed. A replay response is nearly always the same shape as the
// original — one field differs inside thousands of identical lines — so the
// O(n*m) DP table only has to cover the stretch between the first and last
// differing line, found by trimming the common prefix and suffix first. A
// two-line diff of a 6000-line body now costs a handful of comparisons
// instead of 36 million.
// ponytail: still O(n*m) on whatever is left after trimming, so a body that
// differs throughout rather than in one place can still hit the cap. Swap in
// Myers if that turns out to matter in practice.
function diffLines(before, after) {
  const a = String(before == null ? '' : before).split('\n');
  const b = String(after == null ? '' : after).split('\n');

  let start = 0;
  const maxStart = Math.min(a.length, b.length);
  while (start < maxStart && a[start] === b[start]) start++;

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }

  const aMid = a.slice(start, aEnd);
  const bMid = b.slice(start, bEnd);
  if (aMid.length > DIFF_MAX_LINES || bMid.length > DIFF_MAX_LINES) return null;

  const prefix = a.slice(0, start).map((text) => ({ type: ' ', text }));
  const suffix = a.slice(aEnd).map((text) => ({ type: ' ', text }));
  return prefix.concat(lcsDiff(aMid, bMid), suffix);
}

// Long runs of identical lines are noise — a 600-line response with three
// changed fields should not render 597 unchanged ones. Collapsed runs become a
// single '@' row carrying the count.
function collapseDiff(rows, context = 3) {
  if (!Array.isArray(rows)) return [];
  const keep = new Array(rows.length).fill(false);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].type === ' ') continue;
    for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) keep[j] = true;
  }
  const out = [];
  let run = 0;
  for (let i = 0; i < rows.length; i++) {
    if (keep[i]) {
      if (run > 0) { out.push({ type: '@', text: `${run} unchanged line${run === 1 ? '' : 's'}`, count: run }); run = 0; }
      out.push(rows[i]);
    } else {
      run++;
    }
  }
  if (run > 0) out.push({ type: '@', text: `${run} unchanged line${run === 1 ? '' : 's'}`, count: run });
  return out;
}

// Groups saved sessions by day. Compares against local midnight rather than a
// rolling 24h window, so a session from 11pm last night reads as Yesterday at
// 1am, not Today.
function dayLabel(ts, now) {
  const n = new Date(now == null ? Date.now() : now);
  const midnight = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const DAY = 86400000;
  if (ts >= midnight) return 'Today';
  if (ts >= midnight - DAY) return 'Yesterday';
  const d = new Date(ts);
  if (ts >= midnight - 6 * DAY) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

const DEFAULT_SHORTCUTS = {
  reveal: 'Alt+Shift+R',
  inspect: 'Alt+Shift+C',
};

const SHORTCUT_OPTIONS = [
  'Alt+Shift+R',
  'Alt+Shift+C',
  'Alt+Shift+X',
  'Alt+Shift+S',
  'Alt+Shift+I',
  'Alt+R',
  'Alt+C',
  'Alt+X',
  'Ctrl+Shift+R',
  'Ctrl+Shift+C',
  'Ctrl+Shift+X',
  'none',
];

function normalizeShortcuts(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    reveal: typeof s.reveal === 'string' && (SHORTCUT_OPTIONS.includes(s.reveal) || s.reveal === 'none') ? s.reveal : DEFAULT_SHORTCUTS.reveal,
    inspect: typeof s.inspect === 'string' && (SHORTCUT_OPTIONS.includes(s.inspect) || s.inspect === 'none') ? s.inspect : DEFAULT_SHORTCUTS.inspect,
  };
}

function matchesShortcut(e, shortcutStr) {
  if (!shortcutStr || shortcutStr === 'none' || !e) return false;
  const parts = shortcutStr.split('+').map((s) => s.trim().toLowerCase());
  const needsCtrl = parts.includes('ctrl') || parts.includes('control');
  const needsAlt = parts.includes('alt');
  const needsShift = parts.includes('shift');
  const needsMeta = parts.includes('cmd') || parts.includes('meta') || parts.includes('command');
  const keyPart = parts.find((p) => !['ctrl', 'control', 'alt', 'shift', 'cmd', 'meta', 'command'].includes(p));

  if (Boolean(e.ctrlKey) !== needsCtrl) return false;
  if (Boolean(e.altKey) !== needsAlt) return false;
  if (Boolean(e.shiftKey) !== needsShift) return false;
  if (Boolean(e.metaKey) !== needsMeta) return false;
  if (!keyPart) return false;

  const k = (e.key || '').toLowerCase();
  const c = (e.code || '').toLowerCase();
  return k === keyPart || c === `key${keyPart}` || c === `digit${keyPart}`;
}

if (typeof module !== 'undefined') {
  module.exports = {
    fmtDuration, fmtSize, statusClass, isError, isLog, isApi, pathOf,
    logTime, logText, formatLog, sameLog, matchesScope,
    parseHeaderLines, formatHeaderLines,
    prettyJson, diffLines, collapseDiff,
    isSlow, isLarge, diagnose, SLOW_MS, LARGE_BYTES, isSocket,
    dayLabel,
    TOAST_METHODS, TOAST_METHOD_GROUPS, TOAST_STATUS_CLASSES, TOAST_POSITIONS,
    DEFAULT_TOAST_SETTINGS, TOAST_PRESETS, normalizeToastSettings, buildUrlTest, toastMatch,
    DEFAULT_SHORTCUTS, SHORTCUT_OPTIONS, normalizeShortcuts, matchesShortcut,
  };
}
