const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadPage() {
  let receive, configure, stack;
  const events = {};
  const element = () => ({
    children: [],
    isConnected: true,
    classList: { add() {}, contains: () => false },
    attachShadow: element,
    setAttribute(name) { if (name === 'aria-live') stack = this; },
    addEventListener() {},
    append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); },
    prepend(item) { this.children.unshift(item); },
    remove() { stack.children = stack.children.filter(child => child !== this); },
    replaceChildren() { this.children = []; },
  });
  const page = vm.createContext({
    window: { addEventListener(type, fn) { events[type] = fn; } },
    location: { origin: 'https://example.test' },
    document: {
      documentElement: element(),
      createElement: element,
      createTextNode: text => ({ textContent: text }),
    },
    chrome: {
      storage: { local: { get() {} }, onChanged: { addListener(fn) { configure = fn; } } },
      runtime: { onMessage: { addListener(fn) { receive = fn; } }, sendMessage() {} },
    },
    URL, requestAnimationFrame: fn => fn(), setTimeout() {}, clearTimeout() {},
  });
  for (const file of ['net-format.js', 'content.js']) {
    vm.runInContext(fs.readFileSync(`${__dirname}/${file}`, 'utf8'), page, { filename: file });
  }
  return {
    settings(enabled) {
      configure({ netlensToastSettings: { newValue: { enabled, maxStack: 1, position: 'top-left' } } }, 'local');
    },
    preview() {
      let result;
      receive({ type: 'netlens:toast:test' }, {}, response => { result = response; });
      assert.equal(result.ok, true);
      assert.equal(result.position, 'top-left');
    },
    capture(id) {
      const entry = { id, kind: 'fetch', method: 'GET', url: `https://example.test/${id}`, status: 500 };
      events.message({ source: page.window, data: { __netlens: true, batch: [entry] } });
    },
    rows: () => stack.children,
  };
}

test('test toasts work with notifications off and replace the previous preview', () => {
  const page = loadPage();
  page.settings(false);
  page.preview();
  const first = page.rows()[0];
  page.preview();
  assert.equal(page.rows().length, 1);
  assert.notEqual(page.rows()[0], first);
  assert.match(page.rows()[0].className, /^toast /);
});

test('a preview and live traffic never compete for the last toast slot', () => {
  const page = loadPage();
  page.settings(true);
  page.capture(1);
  const live = page.rows()[0];
  page.preview();
  assert.equal(page.rows().length, 2);
  assert.match(page.rows()[0].className, /^toast /);
  assert.equal(page.rows()[1], live);
  page.capture(2);
  assert.equal(page.rows()[0].textContent, '+1 more');
});
