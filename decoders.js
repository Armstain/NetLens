// Pure decoding engine — no DOM, no chrome.* APIs. Everything here takes
// data in, returns data out, so it can run in the panel UI or under plain
// node (see test_partial_json.js) without a browser.
//
// `customDecoders` is owned by sidepanel.js (loaded from chrome.storage,
// edited by the decoder-manager UI) and passed in by the caller rather than
// held as a module global here, so this file has no mutable state of its own.

function isMostlyPrintable(s, asciiOnly = false) {
  if (!s || !s.length) return false;
  let bad = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!(c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 126) || (!asciiOnly && c >= 160 && c !== 0xFFFD))) bad++;
  }
  return bad / s.length < 0.1;
}

function bytesToText(bin) {
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
    return isMostlyPrintable(s) ? s : null;
  } catch { return null; }
}

function b64Decode(str) {
  if (!/^[A-Za-z0-9+/]{8,}={0,2}$/.test(str) || str.length % 4 !== 0) return null;
  try {
    return bytesToText(atob(str));
  } catch { return null; }
}

function b64UrlDecode(str) {
  if (!/^[A-Za-z0-9_-]{8,}$/.test(str)) return null;
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - str.length % 4) % 4);
  try {
    return bytesToText(atob(b64));
  } catch { return null; }
}

function hexDecodeStr(str) {
  if (!/^[0-9a-fA-F]{8,}$/.test(str) || str.length % 2 !== 0) return null;
  let out = '';
  for (let i = 0; i < str.length; i += 2) out += String.fromCharCode(parseInt(str.substr(i, 2), 16));
  return bytesToText(out);
}

function jwtDecode(str) {
  const parts = str.split('.');
  if (parts.length !== 3) return null;
  try {
    const h = b64UrlDecode(parts[0]);
    const p = b64UrlDecode(parts[1]);
    if (h == null || p == null) return null;
    return { header: JSON.parse(h), payload: JSON.parse(p), signature: parts[2] };
  } catch { return null; }
}

function unicodeEscapeDecode(str) {
  if (!/\\u[0-9a-fA-F]{4}/.test(str)) return null;
  const trimmed = str.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return null;
  try {
    const out = JSON.parse('"' + str.replace(/"/g, '\\"') + '"');
    return out !== str ? out : null;
  } catch { return null; }
}

function urlDecodeStr(str) {
  if (!/%[0-9a-fA-F]{2}/.test(str)) return null;
  const trimmed = str.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return null;
  try {
    const out = decodeURIComponent(str);
    return out !== str ? out : null;
  } catch { return null; }
}

function caesarShift(s, n) {
  return s.replace(/[A-Za-z]/g, (c) => {
    const b = c <= 'Z' ? 65 : 97;
    return String.fromCharCode((c.charCodeAt(0) - b + 26 - n) % 26 + b);
  });
}

function tryJsonValue(v) {
  if (typeof v !== 'string') return v;
  try {
    const p = JSON.parse(v);
    return (p && typeof p === 'object') ? p : v;
  } catch { return v; }
}

// step fns take a raw string, return string|object|null (null = doesn't apply)
const DECODER_STEPS = [
  { id: 'lzstring', label: 'LZString', auto: true, fn: (v) => {
      const d = LZString.decompressFromEncodedURIComponent(v);
      if (!d) return null;
      const parsed = tryJsonValue(d);
      return (typeof parsed === 'string' && !isMostlyPrintable(parsed, true)) ? null : parsed;
    } },
  { id: 'jwt', label: 'JWT', auto: true, fn: jwtDecode },
  { id: 'unicodeEscape', label: 'Unicode Escape', auto: true, fn: (v) => { const d = unicodeEscapeDecode(v); return d == null ? null : tryJsonValue(d); } },
  { id: 'urlDecode', label: 'URL Decode', auto: true, fn: (v) => { const d = urlDecodeStr(v); return d == null ? null : tryJsonValue(d); } },
  { id: 'base64', label: 'Base64', auto: true, fn: (v) => { const d = b64Decode(v); return d == null ? null : tryJsonValue(d); } },
  { id: 'base64url', label: 'Base64URL', auto: true, fn: (v) => { const d = b64UrlDecode(v); return d == null ? null : tryJsonValue(d); } },
  { id: 'hex', label: 'Hex', auto: true, fn: (v) => { const d = hexDecodeStr(v); return d == null ? null : tryJsonValue(d); } },
  { id: 'caesar', label: 'Caesar shift', auto: false, arg: { label: 'Shift', min: 1, max: 25, def: 9 },
    fn: (v, n) => caesarShift(v, n) },
  { id: 'json', label: 'JSON', auto: false, fn: (v) => {
      const s = v.trim();
      if (!s.startsWith('{') && !s.startsWith('[')) return null;
      try { const p = JSON.parse(s); return (p && typeof p === 'object') ? p : null; } catch { return null; }
    } },
];
const DECODER_STEP_MAP = Object.fromEntries(DECODER_STEPS.map(s => [s.id, s]));

function parseStep(ref) {
  const [id, raw] = String(ref).split(':');
  const step = DECODER_STEP_MAP[id];
  if (!step) return null;
  if (!step.arg) return { step };
  const n = raw === undefined ? step.arg.def : Number(raw);
  if (!Number.isInteger(n) || n < step.arg.min || n > step.arg.max) return null;
  return { step, arg: n };
}

function stepLabel(ref) {
  const p = parseStep(ref);
  if (!p) return null;
  return p.arg === undefined ? p.step.label : `${p.step.label} (${p.arg})`;
}

function chainLabel(steps) {
  return steps.map(s => stepLabel(s) || `${s} (unknown)`).join(' → ');
}

function runChainDecoder(steps, val) {
  let cur = val;
  for (const ref of steps) {
    const p = parseStep(ref);
    if (!p) return null;
    let out;
    try { out = p.step.fn(cur, p.arg); } catch { return null; }
    if (out == null) return null;
    cur = (typeof out === 'object') ? JSON.stringify(out) : out;
  }
  return tryJsonValue(cur);
}

function urlMatches(pattern, url) {
  const p = (pattern || '').trim().replace(/^[a-z]+:\/\//i, '').toLowerCase();
  if (!p) return true;
  if (!url) return false;
  let target;
  try { const u = new URL(url); target = (u.host + u.pathname).toLowerCase(); } catch { target = String(url).toLowerCase(); }
  if (!p.includes('*')) return target.includes(p);
  const glob = p.endsWith('/*') ? p.slice(0, -2) : p;
  const tail = glob === p ? '' : '(?:/.*)?';
  const re = new RegExp('^' + glob.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + tail + '$');
  return re.test(target);
}

function rulesFor(rules, url) {
  return (rules || []).filter(r => r && urlMatches(r.match, url));
}

function unwrapJsonString(val) {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if (t.length > 2 && t.startsWith('"') && t.endsWith('"')) {
    try { const s = JSON.parse(t); if (typeof s === 'string' && s.trim()) return s.trim(); } catch {}
  }
  return t;
}

function isUsefulResult(result, input) {
  return result != null && (typeof result === 'object' || (typeof result === 'string' && result !== input && isMostlyPrintable(result)));
}

function tryDecode(val, rules, url) {
  if (typeof val !== 'string' || !val.trim()) return null;
  val = unwrapJsonString(val);

  for (const rule of rulesFor(rules, url)) {
    if (rule.type !== 'chain' || !Array.isArray(rule.steps) || !rule.steps.length) continue;
    const result = runChainDecoder(rule.steps, val);
    if (isUsefulResult(result, val)) {
      return { method: rule.name || 'Rule', value: result, confidence: 'rule', steps: rule.steps.slice(), ruleId: rule.id };
    }
  }

  return autoDecode(val);
}

const AUTO_MAX_DEPTH = 3;
const LZ_URI_RE = /^[A-Za-z0-9+\-$]{16,}$/;

function autoDecode(val) {
  let fallback = null;
  const hit = (steps, value, confidence) => ({ method: chainLabel(steps), value, confidence, steps });
  const search = (cur, path, depth) => {
    for (const step of DECODER_STEPS) {
      if (!step.auto) continue;
      let out;
      try { out = step.fn(cur); } catch { continue; }
      if (out == null || out === cur) continue;
      const steps = [...path, step.id];
      if (typeof out === 'object') return hit(steps, out, 'json');
      if (!fallback) fallback = hit(steps, out, 'text');
      if (depth < AUTO_MAX_DEPTH) {
        const deeper = search(out, steps, depth + 1);
        if (deeper) return deeper;
      }
    }
    return null;
  };

  const found = search(val, [], 1);
  if (found) return found;

  const n = (val.charCodeAt(0) - 78 + 26) % 26;
  if (n && /^[A-Z]/.test(val) && LZ_URI_RE.test(val)) {
    try {
      const out = DECODER_STEP_MAP.lzstring.fn(caesarShift(val, n));
      if (out && typeof out === 'object') return hit([`caesar:${n}`, 'lzstring'], out, 'json');
    } catch {}
  }

  return fallback;
}

// Repairs bodies cut off at the 200KB capture cap.
function tryParsePartialJson(str) {
  if (typeof str !== 'string') return null;
  let raw = str.trim();
  if (!raw.startsWith('{') && !raw.startsWith('[')) return null;

  let s = raw;
  for (let attempt = 0; attempt < 50; attempt++) {
    let inString = false;
    let escaped = false;
    const stack = [];

    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
      } else {
        if (c === '"') {
          inString = true;
        } else if (c === '{' || c === '[') {
          stack.push(c);
        } else if (c === '}') {
          if (stack.length && stack[stack.length - 1] === '{') stack.pop();
        } else if (c === ']') {
          if (stack.length && stack[stack.length - 1] === '[') stack.pop();
        }
      }
    }

    let candidate = s;
    if (inString) candidate += '"';

    let suffix = '';
    for (let i = stack.length - 1; i >= 0; i--) {
      suffix += stack[i] === '{' ? '}' : ']';
    }

    try {
      const result = JSON.parse(candidate + suffix);
      if (result && typeof result === 'object') return result;
    } catch {}

    const lastBoundary = Math.max(s.lastIndexOf(','), s.lastIndexOf('{'), s.lastIndexOf('['));
    if (lastBoundary > 0 && lastBoundary < s.length - 1) {
      s = s.slice(0, lastBoundary + (s[lastBoundary] === ',' ? 0 : 1));
    } else if (s.length > 1) {
      s = s.slice(0, -1);
    } else {
      break;
    }
  }

  return null;
}

function tryDecodeStructure(val, rules, url) {
  if (typeof val !== 'string') return null;

  try {
    const trimmed = val.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = tryParsePartialJson(trimmed);
      }
      if (parsed && typeof parsed === 'object') {
        let hasDecoded = false;
        const decodedStruct = structuredClone(parsed);

        let checked = 0;
        const MAX_RECURSE_CHECKS = 1000;
        const recurse = (obj) => {
          if (++checked > MAX_RECURSE_CHECKS) return;
          if (Array.isArray(obj)) {
            for (let i = 0; i < obj.length; i++) {
              if (checked > MAX_RECURSE_CHECKS) break;
              if (typeof obj[i] === 'string') {
                const dec = tryDecode(obj[i], rules, url);
                if (dec) {
                  obj[i] = { __decoded: true, method: dec.method, value: dec.value, confidence: dec.confidence };
                  hasDecoded = true;
                }
              } else if (obj[i] && typeof obj[i] === 'object') {
                recurse(obj[i]);
              }
            }
          } else if (obj && typeof obj === 'object') {
            for (const [k, v] of Object.entries(obj)) {
              if (checked > MAX_RECURSE_CHECKS) break;
              if (typeof v === 'string') {
                const dec = tryDecode(v, rules, url);
                if (dec) {
                  obj[k] = { __decoded: true, method: dec.method, value: dec.value, confidence: dec.confidence };
                  hasDecoded = true;
                }
              } else if (v && typeof v === 'object') {
                recurse(v);
              }
            }
          }
        };

        recurse(decodedStruct);
        if (hasDecoded) {
          return { method: 'JSON Structure', value: decodedStruct };
        }
        return null;
      }
    }
  } catch {}

  return tryDecode(val, rules, url);
}

function hasDecodableData(d, rules) {
  if (rulesFor(rules, d.url).some(r => r.type === 'function' && (r.match || '').trim())) return true;
  try {
    const u = new URL(d.url);
    for (const [, val] of u.searchParams) {
      if (tryDecodeStructure(val, rules, d.url)) return true;
    }
    for (const val of u.pathname.split('/').filter(Boolean)) {
      if (tryDecodeStructure(val, rules, d.url)) return true;
    }
  } catch {}
  if (d.requestBody && tryDecodeStructure(d.requestBody, rules, d.url)) return true;
  if (d.responseBody && tryDecodeStructure(d.responseBody, rules, d.url)) return true;
  for (const val of Object.values(d.requestHeaders || {})) {
    if (tryDecodeStructure(val, rules, d.url)) return true;
  }
  for (const val of Object.values(d.responseHeaders || {})) {
    if (tryDecodeStructure(val, rules, d.url)) return true;
  }
  return false;
}

if (typeof module !== 'undefined') {
  module.exports = {
    isMostlyPrintable, b64Decode, b64UrlDecode, hexDecodeStr, jwtDecode,
    unicodeEscapeDecode, urlDecodeStr, tryJsonValue, caesarShift, autoDecode, DECODER_STEPS, DECODER_STEP_MAP,
    parseStep, stepLabel, chainLabel, urlMatches, rulesFor, unwrapJsonString, isUsefulResult,
    runChainDecoder, tryDecode, tryParsePartialJson, tryDecodeStructure, hasDecodableData,
  };
}
