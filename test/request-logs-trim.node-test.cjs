'use strict';
// node:test unit tests for the request-log trim/backup flags (perf candidate 2026-12-06).
// logs.cjs (maskSensitive) is stubbed so the module loads without the TS-only shared imports.
// Layout expected: <root>/server/node/{request-logs.cjs,file-store.cjs,import-progress.cjs}, <root>/test/this file.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const Module = require('module');
const LOGS = path.resolve(__dirname, '../server/node/logs.cjs');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) { if (request === './logs.cjs') return LOGS; return origResolve.call(this, request, parent, ...rest); };
require.cache[LOGS] = { id: LOGS, filename: LOGS, loaded: true, exports: { maskSensitive: v => v } };
const { createRequestLogs } = require('../server/node/request-logs.cjs');

const KB = 1024;
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rlog-')); }
function entry(i, bodyBytes = 20 * KB) { return { url: 'https://example.invalid/v1', category: 'llm', source: 'main', requestBody: 'x'.repeat(bodyBytes), responseBody: 'r' + i, success: true }; }
function rewrites(dir) { // first row id of requests.jsonl changes only when the file was rewritten (trimmed)
  const f = path.join(dir, 'request-logs', 'requests.jsonl'); const first = fs.readFileSync(f, 'utf8').split('\n')[0]; return JSON.parse(first).id; }
function fill(logs, n) { for (let i = 0; i < n; i++) logs.addRequestLogBatch([entry(i)]); }

test('default flags: trims exactly to the cap and keeps the .bak (previous behavior)', () => {
  const dir = tmp(); const logs = createRequestLogs({ saveDir: dir, maxTotalBytes: 1024 * KB, minRows: 5, rotateEveryNRows: 5 });
  fill(logs, 120);
  const s = logs.storageStats(); assert.ok(s.requestBytes <= 1024 * KB); assert.ok(s.requestBytes > 1024 * KB - 2 * 21 * KB, 'kept close to the cap');
  assert.ok(fs.existsSync(path.join(dir, 'request-logs', 'requests.jsonl.bak')));
});

test('invalid ratios fall back to the previous behavior', () => {
  for (const r of ['abc', '0.2', '1', '1.5', '', undefined]) {
    const dir = tmp(); const logs = createRequestLogs({ saveDir: dir, maxTotalBytes: 512 * KB, minRows: 5, rotateEveryNRows: 5, trimRatio: r });
    fill(logs, 60); const s = logs.storageStats(); assert.ok(s.requestBytes > 512 * KB - 2 * 21 * KB, 'ratio ' + r);
  }
});

test('trimRatio 0.75 trims to the low-water mark and rewrites far less often', () => {
  const count = ratio => { const dir = tmp(); const logs = createRequestLogs({ saveDir: dir, maxTotalBytes: 1024 * KB, minRows: 5, rotateEveryNRows: 5, trimRatio: ratio });
    let last = null, n = 0; for (let i = 0; i < 300; i++) { logs.addRequestLogBatch([entry(i)]); const f = rewrites(dir); if (last !== null && f !== last) n++; last = f; }
    return { n, bytes: logs.storageStats().requestBytes }; };
  const base = count(undefined), trimmed = count(0.75);
  assert.ok(trimmed.n * 2 <= base.n, `rewrites base=${base.n} trimmed=${trimmed.n}`);
  assert.ok(trimmed.bytes <= 1024 * KB);
});

test('after a trim, bodies of kept rows are still readable at their new offsets', () => {
  const dir = tmp(); const logs = createRequestLogs({ saveDir: dir, maxTotalBytes: 512 * KB, minRows: 5, rotateEveryNRows: 5, trimRatio: 0.6 });
  fill(logs, 80); const rows = logs.queryRequestLogs({ limit: 500 });
  const list = Array.isArray(rows) ? rows : rows.rows || rows.items || [];
  assert.ok(list.length > 0);
  for (const r of list) { const full = logs.getRequestLog(r.id); assert.strictEqual(full.responseBody, 'r' + (r.id - 1)); }
});

test('minRows is respected even with a low ratio', () => {
  const dir = tmp(); const logs = createRequestLogs({ saveDir: dir, maxTotalBytes: 64 * KB, minRows: 10, rotateEveryNRows: 1, trimRatio: 0.5 });
  fill(logs, 30); assert.ok(logs.storageStats().requestCount >= 10);
});

test('rotateBackup false: a trim rewrite leaves no .bak copy of the log', () => {
  const dir = tmp(); const logs = createRequestLogs({ saveDir: dir, maxTotalBytes: 256 * KB, minRows: 5, rotateEveryNRows: 5, rotateBackup: false });
  fill(logs, 60); assert.ok(!fs.existsSync(path.join(dir, 'request-logs', 'requests.jsonl.bak')));
  assert.ok(logs.storageStats().requestBytes <= 256 * KB);
});

test('env flags are read at creation', () => {
  process.env.RISUBARD_REQUEST_LOG_ROTATE_BACKUP = '0'; process.env.RISUBARD_REQUEST_LOG_TRIM_RATIO = '0.8';
  try { const dir = tmp(); const logs = createRequestLogs({ saveDir: dir, maxTotalBytes: 256 * KB, minRows: 5, rotateEveryNRows: 5 });
    fill(logs, 60); assert.ok(!fs.existsSync(path.join(dir, 'request-logs', 'requests.jsonl.bak'))); assert.ok(logs.storageStats().requestBytes <= 0.8 * 256 * KB + 1); }
  finally { delete process.env.RISUBARD_REQUEST_LOG_ROTATE_BACKUP; delete process.env.RISUBARD_REQUEST_LOG_TRIM_RATIO; }
});
