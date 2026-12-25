// node --test test/: the bridge against a fake editor (info file + HTTP server)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'mkmcp-'));
process.env.MEALKIT_PROJECT = dir;
const { handle, tools, findEditor, runner } = await import('../server.mjs');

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
test('ui tools ask the ui service', async () => {
  await handle({ id: 6, method: 'tools/call', params: { name: 'mealkit_ui_values', arguments: { screen: 'ui/hud.ui' } } });
  assert.ok(seen.some((s) => s.startsWith('GET /tok/ui/values?screen=ui%2Fhud.ui')));
});
test('no editor is a tool error', async () => {
  server.close();
  mkdirSync(join(dir, 'empty'));
  const saved = process.env.MEALKIT_PROJECT;
  const r = await findEditor(join(dir, 'empty'));
  assert.equal(r, null);
  process.env.MEALKIT_PROJECT = saved;
});

const callTool = (name, args) => handle({ id: 9, method: 'tools/call', params: { name, arguments: args } });

test('check tools run the suite command lines', async () => {
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'ok' });
  await callTool('mealkit_qa_tests', { mp_test: true });
  assert.deepEqual(runs.at(-1), ['MkQA', '--run-tests', '--project', dir, '--mp-test']);
  await callTool('mealkit_check_scenes', { file: 'scenes/a.scene' });
  assert.deepEqual(runs.at(-1), ['MkRender', '--check-scene', join(dir, 'assets', 'scenes', 'a.scene')]);
});
test('failed check is a tool error', async () => {
  runner.run = async () => ({ code: 1, output: 'FAIL x' });
  const r = await callTool('mealkit_qa_tests', {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /FAIL x/);
});
test('check file cannot leave assets', async () => {
  const r = await callTool('mealkit_check_scenes', { file: '../../x.scene' });
  assert.equal(r.isError, true);
});
test('effects are checked with MkFx and listed by name', async () => {
  mkdirSync(join(dir, 'assets', 'effects'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'effects', 'dust.fx'), '# c\n@format effect 1\ncount 12\ncolor 1 0 0\n');
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'FX ok' });
  await callTool('mealkit_check_effects', {});
  assert.deepEqual(runs.at(-1), ['MkFx', '--check', join(dir, 'assets', 'effects', 'dust.fx')]);
  const r = await callTool('mealkit_effects', {});
  assert.deepEqual(JSON.parse(r.content[0].text), { dust: { count: '12', color: '1 0 0' } });
});
test('render writes a shot line and runs MkRender', async () => {
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'GOLDEN a' });
  await callTool('mealkit_render', { scene: 'scenes/a.scene', x: 1, y: 2, z: 3, name: 'a b' });
  const out = join(dir, 'build', 'agent', 'render');
  assert.deepEqual(runs.at(-1), ['MkRender', '--project', dir, '--render-golden', join(out, 'shot.txt'), out]);
  assert.equal(readFileSync(join(out, 'shot.txt'), 'utf8'), 'a_b scenes/a.scene 1 2 3 0 0\n');
});
test('manager list and unknown effect', async () => {
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'engine: x' });
  await callTool('mealkit_manager_list', {});
  assert.deepEqual(runs.at(-1), ['MealKit-Manager', '--list']);
  const r = await callTool('mealkit_effect_preview', { effect: 'nope' });
  assert.equal(r.isError, true);
});

test('mealkit_project switches only to a project folder', async () => {
  const other = mkdtempSync(join(tmpdir(), 'mkmcp-other-'));
  let r = await handle({ id: 40, method: 'tools/call', params: { name: 'mealkit_project', arguments: { path: other } } });
  assert.equal(r.isError, true);
  writeFileSync(join(other, 'mealkit.project'), 'name other\n');
  r = await handle({ id: 41, method: 'tools/call', params: { name: 'mealkit_project', arguments: { path: other } } });
  assert.equal(r.content[0].text, other);
  r = await handle({ id: 42, method: 'tools/call', params: { name: 'mealkit_project', arguments: { path: dir } } });
  assert.equal(r.isError, true); // the fake project has no mealkit.project: stays on "other"
  writeFileSync(join(dir, 'mealkit.project'), 'name fake\n');
  r = await handle({ id: 43, method: 'tools/call', params: { name: 'mealkit_project', arguments: { path: dir } } });
  assert.equal(r.content[0].text, dir);
});

test('mealkit_build goes through the wrapper', async () => {
  const saved = runner.command;
  let seenArgs;
  runner.command = async (file, args) => { seenArgs = args; return { code: 1, output: '[mk-build] build failed (exit 1)' }; };
  try {
    const r = await handle({ id: 44, method: 'tools/call', params: { name: 'mealkit_build', arguments: { repo: 'MealKit', config: 'Editor' } } });
    if (seenArgs) { // only when the workspace wrapper exists next to this checkout
      assert.equal(r.isError, true);
      assert.ok(seenArgs.some((a) => a.endsWith('mk-build.ps1')));
      assert.deepEqual(seenArgs.slice(-4), ['-Repo', 'MealKit', '-Config', 'Editor']);
    }
  } finally { runner.command = saved; }
});

// Starts a copy of the server as a program and pings it
function ping(script) {
  const r = spawnSync(process.execPath, [script], { input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n', encoding: 'utf8', timeout: 20000 });
  return r.stdout.trim();
}
test('starts from a folder with spaces, other letters and through a link', (t) => {
  const pong = '{"jsonrpc":"2.0","id":1,"result":{}}';
  const folder = join(dir, 'my tools 도구 #1');
  mkdirSync(folder);
  const copy = join(folder, 'server.mjs');
  copyFileSync(fileURLToPath(new URL('../server.mjs', import.meta.url)), copy);
  assert.equal(ping(copy), pong);
  const link = join(dir, 'link.mjs');
  try { symlinkSync(copy, link); } catch { t.diagnostic('no right to make links here'); return; } // Windows without developer mode
  assert.equal(ping(link), pong);
});
