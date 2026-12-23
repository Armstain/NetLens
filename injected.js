
(() => {
  if (window.__netlens_installed) return;
  window.__netlens_installed = true;

  // Page scripts can post __netlens_config too, so clamp to what the panel offers.
  const clampMaxBody = (n) => Math.min(Math.max(Number(n) || 0, 1024), 50 * 1024 * 1024);
  // Settings arrive from the content script a moment after load. They are
  // deliberately not cached in the page's localStorage: that is the site's
  // storage, and the site could see and change whatever was left there.
  let MAX_BODY = 200 * 1024;
  // Earlier versions did cache them there, so clear what they left behind.
  try {
    localStorage.removeItem('__netlens_max_body');
    localStorage.removeItem('__netlens_capture_all_logs');
  } catch {}
  const FLUSH_MS = 100;
  // A page can fire thousands of requests inside one flush window. Sending
  // them as a single postMessage means structured-cloning every body at once,
  // and `push(...batch)` on the receiving side would also risk blowing the
  // argument limit. Flushing early bounds both without dropping captures.
  const MAX_BATCH = 400;

  let queue = [];
  let flushTimer = null;
  let seq = 0;

  const now = () => performance.now();

  function absolutize(url) {
    try { return new URL(url, location.href).href; } catch { return String(url); }
  }

  function truncate(text) {
    if (typeof text !== 'string') return { body: null, truncated: false, size: 0 };
    const size = text.length;
    if (size > MAX_BODY) return { body: text.slice(0, MAX_BODY), truncated: true, size };
    return { body: text, truncated: false, size };
  }

  function serializeRequestBody(body) {
    try {
      if (body == null) return null;
      if (typeof body === 'string') return truncate(body).body;
      if (body instanceof URLSearchParams) return body.toString();
      if (typeof FormData !== 'undefined' && body instanceof FormData) return '[FormData]';
      if (typeof Blob !== 'undefined' && body instanceof Blob) return `[Blob ${body.size} bytes, ${body.type || 'unknown type'}]`;
      if (body instanceof ArrayBuffer) return `[Binary ${body.byteLength} bytes]`;
      if (ArrayBuffer.isView(body)) return `[Binary ${body.byteLength} bytes]`;
      return '[Unserializable request body]';
    } catch {
      return null;
    }
  }

  function enqueue(entry) {
    queue.push(entry);
    if (queue.length >= MAX_BATCH) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      flush();
      return;
    }
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
  }

  function flush() {
    flushTimer = null;
    if (!queue.length) return;
    // A request that finished inside the flush window needs no placeholder.
    const done = new Set();
    for (const d of queue) if (!d.pending && d.kind !== 'streamchunk') done.add(d.id);
    const batch = queue.filter((d) => !d.pending || !done.has(d.id));
    queue = [];
    openChunks.clear();
    try { window.postMessage({ __netlens: true, batch }, '*'); } catch {}
  }

  const READABLE_CT = /json|text|xml|javascript|x-www-form-urlencoded/i;

  // Long-lived streams. clone() tees the body, and a branch nobody drains at
  // the producer's rate buffers without bound — on an SSE feed that never
  // ends, forever. Match before READABLE_CT, which "text" and "json" catch.
  const STREAM_CT = /event-stream|x-ndjson|stream\+json/i;

  const isReadableBody = (ct) => READABLE_CT.test(ct) && !STREAM_CT.test(ct);

  const MAX_TIMELINE = 5000;
  const openChunks = new Map();

  function emitChunk(id, startedAt, text, offset, t) {
    const open = openChunks.get(id);
    if (open) {
      open.text += text;
      open.marks.push([offset, t]);
      return;
    }
    const chunk = { id, startedAt, kind: 'streamchunk', text, marks: [[offset, t]] };
    openChunks.set(id, chunk);
    enqueue(chunk);
  }

  function drainStream(res, base, start) {
    let reader;
    try { reader = res.body.getReader(); } catch { return false; }
    const decoder = new TextDecoder();
    const timeline = [];
    let raw = '';
    let size = 0;
    let truncated = false;

    const push = (text) => {
      if (!text) return;
      size += text.length;
      if (truncated) return;
      const room = MAX_BODY - raw.length;
      if (text.length > room) {
        text = text.slice(0, room);
        truncated = true;
      }
      raw += text;
      const t = Math.round(now() - start);
      if (timeline.length < MAX_TIMELINE) timeline.push([raw.length, t]);
      emitChunk(base.id, base.startedAt, text, raw.length, t);
    };
    const finish = (extra) => enqueue({
      ...base,
      duration: now() - start,
      responseBody: raw,
      truncated,
      responseSize: size,
      streamed: true,
      streamTimeline: timeline,
      ...extra,
    });
    const pump = () => reader.read().then(({ done, value }) => {
      if (done) {
        push(decoder.decode());
        finish();
        return;
      }
      push(decoder.decode(value, { stream: true }));
      pump();
    }, (err) => finish({ streamError: (err && err.message) || 'Stream ended early' }));

    enqueue({ ...base, pending: true, streaming: true, responseBody: '', responseSize: 0, streamTimeline: [] });
    pump();
    return true;
  }

  const PENDING_BODY = '[pending, response appears when the request finishes]';

  // ------------------------------------------------------------------ logs
  // Sliding one-second window shared by anything that can fire faster than
  // it's worth capturing: reset-and-warn on window flip, increment-and-check
  // per call. Console logs and socket frames both need one; this is that
  // logic written once.
  function makeRateLimiter(limit, label) {
    let windowStart = now();
    let count = 0;
    let dropped = 0;
    return function allowed() {
      const t = now();
      if (t - windowStart > 1000) {
        if (dropped > 0) {
          enqueue({ id: ++seq, kind: 'log', level: 'warn', message: `NetLens: ${dropped} ${label} dropped (rate limit)`, args: [], startedAt: Date.now() });
        }
        windowStart = t;
        count = 0;
        dropped = 0;
      }
      count++;
      if (count > limit) { dropped++; return false; }
      return true;
    };
  }

  const logAllowed = makeRateLimiter(50, 'log(s)');

  // One log call may hand over an object graph of any size, and this runs on
  // the page's own thread whether or not the panel is open, so the walk is
  // bounded in total as well as in depth and breadth.
  const LOG_LIMITS = {
    standard: { depth: 4, items: 50, nodes: 2000, chars: 1024 * 1024 },
    deep: { depth: 8, items: 200, nodes: 6000, chars: 2 * 1024 * 1024 },
    extended: { depth: 12, items: 500, nodes: 12000, chars: 5 * 1024 * 1024 },
  };
  let logLimits = LOG_LIMITS.standard;

  function captureArgs(args) {
    const { depth, items } = logLimits;
    let { nodes, chars } = logLimits;
    let errorStack;
    const ancestors = new WeakSet();
    const reasons = new Set();
    const clip = (text) => {
      if (text.length > chars) {
        reasons.add('text limit');
        text = text.slice(0, chars);
      }
      chars -= text.length;
      return text;
    };
    const stop = (i) => {
      if (nodes <= 0) reasons.add('value limit');
      else if (chars <= 0) reasons.add('text limit');
      else if (i >= items) reasons.add('item limit');
      else return false;
      return true;
    };
    const walk = (val, remaining) => {
      nodes--;
      if (typeof val === 'string') return clip(val);
      if (val === undefined || (typeof val === 'number' && !Number.isFinite(val))) return String(val);
      if (typeof val === 'bigint') return clip(String(val) + 'n');
      if (typeof val === 'symbol') return clip(String(val));
      if (typeof val === 'function') return clip('[Function ' + (val.name || 'anonymous') + ']');
      if (typeof val !== 'object' || val === null) return val;
      if (ancestors.has(val)) return '[Circular]';
      ancestors.add(val);
      try {
        if (typeof Element !== 'undefined' && val instanceof Element) return '[' + val.tagName + ']';
        const tag = Object.prototype.toString.call(val);
        if (tag === '[object Error]') {
          const stack = String(val.stack || '');
          const text = clip(stack && stack.includes(val.message) ? stack : String(val) + (stack ? '\n' + stack : ''));
          if (remaining === depth && stack && !errorStack) errorStack = text;
          return text;
        }
        if (tag === '[object Date]') return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
        if (tag === '[object RegExp]') return clip(String(val));
        const array = Array.isArray(val);
        if (!remaining) {
          reasons.add('depth limit');
          return array ? '[Array]' : '[Object]';
        }
        const read = (key) => {
          const desc = Object.getOwnPropertyDescriptor(val, key);
          if (!desc || desc.get) {
            nodes--;
            return desc ? '[Getter]' : '[Empty]';
          }
          return walk(val[key], remaining - 1);
        };
        if (array) {
          const out = [];
          for (let i = 0; i < val.length; i++) {
            if (stop(i)) { out.push('[… truncated]'); break; }
            out.push(read(i));
          }
          return out;
        }
        if (tag === '[object Map]' || tag === '[object Set]') {
          const map = tag === '[object Map]';
          const out = [];
          for (const item of val) {
            if (stop(out.length)) { out.push('[… truncated]'); break; }
            if (map) {
              const key = walk(item[0], remaining - 1);
              if (stop(out.length)) { out.push('[… truncated]'); break; }
              out.push([key, walk(item[1], remaining - 1)]);
            } else out.push(walk(item, remaining - 1));
          }
          return { [(map ? 'Map' : 'Set') + '(' + val.size + ')']: out };
        }
        const out = Object.create(null);
        let count = 0;
        for (const key in val) {
          if (!Object.hasOwn(val, key)) continue;
          if (stop(count++) || key.length > chars) {
            if (key.length > chars) reasons.add('text limit');
            out['…'] = 'truncated';
            break;
          }
          chars -= key.length;
          out[key] = read(key);
        }
        return out;
      } catch {
        reasons.add('unreadable value');
        return '[Unserializable]';
      } finally {
        ancestors.delete(val);
      }
    };
    const safeArgs = [];
    for (const arg of args) {
      if (stop(0)) { safeArgs.push('[… truncated]'); break; }
      safeArgs.push(walk(arg, depth));
    }
    return { safeArgs, reasons, errorStack };
  }

  function enqueueLog(level, args, extra) {
    if (!logAllowed()) return;
    const { safeArgs, reasons, errorStack } = captureArgs(args);
    if (!extra) extra = { source: consoleLocation(), stack: errorStack };
    if (typeof extra.stack === 'string' && extra.stack.length > logLimits.chars) {
      extra.stack = extra.stack.slice(0, logLimits.chars);
      reasons.add('stack limit');
    }
    const text = safeArgs.map((s) => typeof s === 'string' ? s : JSON.stringify(s)).join(' ');
    const message = truncate(text).body;
    enqueue({
      id: ++seq, kind: 'log', level, message, args: safeArgs, startedAt: Date.now(),
      logSize: text.length + message.length,
      ...(reasons.size ? { logTruncated: [...reasons].join(', ') } : {}),
      ...extra,
    });
  }

  let captureAllLogs = true;

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.__netlens_config && event.data.maxBody > 0) {
      MAX_BODY = clampMaxBody(event.data.maxBody);
    }
    const preset = event.data.logCapture;
    if (event.data.__netlens_config && typeof preset === 'string' && Object.hasOwn(LOG_LIMITS, preset)) {
      logLimits = LOG_LIMITS[preset];
    }
    if (event.data.__netlens_config && event.data.captureAllLogs !== undefined) {
      captureAllLogs = Boolean(event.data.captureAllLogs);
      // Logs from before the setting arrived were captured under the default.
      // Drop the ones still waiting to be sent that it would have skipped.
      if (!captureAllLogs) {
        queue = queue.filter((d) => d.kind !== 'log' || d.level === 'error' || d.level === 'warn');
      }
    }
  });

  const LOG_METHODS = [
    ['error', console.error],
    ['warn', console.warn],
    ['info', console.info],
    ['log', console.log],
    ['debug', console.debug],
  ];

  for (const [level, orig] of LOG_METHODS) {
    if (typeof orig !== 'function') continue;
    console[level] = function netlensConsole(...args) {
      try { orig.apply(console, args); } finally {
        if (captureAllLogs || level === 'error' || level === 'warn') {
          try { enqueueLog(level, args); } catch {}
        }
      }
    };
  }

  // V8 includes an Error heading, Firefox starts directly with the frames.
  // Skip this helper, enqueueLog and our wrapper. Some engines omit stacks.
  function consoleLocation() {
    try {
      const frames = new Error().stack.split('\n');
      const caller = frames[frames[0].startsWith('Error') ? 4 : 3] || '';
      const match = caller.match(/(?:^|@|\(|\s)((?:https?|file|blob|webpack|moz-extension|chrome-extension):.+?:\d+:\d+)\)?$/);
      if (match) return match[1];
    } catch {}
  }

  window.addEventListener('error', (e) => {
    try {
      const err = e.error;
      enqueueLog('error', [err ? (err.message || String(err)) : e.message], {
        stack: err && err.stack ? err.stack : null,
        source: e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : null,
      });
    } catch {}
  });

  window.addEventListener('unhandledrejection', (e) => {
    try {
      const reason = e.reason;
      const msg = reason instanceof Error ? reason.message : String(reason);
      enqueueLog('error', [`Unhandled rejection: ${msg}`], {
        stack: reason && reason.stack ? reason.stack : null,
      });
    } catch {}
  });

  // ------------------------------------------------------------ overrides
  const overrides = new Map();
  const MAX_OVERRIDES = 50;
  const overrideKey = (method, url) => `${String(method || 'GET').toUpperCase()} ${absolutize(url)}`;

  function findOverride(method, url) {
    if (!overrides.size) return null;
    return overrides.get(overrideKey(method, url)) || null;
  }

  function sanitizeOverride(raw) {
    const r = raw || {};
    const status = Math.round(Number(r.status));
    const headers = {};
    for (const k of Object.keys(r.headers || {})) headers[k] = String(r.headers[k]);
    return {
      method: String(r.method || 'GET').toUpperCase(),
      url: absolutize(String(r.url || '')),
      status: status >= 200 && status <= 599 ? status : 200,
      statusText: String(r.statusText || ''),
      headers,
      body: r.body == null ? '' : String(r.body),
    };
  }

  function overrideResponse(o) {
    const body = o.status === 204 || o.status === 205 || o.status === 304 ? null : o.body;
    let res;
    try {
      res = new Response(body, { status: o.status, statusText: o.statusText, headers: o.headers });
    } catch {
      res = new Response(body, { status: o.status });
    }
    try { Object.defineProperty(res, 'url', { value: o.url }); } catch {}
    return res;
  }

  function overrideHeaderValue(o, name) {
    const want = String(name).toLowerCase();
    for (const k of Object.keys(o.headers)) if (k.toLowerCase() === want) return o.headers[k];
    return null;
  }

  const XHR_OVERRIDE_PROPS = ['status', 'statusText', 'responseText', 'response', 'responseURL', 'getResponseHeader', 'getAllResponseHeaders'];

  function xhrProtoGetter(name) {
    for (let p = XMLHttpRequest.prototype; p; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, name);
      if (d) return d.get || null;
    }
    return null;
  }

  function clearXhrOverride(xhr) {
    if (!xhr.__netlensOverride) return;
    xhr.__netlensOverride = null;
    for (const k of XHR_OVERRIDE_PROPS) { try { delete xhr[k]; } catch {} }
  }

  function applyXhrOverride(xhr, o) {
    const state = xhrProtoGetter('readyState');
    const rs = () => (state ? state.call(xhr) : 4);
    const passthrough = (name, minState, value) => {
      const get = xhrProtoGetter(name);
      Object.defineProperty(xhr, name, {
        configurable: true,
        get() { return rs() >= minState ? value() : get && get.call(xhr); },
      });
    };
    passthrough('status', 2, () => o.status);
    passthrough('statusText', 2, () => o.statusText);
    passthrough('responseURL', 2, () => o.url);
    passthrough('responseText', 3, () => o.body);
    passthrough('response', 4, () => {
      if (xhr.responseType !== 'json') return o.body;
      try { return JSON.parse(o.body); } catch { return null; }
    });
    const origGet = xhr.getResponseHeader;
    const origAll = xhr.getAllResponseHeaders;
    Object.defineProperty(xhr, 'getResponseHeader', {
      configurable: true,
      value(name) { return rs() >= 2 ? overrideHeaderValue(o, name) : origGet.call(xhr, name); },
    });
    Object.defineProperty(xhr, 'getAllResponseHeaders', {
      configurable: true,
      value() {
        if (rs() < 2) return origAll.call(xhr);
        return Object.keys(o.headers).map((k) => `${k.toLowerCase()}: ${o.headers[k]}\r\n`).join('');
      },
    });
    xhr.__netlensOverride = o;
  }

  function listOverrides() {
    return [...overrides.values()].map((o) => ({ method: o.method, url: o.url, status: o.status }));
  }

  const OVERRIDE_STORE = '__netlens_overrides';

  function persistOverrides() {
    if (overrides.size) sessionStorage.setItem(OVERRIDE_STORE, JSON.stringify([...overrides.values()]));
    else sessionStorage.removeItem(OVERRIDE_STORE);
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem(OVERRIDE_STORE) || '[]');
    for (const raw of Array.isArray(saved) ? saved.slice(0, MAX_OVERRIDES) : []) {
      const o = sanitizeOverride(raw);
      overrides.set(overrideKey(o.method, o.url), o);
    }
  } catch {}

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const d = event.data;
    if (!d || d.__netlens_override !== true) return;
    const rid = d.rid;
    let result;
    try {
      if (d.op === 'set') {
        const o = sanitizeOverride(d.override);
        const key = overrideKey(o.method, o.url);
        if (!overrides.has(key) && overrides.size >= MAX_OVERRIDES) {
          throw new Error(`At most ${MAX_OVERRIDES} overrides can be active. Clear some first.`);
        }
        const prev = overrides.get(key);
        overrides.set(key, o);
        try {
          persistOverrides();
        } catch {
          if (prev) overrides.set(key, prev); else overrides.delete(key);
          throw new Error('Too large to keep across a reload. Trim the body and push again.');
        }
      } else if (d.op === 'clear') {
        if (d.method || d.url) overrides.delete(overrideKey(d.method, d.url));
        else overrides.clear();
        try { persistOverrides(); } catch {}
      }
      result = { ok: true, overrides: listOverrides() };
    } catch (err) {
      result = { ok: false, error: (err && err.message) || String(err), overrides: listOverrides() };
    }
    try { window.postMessage({ __netlens_override_result: true, rid, result }, '*'); } catch {}
  });

  // ---------------------------------------------------------------- fetch
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    let method = 'GET';
    let url = '';
    let reqHeaders = {};
    let reqBody = null;
    let reqBodyTruncated = false;
    // Replay is only faithful if these travel with the entry. A request whose
    // credentials/mode are guessed at replay time either loses its cookies or
    // gets blocked by CORS, and either way the replay is not the request.
    let credentials = null;
    let mode = null;
    let redirect = null;

    try {
      if (typeof Request !== 'undefined' && input instanceof Request) {
        method = input.method || 'GET';
        url = input.url;
        input.headers.forEach((v, k) => { reqHeaders[k] = v; });
        credentials = input.credentials || null;
        mode = input.mode || null;
        redirect = input.redirect || null;
      } else {
        url = String(input);
      }
      if (init) {
        if (init.method) method = init.method;
        if (init.headers) {
          try { new Headers(init.headers).forEach((v, k) => { reqHeaders[k] = v; }); } catch {}
        }
        if ('body' in init) {
          reqBody = serializeRequestBody(init.body);
          reqBodyTruncated = typeof init.body === 'string' && init.body.length > MAX_BODY;
        }
        if (init.credentials) credentials = init.credentials;
        if (init.mode) mode = init.mode;
        if (init.redirect) redirect = init.redirect;
      }
    } catch {}

    const id = ++seq;
    const start = now();
    const startedAt = Date.now();

    // Call through immediately  the page gets the untouched promise.
    const override = findOverride(method, url);
    const promise = override ? Promise.resolve(overrideResponse(override)) : origFetch.apply(this, arguments);

    // DevTools lists a request the moment it is sent. The panel swaps this
    // placeholder out by id once the response is in.
    enqueue({
      id,
      kind: 'fetch',
      method: String(method).toUpperCase(),
      url: absolutize(url),
      startedAt,
      requestHeaders: reqHeaders,
      requestBody: reqBody,
      requestBodyTruncated: reqBodyTruncated,
      credentials,
      mode,
      redirect,
      overridden: !!override,
      pending: true,
      status: null,
      duration: 0,
      responseHeaders: {},
      responseBody: PENDING_BODY,
    });

    promise.then(
      (res) => {
        // clone() MUST happen here, synchronously. Our handler is registered
        // before the page's, so we run first; a queued microtask would run
        // *after* the page's `r => r.json()` has already disturbed the body,
        // and clone() would throw. Only the body read is deferred.
        // Clone solely for bodies we intend to read: an unread clone tees the
        // stream and buffers the whole response with nothing draining it.
        const ct = res.headers.get('content-type') || '';
        let cloned = null;
        const isStream = STREAM_CT.test(ct) && !!res.body;
        if (isReadableBody(ct) || isStream) {
          try { cloned = res.clone(); } catch {}
        }

        // Everything below happens after the page already has its response.
        queueMicrotask(() => {
          try {
            const responseHeaders = {};
            res.headers.forEach((v, k) => { responseHeaders[k] = v; });
            const base = {
              id,
              kind: 'fetch',
              method: String(method).toUpperCase(),
              url: absolutize(url),
              status: res.status,
              statusText: res.statusText,
              startedAt,
              duration: now() - start,
              requestHeaders: reqHeaders,
              requestBody: reqBody,
              requestBodyTruncated: reqBodyTruncated,
              credentials,
              mode,
              redirect,
              overridden: !!override,
              responseHeaders,
              contentType: ct,
            };
            if (isStream && cloned && drainStream(cloned, { ...base, headersMs: base.duration }, start)) {
              return;
            }
            if (isReadableBody(ct)) {
              // No clone means the body was unreachable — still record the
              // request rather than dropping the entry entirely.
              if (!cloned) {
                enqueue({ ...base, responseBody: '[body unavailable]', responseSize: 0 });
              } else {
                cloned.text().then(
                  (text) => {
                    const t = truncate(text);
                    enqueue({ ...base, responseBody: t.body, truncated: t.truncated, responseSize: t.size });
                  },
                  () => enqueue({ ...base, responseBody: null, responseSize: 0 })
                );
              }
            } else {
              enqueue({ ...base, responseBody: ct ? `[${ct}]` : null, responseSize: 0 });
            }
          } catch {}
        });
      },
      (err) => {
        enqueue({
          id,
          kind: 'fetch',
          method: String(method).toUpperCase(),
          url: absolutize(url),
          status: 0,
          statusText: (err && err.message) || 'Network error',
          startedAt,
          duration: now() - start,
          requestHeaders: reqHeaders,
          requestBody: reqBody,
          requestBodyTruncated: reqBodyTruncated,
          credentials,
          mode,
          redirect,
          responseHeaders: {},
          responseBody: null,
          responseSize: 0,
          failed: true,
          // The page cancelled this itself (AbortController, a superseded
          // type-ahead call). That is not a failure worth alerting on.
          aborted: !!err && err.name === 'AbortError',
        });
      }
    );

    return promise;
  };

  // ------------------------------------------------------------------ XHR
  const XHRp = XMLHttpRequest.prototype;
  const origOpen = XHRp.open;
  const origSend = XHRp.send;
  const origSetRequestHeader = XHRp.setRequestHeader;

  XHRp.open = function (method, url) {
    try {
      // open() on an in-flight XHR cancels it without firing loadend, so its
      // placeholder would stay pending forever.
      const prev = this.__netlens;
      if (prev && prev.id && !prev.done) {
        enqueue({
          ...xhrRequestFields(prev),
          status: 0,
          statusText: 'Cancelled (XHR reopened)',
          duration: now() - prev.start,
          responseHeaders: {},
          responseBody: null,
          responseSize: 0,
          failed: true,
        });
      }
      this.__netlens = {
        method: String(method || 'GET').toUpperCase(),
        url: absolutize(url),
        requestHeaders: {},
      };
    } catch {}
    return origOpen.apply(this, arguments);
  };

  XHRp.setRequestHeader = function (name, value) {
    try { if (this.__netlens) this.__netlens.requestHeaders[name] = value; } catch {}
    return origSetRequestHeader.apply(this, arguments);
  };

  function xhrResponseHeaders(xhr) {
    const out = {};
    const raw = (xhr.getAllResponseHeaders && xhr.getAllResponseHeaders()) || '';
    raw.trim().split(/[\r\n]+/).forEach((line) => {
      const i = line.indexOf(': ');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 2);
    });
    return out;
  }

  function xhrRequestFields(m) {
    return {
      id: m.id,
      kind: 'xhr',
      method: m.method,
      url: m.url,
      startedAt: m.startedAt,
      requestHeaders: m.requestHeaders,
      requestBody: m.requestBody,
      requestBodyTruncated: m.requestBodyTruncated,
      credentials: m.credentials,
      overridden: !!m.overridden,
    };
  }

  XHRp.send = function (body) {
    const meta = this.__netlens;
    if (meta) {
      meta.id = ++seq;
      meta.start = now();
      meta.startedAt = Date.now();
      meta.requestBody = serializeRequestBody(body);
      meta.requestBodyTruncated = typeof body === 'string' && body.length > MAX_BODY;
      meta.credentials = this.withCredentials ? 'include' : 'same-origin';
      const override = findOverride(meta.method, meta.url);
      const rt = this.responseType;
      clearXhrOverride(this);
      meta.overridden = !!override && meta.method === 'GET' && (rt === '' || rt === 'text' || rt === 'json');
      if (meta.overridden) applyXhrOverride(this, override);

      // loadend fires only when the server closes the connection, so without
      // a placeholder from send() time the row lags DevTools by the whole
      // round trip. The panel swaps it out by id on loadend.
      enqueue({
        ...xhrRequestFields(meta),
        pending: true,
        status: null,
        duration: 0,
        responseHeaders: {},
        responseBody: PENDING_BODY,
      });

      // Bind loadend exactly once per XHR instance. A reused XHR (open+send
      // called again on the same object — some hand-rolled wrappers and
      // polling code do this) would otherwise stack a new listener on every
      // send(), each closing over that call's now-stale `meta`. All of them
      // fire on the NEXT loadend, so a later request's live response data
      // (this.status, this.responseText, ...) gets enqueued paired with an
      // earlier request's method/url/headers — not just a duplicate row, a
      // wrong one. Reading `this.__netlens` fresh at fire time instead of
      // closing over `meta` keeps a single listener always correctly paired.
      if (!this.__netlensBound) {
        this.__netlensBound = true;
        this.addEventListener('abort', () => {
          if (this.__netlens) this.__netlens.aborted = true;
        });
        this.addEventListener('loadend', () => {
          const m = this.__netlens;
          if (!m) return;
          try {
            const duration = now() - m.start;
            const ct = (this.getResponseHeader && this.getResponseHeader('content-type')) || '';

            let responseBody = null;
            let responseSize = 0;
            let truncated = false;

            if (this.responseType === '' || this.responseType === 'text') {
              const t = truncate(this.responseText);
              responseBody = t.body; responseSize = t.size; truncated = t.truncated;
            } else if (this.responseType === 'json') {
              try {
                const t = truncate(JSON.stringify(this.response));
                responseBody = t.body; responseSize = t.size; truncated = t.truncated;
              } catch {}
            } else {
              responseBody = `[${this.responseType} response]`;
            }

            const responseHeaders = xhrResponseHeaders(this);
            m.done = true;

            enqueue({
              ...xhrRequestFields(m),
              status: this.status,
              statusText: this.statusText,
              duration,
              responseHeaders,
              responseBody,
              responseSize,
              truncated,
              contentType: ct,
              failed: this.status === 0,
              aborted: !!m.aborted,
            });
          } catch {}
        });
      }
    }
    return origSend.apply(this, arguments);
  };


  // ------------------------------------------------------- websocket / sse
  // Frames are small and numerous where bodies are large and rare, so they get
  // their own, much tighter cap.
  const MAX_FRAME = 8 * 1024;
  let wsSeq = 0;

  // A game or trading feed can push hundreds of frames a second. Capturing all
  // of them would make NetLens the performance problem it exists to find.
  const frameAllowed = makeRateLimiter(60, 'socket frame(s)');

  // Reading a Blob back is asynchronous and would cost more than the capture is
  // worth at frame rates, so binary payloads are recorded by size alone.
  function serializeFrame(data) {
    try {
      if (typeof data === 'string') {
        const size = data.length;
        if (size > MAX_FRAME) return { data: data.slice(0, MAX_FRAME), size, truncated: true, binary: false };
        return { data, size, truncated: false, binary: false };
      }
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        return { data: `[Blob ${data.size} bytes]`, size: data.size, truncated: false, binary: true };
      }
      if (data instanceof ArrayBuffer) {
        return { data: `[Binary ${data.byteLength} bytes]`, size: data.byteLength, truncated: false, binary: true };
      }
      if (ArrayBuffer.isView(data)) {
        return { data: `[Binary ${data.byteLength} bytes]`, size: data.byteLength, truncated: false, binary: true };
      }
      if (data == null) return { data: '', size: 0, truncated: false, binary: false };
      return { data: String(data), size: 0, truncated: false, binary: false };
    } catch {
      return { data: '[unreadable frame]', size: 0, truncated: false, binary: false };
    }
  }

  function emitFrame(wsId, transport, url, dir, data, eventName) {
    if (!wsId || !frameAllowed()) return;
    const f = serializeFrame(data);
    enqueue({
      id: ++seq,
      kind: 'wsframe',
      wsId,
      transport,
      url,
      dir,
      eventName: eventName || null,
      data: f.data,
      size: f.size,
      truncated: f.truncated,
      binary: f.binary,
      startedAt: Date.now(),
    });
  }

  function emitSocket(wsId, transport, url, event, extra) {
    enqueue(Object.assign({
      id: ++seq,
      kind: 'ws',
      wsId,
      transport,
      url,
      event,
      startedAt: Date.now(),
    }, extra));
  }

  const OrigWebSocket = window.WebSocket;
  if (typeof OrigWebSocket === 'function') {
    // Subclassing rather than proxying keeps `instanceof WebSocket` true and
    // inherits the READY_STATE constants through the prototype chain, both of
    // which real code checks.
    class NetLensWebSocket extends OrigWebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        const wsId = `ws${++wsSeq}`;
        const absolute = absolutize(url);
        this.__netlensId = wsId;
        this.__netlensUrl = absolute;
        const started = now();

        emitSocket(wsId, 'ws', absolute, 'connecting');
        this.addEventListener('open', () => {
          emitSocket(wsId, 'ws', absolute, 'open', { duration: now() - started });
        });
        this.addEventListener('message', (e) => emitFrame(wsId, 'ws', absolute, 'recv', e.data));
        this.addEventListener('close', (e) => {
          emitSocket(wsId, 'ws', absolute, 'close', {
            code: e.code,
            reason: e.reason,
            wasClean: e.wasClean,
            duration: now() - started,
          });
        });
        this.addEventListener('error', () => emitSocket(wsId, 'ws', absolute, 'error'));
      }

      send(data) {
        try { emitFrame(this.__netlensId, 'ws', this.__netlensUrl, 'send', data); } catch {}
        return super.send(data);
      }
    }
    window.WebSocket = NetLensWebSocket;
  }

  const OrigEventSource = window.EventSource;
  if (typeof OrigEventSource === 'function') {
    class NetLensEventSource extends OrigEventSource {
      constructor(url, config) {
        super(url, config);
        const wsId = `sse${++wsSeq}`;
        const absolute = absolutize(url);
        // Set before any addEventListener call below, because the override
        // reads it.
        this.__netlensSeen = new Set();
        this.__netlensId = wsId;
        this.__netlensUrl = absolute;
        const started = now();

        emitSocket(wsId, 'sse', absolute, 'connecting');
        this.addEventListener('open', () => {
          emitSocket(wsId, 'sse', absolute, 'open', { duration: now() - started });
        });
        this.addEventListener('message', (e) => emitFrame(wsId, 'sse', absolute, 'recv', e.data));
        this.addEventListener('error', () => emitSocket(wsId, 'sse', absolute, 'error'));
      }

      // Servers routinely send named events, and those never reach a 'message'
      // listener. There is no way to enumerate them, so shadow each type the
      // page itself subscribes to — once, however many listeners it adds.
      addEventListener(type, listener, options) {
        if (type !== 'message' && type !== 'open' && type !== 'error'
            && this.__netlensSeen && !this.__netlensSeen.has(type)) {
          this.__netlensSeen.add(type);
          super.addEventListener(type, (e) => {
            emitFrame(this.__netlensId, 'sse', this.__netlensUrl, 'recv', e.data, type);
          });
        }
        return super.addEventListener(type, listener, options);
      }

      close() {
        try { emitSocket(this.__netlensId, 'sse', this.__netlensUrl, 'close'); } catch {}
        return super.close();
      }
    }
    window.EventSource = NetLensEventSource;
  }

  // --------------------------------------------------------------- replay
  // The browser owns these header names and either rejects or silently drops
  // an attempt to set them, so a captured Cookie/Host/Origin cannot be sent
  // back verbatim. Cookies still travel on the replay — that is what
  // `credentials` is for, and setting the header by hand would not work.
  const FORBIDDEN_HEADERS = /^(accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie|cookie2|date|dnt|expect|host|keep-alive|origin|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via|proxy-|sec-)/i;

  function replayHeaders(headers) {
    const out = {};
    for (const k of Object.keys(headers || {})) {
      if (!FORBIDDEN_HEADERS.test(k)) out[k] = headers[k];
    }
    return out;
  }

  async function runReplay(req) {
    const start = now();
    const method = String(req.method || 'GET').toUpperCase();
    const init = { method, headers: replayHeaders(req.headers), cache: 'no-store' };
    if (req.credentials) init.credentials = req.credentials;
    if (req.mode) init.mode = req.mode;
    if (req.redirect) init.redirect = req.redirect;
    // fetch throws outright if a GET or HEAD carries a body.
    if (req.body != null && req.body !== '' && method !== 'GET' && method !== 'HEAD') {
      init.body = req.body;
    }

    // origFetch, not window.fetch: replaying through the patched copy would
    // file the replay as a fresh captured row and bury the original.
    const res = await origFetch(req.url, init);
    const ct = res.headers.get('content-type') || '';
    const responseHeaders = {};
    res.headers.forEach((v, k) => { responseHeaders[k] = v; });

    let responseBody = null;
    let responseSize = 0;
    let truncated = false;
    if (isReadableBody(ct)) {
      const t = truncate(await res.text());
      responseBody = t.body;
      responseSize = t.size;
      truncated = t.truncated;
    } else if (ct) {
      responseBody = `[${ct}]`;
    }

    return {
      ok: true,
      method,
      url: absolutize(req.url),
      status: res.status,
      statusText: res.statusText,
      duration: now() - start,
      requestHeaders: init.headers,
      requestBody: init.body == null ? null : init.body,
      responseHeaders,
      responseBody,
      responseSize,
      truncated,
      contentType: ct,
    };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const d = event.data;
    if (!d || d.__netlens_replay !== true) return;
    // The page can post this shape itself, but a replay grants it nothing it
    // could not already do with its own fetch and its own cookies. The panel
    // only renders results whose rid it issued.
    const rid = d.rid;
    const reply = (result) => {
      try { window.postMessage({ __netlens_replay_result: true, rid, result }, '*'); } catch {}
    };
    try {
      runReplay(d.req || {}).then(reply, (err) => reply({ ok: false, error: (err && err.message) || String(err) }));
    } catch (err) {
      reply({ ok: false, error: (err && err.message) || String(err) });
    }
  });
})();
