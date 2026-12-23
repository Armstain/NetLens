const assert = require('assert');

const { matchesScope, buildUrlTest, formatLog, logText, sameLog } = require('./net-format');

function filterEntries(entries, { filterText = '', scope = 'all', logLevel, logLevels = [] }) {
  const levels = new Set(logLevel ? [logLevel] : logLevels);
  const test = buildUrlTest(filterText);
  return entries.filter((entry) => matchesScope(entry, scope, levels) && test(entry.message || entry.url));
}

// Mock dataset
const sampleEntries = [
  { id: 1, kind: 'fetch', method: 'GET', url: 'https://api.example.com/users', status: 200, contentType: 'application/json' },
  { id: 2, kind: 'fetch', method: 'POST', url: 'https://api.example.com/login', status: 401, contentType: 'application/json' },
  { id: 3, kind: 'fetch', method: 'GET', url: 'https://example.com/style.css', status: 200, contentType: 'text/css' },
  { id: 4, kind: 'log', level: 'error', message: 'Uncaught TypeError: Cannot read properties of undefined' },
  { id: 5, kind: 'log', level: 'warn', message: 'Deprecation warning: component will unmount soon' },
  { id: 6, kind: 'log', level: 'info', message: 'User signed in successfully' },
  { id: 7, kind: 'log', level: 'log', message: 'Component rendered in 14ms' },
  { id: 8, kind: 'log', level: 'debug', message: 'Cache hit for key: user_profile' },
];

// 1. Default scope = 'all': shows all entries (network + console)
const rAll = filterEntries(sampleEntries, { scope: 'all' });
assert.strictEqual(rAll.length, 8);

// 2. Scope = 'api': shows only API network calls (no console, no static files)
const rApi = filterEntries(sampleEntries, { scope: 'api' });
assert.strictEqual(rApi.length, 2);
assert.strictEqual(rApi.every(e => e.kind !== 'log' && (e.contentType || '').includes('json')), true);

// 3. Scope = 'console': shows ONLY console logs (all network hidden)
const rConsole = filterEntries(sampleEntries, { scope: 'console' });
assert.strictEqual(rConsole.length, 5);
assert.strictEqual(rConsole.every(e => e.kind === 'log'), true);

// 4. Scope = 'console' + logLevel = 'error' (Console Errors)
const rError = filterEntries(sampleEntries, { scope: 'console', logLevel: 'error' });
assert.strictEqual(rError.length, 1);
assert.strictEqual(rError[0].level, 'error');

// 5. Scope = 'console' + logLevel = 'warn'
const rWarn = filterEntries(sampleEntries, { scope: 'console', logLevel: 'warn' });
assert.strictEqual(rWarn.length, 1);
assert.strictEqual(rWarn[0].level, 'warn');

// 6. Scope = 'console' + logLevel = 'info'
const rInfo = filterEntries(sampleEntries, { scope: 'console', logLevel: 'info' });
assert.strictEqual(rInfo.length, 1);
assert.strictEqual(rInfo[0].level, 'info');

// 7. Scope = 'console' + logLevel = 'log'
const rLog = filterEntries(sampleEntries, { scope: 'console', logLevel: 'log' });
assert.strictEqual(rLog.length, 1);
assert.strictEqual(rLog[0].level, 'log');

// 8. Scope = 'console' + logLevel = 'debug'
const rDebug = filterEntries(sampleEntries, { scope: 'console', logLevel: 'debug' });
assert.strictEqual(rDebug.length, 1);
assert.strictEqual(rDebug[0].level, 'debug');

// 9. Search query within console scope
const rSearchConsole = filterEntries(sampleEntries, { scope: 'console', filterText: 'cache' });
assert.strictEqual(rSearchConsole.length, 1);
assert.strictEqual(rSearchConsole[0].id, 8);

// 10. Search query within API scope
const rSearchApi = filterEntries(sampleEntries, { scope: 'api', filterText: 'login' });
assert.strictEqual(rSearchApi.length, 1);
assert.strictEqual(rSearchApi[0].id, 2);

const mixed = { scope: 'console', logLevels: ['warn', 'error'] };
assert.deepStrictEqual(filterEntries(sampleEntries, mixed).map(e => e.id), [4, 5]);
assert.deepStrictEqual(filterEntries(sampleEntries, { ...mixed, filterText: '/deprecated|typeerror/i' }).map(e => e.id), [4]);
assert.strictEqual(filterEntries(sampleEntries, { ...mixed, scope: 'all' }).length, 8);
assert.strictEqual(matchesScope({ kind: 'ws' }, 'api', new Set()), true);

const log = {
  kind: 'log', level: 'error', startedAt: new Date(2026, 0, 2, 12, 34, 56, 7).getTime(),
  message: 'Short', args: ['Short preview', { nested: { id: 42 } }, false, null],
  source: 'demo.js:1:2', stack: 'Error: failed\n  at demo.js:1:2',
};
assert.strictEqual(formatLog(log), [
  '[12:34:56.007] ERROR', 'Short preview', '{', '  "nested": {', '    "id": 42', '  }', '}',
  'false', 'null', 'Source: demo.js:1:2', 'Stack:', log.stack,
].join('\n'));
assert.strictEqual(logText(log), 'Short preview {"nested":{"id":42}} false null');
assert.strictEqual(formatLog({ level: 'warn', message: 'Dropped logs', args: [] }), 'WARN\nDropped logs');
assert.match(formatLog({ ...log, logTruncated: 'depth limit' }), /\[Truncated: depth limit\]$/);
assert.equal(formatLog({ ...log, args: [log.stack] }).split('Error: failed').length, 2);
assert.ok(sameLog(log, { ...log, startedAt: 5, id: 3 }));
for (const changes of [
  { args: ['Short preview', { nested: { id: 43 } }] }, { source: 'other.js' },
  { stack: 'other' }, { level: 'warn' }, { logTruncated: 'depth limit' }, { kind: 'fetch' },
]) assert.ok(!sameLog(log, { ...log, ...changes }));

console.log('Console filtering, grouping and formatting tests passed!');
