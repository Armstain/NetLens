const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

function load(session = {}) {
  const posted = [];
  const timers = [];
  const listeners = [];
  const fetchCalls = [];
  const quiet = () => {};

  class XHR {
    constructor() { this._rs = 0; this._status = 0; this._text = ''; this.responseType = ''; this._ls = {}; }
    open() { this._rs = 1; }
    send() {}
    setRequestHeader() {}
    addEventListener(t, fn) { (this._ls[t] = this._ls[t] || []).push(fn); }
    getResponseHeader(n) { return n.toLowerCase() === 'content-type' ? 'text/html' : null; }
    getAllResponseHeaders() { return 'content-type: text/html\r\n'; }
    finish(status, text) {
      this._rs = 4; this._status = status; this._text = text;
      (this._ls.loadend || []).forEach((fn) => fn.call(this));
    }
  }
  for (const [name, key] of [['readyState', '_rs'], ['status', '_status'], ['responseText', '_text']]) {
    Object.defineProperty(XHR.prototype, name, { configurable: true, get() { return this[key]; } });
  }
  Object.defineProperty(XHR.prototype, 'statusText', { configurable: true, get() { return 'REAL'; } });
  Object.defineProperty(XHR.prototype, 'response', { configurable: true, get() { return this._text; } });
  Object.defineProperty(XHR.prototype, 'responseURL', { configurable: true, get() { return 'real'; } });

  const sandbox = {
    console: { error: quiet, warn: quiet, info: quiet, log: quiet, debug: quiet },
    localStorage: { getItem: () => null, setItem: quiet, removeItem: quiet },
    sessionStorage: {
      getItem: (k) => (k in session ? session[k] : null),
      setItem: (k, v) => {
        if (String(v).length > 50000) throw new Error('QuotaExceededError');
        session[k] = String(v);
      },
      removeItem: (k) => { delete session[k]; },
    },
    performance: { now: () => 0 },
    location: { href: 'https://x.test/app' },
    XMLHttpRequest: XHR,
    URL, Response, Headers, Request, queueMicrotask,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: quiet,
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    postMessage: (msg) => { posted.push(structuredClone(msg)); },
    fetch: (input) => { fetchCalls.push(String(input)); return Promise.resolve(new Response('real', { status: 200 })); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(`${__dirname}/injected.js`, 'utf8'), sandbox);
  const self = vm.runInContext('window', sandbox);
  let rid = 0;
  const send = (data) => {
    const id = `t${++rid}`;
    listeners.forEach((fn) => fn({ source: self, data: { __netlens_override: true, rid: id, ...data } }));
    return posted.find((m) => m.__netlens_override_result && m.rid === id).result;
  };
  const flush = () => { while (timers.length) timers.shift()(); };
  const entries = () => { flush(); return posted.filter((m) => m.batch).flatMap((m) => m.batch); };
  return { window: sandbox, XHR, send, fetchCalls, entries, session };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  // 1. A matching fetch never reaches the network and gets the edited body and status
  {
    const page = load();
    const res = page.send({ op: 'set', override: { method: 'get', url: '/api/a', status: 500, headers: { 'content-type': 'application/json' }, body: '{"x":1}' } });
    assert.ok(res.ok);
    assert.deepStrictEqual(res.overrides, [{ method: 'GET', url: 'https://x.test/api/a', status: 500 }]);
    const r = await page.window.fetch('https://x.test/api/a');
    assert.strictEqual(r.status, 500);
    assert.strictEqual(r.url, 'https://x.test/api/a');
    assert.deepStrictEqual(await r.json(), { x: 1 });
    assert.deepStrictEqual(page.fetchCalls, []);
    await tick();
    const done = page.entries().filter((e) => !e.pending);
    assert.strictEqual(done.length, 1);
    assert.strictEqual(done[0].overridden, true);
    assert.strictEqual(done[0].responseBody, '{"x":1}');
  }

  // 2. Another method or URL still goes to the network, and so does everything after clear
  {
    const page = load();
    page.send({ op: 'set', override: { url: '/api/a', body: 'fake' } });
    await page.window.fetch('/api/a', { method: 'POST' });
    await page.window.fetch('/api/b');
    assert.deepStrictEqual(page.fetchCalls, ['/api/a', '/api/b']);
    assert.deepStrictEqual(page.send({ op: 'clear' }).overrides, []);
    await page.window.fetch('/api/a');
    assert.strictEqual(page.fetchCalls.length, 3);
  }

  {
    const page = load();
    page.send({ op: 'set', override: { method: 'POST', url: '/api/p', body: 'fake' } });
    const res = await page.window.fetch('/api/p', { method: 'POST' });
    assert.deepStrictEqual(page.fetchCalls, []);
    assert.strictEqual(await res.text(), 'fake');
    const xhr = new page.window.XMLHttpRequest();
    xhr.open('POST', '/api/p');
    xhr.send();
    xhr.finish(200, 'real');
    assert.strictEqual(xhr.responseText, 'real');
  }

  // 3. Null-body statuses and an out-of-range status do not make Response throw
  {
    const page = load();
    page.send({ op: 'set', override: { url: '/n', status: 204, body: 'ignored' } });
    assert.strictEqual((await page.window.fetch('/n')).status, 204);
    page.send({ op: 'set', override: { url: '/z', status: 42, body: 'ok' } });
    assert.strictEqual((await page.window.fetch('/z')).status, 200);
  }

  // 4. XHR: the real request still runs, but the page reads the override once it lands
  {
    const page = load();
    page.send({ op: 'set', override: { url: '/x', status: 201, headers: { 'X-A': '1' }, body: '{"ok":true}' } });
    const xhr = new page.window.XMLHttpRequest();
    xhr.open('GET', '/x');
    xhr.send();
    assert.strictEqual(xhr.status, 0);
    xhr.finish(500, 'real body');
    assert.strictEqual(xhr.status, 201);
    assert.strictEqual(xhr.responseText, '{"ok":true}');
    assert.strictEqual(xhr.responseURL, 'https://x.test/x');
    assert.strictEqual(xhr.getResponseHeader('x-a'), '1');
    assert.strictEqual(xhr.getAllResponseHeaders(), 'x-a: 1\r\n');
    const done = page.entries().filter((e) => !e.pending);
    assert.strictEqual(done[0].overridden, true);
    assert.strictEqual(done[0].status, 201);
    assert.strictEqual(done[0].responseBody, '{"ok":true}');

    // Reusing the same XHR for an unmatched URL must read the real response again
    xhr.open('GET', '/other');
    xhr.send();
    xhr.finish(200, 'real');
    assert.strictEqual(xhr.status, 200);
    assert.strictEqual(xhr.responseText, 'real');
    assert.strictEqual(xhr.getResponseHeader('content-type'), 'text/html');
  }

  // 5. responseType json gets a parsed object; binary types are left alone
  {
    const page = load();
    page.send({ op: 'set', override: { url: '/j', body: '{"a":2}' } });
    const xhr = new page.window.XMLHttpRequest();
    xhr.responseType = 'json';
    xhr.open('GET', '/j');
    xhr.send();
    xhr.finish(200, 'x');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(xhr.response)), { a: 2 });

    const bin = new page.window.XMLHttpRequest();
    bin.responseType = 'arraybuffer';
    bin.open('GET', '/j');
    bin.send();
    bin.finish(200, 'x');
    assert.strictEqual(bin.status, 200);
    assert.strictEqual(bin.response, 'x');
  }

  // 6. The store is capped so a hostile or looping caller cannot grow it forever
  {
    const page = load();
    for (let i = 0; i < 50; i++) assert.ok(page.send({ op: 'set', override: { url: `/c${i}` } }).ok);
    const over = page.send({ op: 'set', override: { url: '/c50' } });
    assert.strictEqual(over.ok, false);
    assert.ok(page.send({ op: 'set', override: { url: '/c0', body: 'replace' } }).ok);
  }

  // 7. Overrides survive a reload through sessionStorage, and clearing empties it
  {
    const session = {};
    const first = load(session);
    first.send({ op: 'set', override: { url: '/p', status: 418, body: 'kept' } });
    const reloaded = load(session);
    const r = await reloaded.window.fetch('/p');
    assert.strictEqual(r.status, 418);
    assert.strictEqual(await r.text(), 'kept');
    assert.deepStrictEqual(reloaded.fetchCalls, []);
    reloaded.send({ op: 'clear' });
    assert.deepStrictEqual(session, {});
    await load(session).window.fetch('/p');
  }

  // 8. A body too big to persist is refused rather than silently lost on reload
  {
    const page = load();
    page.send({ op: 'set', override: { url: '/small', body: 'ok' } });
    const big = page.send({ op: 'set', override: { url: '/big', body: 'x'.repeat(60000) } });
    assert.strictEqual(big.ok, false);
    assert.deepStrictEqual(big.overrides.map((o) => o.url), ['https://x.test/small']);
  }

  // 9. Garbage in storage does not break the page script
  {
    const page = load({ __netlens_overrides: '{not json' });
    await page.window.fetch('/a');
    assert.strictEqual(page.fetchCalls.length, 1);
  }

  console.log('test_overrides: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
