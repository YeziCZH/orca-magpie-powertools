import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import activate, { deactivate } from './worker.mjs';

async function snapshot(t, rows, onStatus = () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-speed-'));
  t.after(async () => {
    deactivate();
    await rm(dir, { recursive: true, force: true });
  });
  const lines = rows.map((row, i) => JSON.stringify({
    t: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    session: 'test', provider: 'local', served: 'astra', status: 200, ...row,
  }));
  await writeFile(join(dir, 'usage.jsonl'), lines.join('\n'));
  let request;
  activate({
    settings: { get: () => ({ magpieDir: dir }) },
    host: {
      call(method, data) {
        if (method === 'statusBar.update') onStatus(data);
        return { agents: [] };
      },
    },
    panels: { handle(name, handler) { request = handler; }, post() {} },
    events: { on() {} },
    log() {},
  });
  return request({ force: true });
}

test('search, predictions and compaction stay out of chat metrics', async (t) => {
  const p = await snapshot(t, [
    { in: 4231, cache_read: 234665, out: 2286 },
    { kind: 'web_search', served: 'flash', in: 16861, cache_read: 384 },
    { kind: 'web_search', source: 'search' },
    { kind: 'web_search', served: 'flash', in: 13418, cache_read: 512 },
    { kind: 'composer_predictions', in: 2240, cache_read: 73141 },
    { kind: 'compact', in: 9200, cache_read: 0 },
  ]);
  assert.equal(p.summary.cacheHit, 234665 / 238896);
  assert.equal(p.latest.out, 2286);
  assert.equal(p.trend.length, 1);
  assert.equal(p.requestCount, 5);
  assert.equal(p.byKind.find((g) => g.kind === 'web_search').freshIn, 30279);
  assert.ok(p.recent.every((r) => !r.cacheDrop));
});

test('only a real drop in the same stream triggers a cache warning', async (t) => {
  const p = await snapshot(t, [
    { in: 1000, cache_read: 80000 },
    { in: 400, cache_read: 20000 },
    { served: 'other', in: 30000 },
    { kind: 'composer_predictions', in: 15000 },
    { status: 500 },
    { in: 19900, cache_read: 100 },
  ]);
  assert.deepEqual(p.recent.map((r) => r.cacheDrop), [true, false, false, false, false, false]);
});

test('a healthy chat clears both error and warning even with a low session hit rate', async (t) => {
  let status;
  const now = Date.now();
  const p = await snapshot(t, [
    { t: new Date(now - 3000), status: 500 },
    { t: new Date(now - 2000), ttft_ms: 16000, in: 5000 },
    { t: new Date(now - 1000), in: 100, cache_read: 900 },
  ], (value) => { status = value; });
  assert.equal(p.summary.errs, 1);
  assert.equal(p.summary.anomalies, 2);
  assert.equal(p.activeAlert, null);
  assert.equal(status.tone, 'neutral');
  assert.ok(status.text.endsWith('15.0%'));
});

test('slow TTFT starts at 15 seconds', async (t) => {
  const p = await snapshot(t, [{ ttft_ms: 10000 }, { ttft_ms: 14999 }, { ttft_ms: 15000 }]);
  assert.deepEqual(p.recent.map((r) => r.slowTtft), [true, false, false]);
});

test('interruptions stay visible without replacing chat metrics or raising alerts', async (t) => {
  let status;
  const p = await snapshot(t, [
    { in: 100, cache_read: 12000, ttft_ms: 1200 },
    { status: 499, upstream_status: 200, err: 'the agent canceled the request', ttft_ms: 18000, in: 10000 },
    { status: 499, t: new Date(Date.now() - 1000), err: 'the agent canceled the request' },
  ], (value) => { status = value; });
  assert.equal(p.summary.errs, 0);
  assert.equal(p.summary.anomalies, 0);
  assert.equal(p.summary.p50Ttft, 1200);
  assert.equal(p.latest.ttft, 1200);
  assert.equal(p.trend.length, 1);
  assert.equal(p.activeAlert, null);
  assert.equal(status.tone, 'neutral');
  assert.ok(p.recent.slice(0, 2).every((r) => r.canceled && !r.err));
});

test('upstream errors and lost connections still count as failures', async (t) => {
  const p = await snapshot(t, [
    { status: 499, upstream_status: 503 },
    { status: 499, err: 'connection lost mid-reply' },
    { status: 200, err: 'connection lost mid-reply' },
  ]);
  assert.equal(p.summary.errs, 3);
  assert.ok(p.recent.every((r) => r.isErr && !r.canceled));
});

for (const [tone, row] of [['danger', { status: 500 }], ['warning', { ttft_ms: 15000 }]]) {
  for (const age of [1000, 15000]) {
    test(tone + ' at ' + age + ' ms after completion of a long request', async (t) => {
      let status;
      const ms = 60000;
      const p = await snapshot(t, [
        { t: new Date(Date.now() - age - ms), ms, ...row },
      ], (value) => { status = value; });
      assert.equal(status.tone, age < 15000 ? tone : 'neutral');
      assert.equal(Boolean(p.activeAlert), age < 15000);
      assert.equal(p.recent[0].anomalies.length, 1);
    });
  }
}
