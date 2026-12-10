// node --test test/: the bridge against a fake editor (info file + HTTP server)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'mkmcp-'));
process.env.MEALKIT_PROJECT = dir;
const { handle, tools, findEditor } = await import('../server.mjs');

const seen = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push(`${req.method} ${req.url} ${body}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url.endsWith('/api/hello') ? '{"protocol":1}' : '{"ok":true}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
mkdirSync(join(dir, 'build', 'live'), { recursive: true });
writeFileSync(join(dir, 'build', 'live', 'editor-1.json'), JSON.stringify({ port: server.address().port, token: 'tok' }));

test('lists tools', async () => {
  const r = await handle({ id: 1, method: 'tools/list' });
  assert.equal(r.tools.length, tools.length);
  assert.ok(r.tools.some((t) => t.name === 'mealkit_world_state'));
});
test('finds editor', async () => assert.ok(await findEditor(dir)));
test('GET passes query', async () => {
  const r = await handle({ id: 2, method: 'tools/call', params: { name: 'mealkit_world_state', arguments: { path: 'a.b' } } });
  assert.equal(r.isError, undefined);
  assert.ok(seen.some((s) => s.startsWith('GET /tok/agent/world?path=a.b')));
});
test('POST sends form body', async () => {
  await handle({ id: 3, method: 'tools/call', params: { name: 'mealkit_capture', arguments: { name: 'x1' } } });
  assert.ok(seen.some((s) => s === 'POST /tok/agent/capture name=x1'));
});
test('tuning_set posts a form', async () => {
  await handle({ id: 4, method: 'tools/call', params: { name: 'mealkit_tuning_set', arguments: { path: 'move.speed', value: '9' } } });
  assert.ok(seen.some((s) => s === 'POST /tok/agent/tuning/set path=move.speed&value=9'));
});
test('command posts the line', async () => {
  await handle({ id: 5, method: 'tools/call', params: { name: 'mealkit_command', arguments: { line: 'state flow.phase' } } });
  assert.ok(seen.some((s) => s === 'POST /tok/agent/command line=state+flow.phase'));
});
test('no editor is a tool error', async () => {
  server.close();
  mkdirSync(join(dir, 'empty'));
  const saved = process.env.MEALKIT_PROJECT;
  const r = await findEditor(join(dir, 'empty'));
  assert.equal(r, null);
  process.env.MEALKIT_PROJECT = saved;
});
