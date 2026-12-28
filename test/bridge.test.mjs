// node --test: the bridge against a fake editor (info file + HTTP server)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'mkmcp-'));
process.env.MEALKIT_PROJECT = dir;
const { handle, tools, findEditor, findTool, runner, preview } = await import('../server.mjs');

const seen = [];
let stateAnswer = null; // JSON for GET audio/state
let previewAnswer = null; // [status, body] instead of the usual answer
let mixAnswer = null; // the same for audio/snapshot, audio/output and audio/music
let recordAnswer = null; // (url) => [status, body] for audio/record, audio/record/data and audio/profile
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push(`${req.method} ${req.url} ${body}`);
    res.setHeader('Content-Type', 'application/json');
    if (body === 'event=nope') { // what the audio service answers for an event it doesn't know
      res.statusCode = 404;
      return res.end('{"ok":false,"error":"no event \'nope\' (saved?)"}');
    }
    if (/\/audio\/state(\?|$)/.test(req.url) && stateAnswer) return res.end(stateAnswer);
    if (req.url.endsWith('/audio/preview') && previewAnswer) {
      res.statusCode = previewAnswer[0];
      return res.end(previewAnswer[1]);
    }
    if (/\/audio\/(snapshot|output|music)$/.test(req.url) && mixAnswer) {
      res.statusCode = mixAnswer[0];
      return res.end(mixAnswer[1]);
    }
    if (/\/audio\/(record|profile)/.test(req.url) && recordAnswer) {
      const [status, text] = recordAnswer(req.url);
      res.statusCode = status;
      return res.end(text);
    }
    res.end(req.url.endsWith('/api/hello') ? '{"protocol":1}' : '{"ok":true}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
mkdirSync(join(dir, 'build', 'live'), { recursive: true });
writeFileSync(join(dir, 'build', 'live', 'editor-1.json'), JSON.stringify({ port: server.address().port, token: 'tok' }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const callTool = (name, args) => handle({ id: 9, method: 'tools/call', params: { name, arguments: args } });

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
test('audio state asks the audio service, not agent/', async () => {
  const r = await callTool('mealkit_audio_state', {});
  assert.equal(r.isError, undefined);
  assert.equal(seen.at(-1), 'GET /tok/audio/state ');
  await callTool('mealkit_audio_state', { since: 0 });
  assert.equal(seen.at(-1), 'GET /tok/audio/state?since=0 ');
  await callTool('mealkit_audio_state', { since: 57, notices: 0 });
  assert.equal(seen.at(-1), 'GET /tok/audio/state?since=57&notices=0 ');
});
test('audio state passes rooms and portals through', async () => {
  const portal = { name: 'door', open: 1, a: 'hall', b: 'cellar', x: 0, y: 1, z: 4, hw: 0.5, hh: 1, yaw: 0 };
  stateAnswer = JSON.stringify({
    voices: [{ event: 'hum', listener: 0, blocked: 0.4, room: 'cellar', path: 'portal' }],
    spatial: { rays: 5, rooms: ['hall', 'cellar'], portals: [portal], roomBoxes: [{ room: 'hall', x: -5, y: 1, z: 0, hx: 5, hy: 2, hz: 5, yaw: 0 }], listeners: [{ listener: 0, x: -2, y: 1.6, z: 0, yaw: 1.57 }], spatializer: '', channels: 2 },
  });
  let r = await callTool('mealkit_audio_state', {});
  assert.equal(r.isError, undefined);
  for (const part of ['"path"', '"portal"', '"blocked"', '"rooms"', '"cellar"', '"channels"', '"roomBoxes"', '"listeners"', '"hw"']) assert.ok(r.content[0].text.includes(part), part);
  stateAnswer = '{"voices":[{"event":"hum","occlusion":1}],"spatial":{"rays":4}}'; // an engine before mkaudio 0.15.0
  r = await callTool('mealkit_audio_state', {});
  assert.equal(r.isError, undefined);
  assert.ok(r.content[0].text.includes('"hum"') && !r.content[0].text.includes('rooms'));
  stateAnswer = null;
});
test('audio state passes the language, the speaker and the mouth through', async () => {
  stateAnswer = JSON.stringify({ lines: [{ event: 'hi.guard', playing: true, dialogue: 'greet', speaker: 'guard', mouth: 0.6 }], language: 'ko', voiceLanguages: ['en', 'ko'], subtitles: [{ key: 'hi', speaker: 'guard', left: 1.5 }] });
  const r = await callTool('mealkit_audio_state', {});
  assert.equal(r.isError, undefined);
  for (const part of ['"greet"', '"speaker"', '"mouth"', '"voiceLanguages"', '"subtitles"']) assert.ok(r.content[0].text.includes(part), part);
  stateAnswer = null;
  await callTool('mealkit_audio_play', { event: 'greet', line: true, params: { speaker: 'guard' } });
  assert.equal(seen.at(-1), 'POST /tok/audio/say event=greet&p.speaker=guard');
});
test('audio state passes a sound without a file through', async () => {
  stateAnswer = '{"voices":[{"event":"wind","virtual":false,"loop":true,"clip":"synth:air","params":{"tension":0.5}}]}';
  const r = await callTool('mealkit_audio_state', {});
  assert.equal(r.isError, undefined);
  for (const part of ['"synth:air"', '"tension"']) assert.ok(r.content[0].text.includes(part), part);
  stateAnswer = null;
});
test('audio state measures CPU time on request', async () => {
  stateAnswer = '{"cpu":{"load":0.1,"buses":[]},"banks":[{"name":"match","loaded":false,"events":2,"bytes":0,"progress":0.5}]}';
  const from = seen.length;
  const r = await callTool('mealkit_audio_state', { cpu: true, since: 3 });
  assert.deepEqual(seen.slice(from).filter((s) => s.includes('/audio/')), ['POST /tok/audio/profile on=1', 'GET /tok/audio/state?since=3 ']);
  for (const part of ['"load":0.1', '"progress":0.5']) assert.ok(r.content[0].text.includes(part));
  recordAnswer = () => [404, '{"error":"not found"}'];
  assert.match((await callTool('mealkit_audio_state', { cpu: true })).content[0].text, /older engine/);
  recordAnswer = null;
  stateAnswer = null;
});
test('audio record starts, stops and saves a file', async () => {
  const last = async (args) => {
    assert.equal((await callTool('mealkit_audio_record', args)).isError, undefined);
    return seen.at(-1);
  };
  assert.equal(await last({ action: 'start' }), 'POST /tok/audio/record on=1');
  assert.equal(await last({ action: 'start', maxSeconds: 60, sound: true }), 'POST /tok/audio/record on=1&maxSeconds=60&audio=1');
  assert.equal(await last({ action: 'stop' }), 'POST /tok/audio/record on=0');
  assert.equal(await last({ action: 'summary' }), 'GET /tok/audio/record ');
  for (const bad of [{}, { action: 'play' }, { action: 'start', maxSeconds: 5 }, { action: 'stop', sound: true }]) assert.equal((await callTool('mealkit_audio_record', bad)).isError, true, JSON.stringify(bad));
  const b64 = (s) => Buffer.from(s).toString('base64');
  const pieces = { 0: [2, 4, 'HEAD1', 'cd'], 4: [4, 7, 'HEAD2', 'efg'], 7: [7, 7, 'HEAD3', ''] }; // the first two chunks are gone already
  recordAnswer = (url) => {
    const chunk = /data\?chunk=(\d+)/.exec(url)?.[1];
    if (chunk === undefined) return [200, '{"on":false,"seconds":5,"bytes":5,"dropped":2}'];
    const [first, next, head, data] = pieces[chunk];
    return [200, JSON.stringify({ ok: true, first, next, head: b64(head), data: b64(data) })];
  };
  const r = await callTool('mealkit_audio_record', { action: 'save', name: 'boss fight.mkas' });
  const file = join(dir, 'build', 'agent', 'audio', 'boss_fight.mkas');
  assert.ok(r.content[0].text.startsWith(file) && r.content[0].text.includes('"dropped":2') && !r.content[0].text.includes('missing in between'));
  assert.equal(readFileSync(file, 'utf8'), 'HEAD3cdefg');
  recordAnswer = (url) => (url.includes('data') ? [404, '{"ok":false,"error":"nothing was recorded"}'] : [200, '{"on":false}']);
  assert.match((await callTool('mealkit_audio_record', { action: 'save' })).content[0].text, /nothing was recorded/);
  recordAnswer = () => [404, '{"error":"not found"}'];
  assert.match((await callTool('mealkit_audio_record', { action: 'start' })).content[0].text, /older engine/);
  recordAnswer = null;
});
test('audio play posts the event, its parameter, or a line', async () => {
  await callTool('mealkit_audio_play', { event: 'jump' });
  assert.equal(seen.at(-1), 'POST /tok/audio/play event=jump');
  await callTool('mealkit_audio_play', { event: 'hit', param: 'speed', value: 0 });
  assert.equal(seen.at(-1), 'POST /tok/audio/play event=hit&p.speed=0');
  await callTool('mealkit_audio_play', { event: 'step', params: { surface: 'wood', wet: 3 } });
  assert.equal(seen.at(-1), 'POST /tok/audio/play event=step&p.surface=wood&p.wet=3');
  await callTool('mealkit_audio_play', { event: 'step', param: 'surface', value: 'wood' });
  assert.equal(seen.at(-1), 'POST /tok/audio/play event=step&p.surface=wood');
  await callTool('mealkit_audio_play', { event: 'line_go', line: true });
  assert.equal(seen.at(-1), 'POST /tok/audio/say event=line_go');
  const count = seen.length;
  assert.equal((await callTool('mealkit_audio_play', {})).isError, true);
  assert.equal((await callTool('mealkit_audio_play', { event: 'hit', param: 'speed' })).isError, true);
  assert.equal((await callTool('mealkit_audio_play', { event: 'step', params: { surface: null } })).isError, true);
  assert.equal((await callTool('mealkit_audio_play', { event: 'step', params: { surface: '' } })).isError, true);
  assert.equal(seen.length, count); // nothing was sent
});
test('an unknown sound event is a tool error', async () => {
  const r = await callTool('mealkit_audio_play', { event: 'nope' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /404.*nope/);
});
test('audio mix posts a snapshot or the output preset', async () => {
  const last = async (args) => {
    assert.equal((await callTool('mealkit_audio_mix', args)).isError, undefined);
    return seen.at(-1);
  };
  assert.equal(await last({ snapshot: 'pause', on: true }), 'POST /tok/audio/snapshot name=pause&on=1');
  assert.equal(await last({ snapshot: 'pause', on: false }), 'POST /tok/audio/snapshot name=pause&on=0');
  assert.equal(await last({ snapshot: 'pause', intensity: 0 }), 'POST /tok/audio/snapshot name=pause&intensity=0');
  assert.equal(await last({ snapshot: 'pause', on: true, intensity: 0.5 }), 'POST /tok/audio/snapshot name=pause&on=1&intensity=0.5');
  assert.equal(await last({ output: 'night' }), 'POST /tok/audio/output name=night');
  assert.equal(await last({ output: '' }), 'POST /tok/audio/output name=');
  const from = seen.length;
  for (const bad of [{}, { snapshot: '' }, { snapshot: 'pause' }, { snapshot: 'pause', output: 'night' }, { snapshot: 'pause', on: 1 }, { snapshot: 'pause', intensity: 2 }, { snapshot: 'pause', intensity: '1' },
    { output: 'night', on: true }, { on: true }])
    assert.equal((await callTool('mealkit_audio_mix', bad)).isError, true, JSON.stringify(bad));
  assert.equal(seen.length, from);
});
test('audio mix: an unknown name, an older engine', async () => {
  mixAnswer = [404, '{"ok":false,"error":"no snapshot \'gone\' (saved?)"}'];
  let r = await callTool('mealkit_audio_mix', { snapshot: 'gone', on: true });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /404.*no snapshot 'gone'/);
  mixAnswer = [404, '{"error":"not found"}'];
  for (const args of [{ snapshot: 'pause', on: true }, { output: 'night' }]) {
    r = await callTool('mealkit_audio_mix', args);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /404.*older engine/);
  }
  mixAnswer = null;
});
test('audio music posts a track, a section, next or stop', async () => {
  const last = async (args) => {
    assert.equal((await callTool('mealkit_audio_music', args)).isError, undefined);
    return seen.at(-1);
  };
  assert.equal(await last({ track: 'battle' }), 'POST /tok/audio/music track=battle');
  assert.equal(await last({ track: 'battle', section: 'b', at: 'beat' }), 'POST /tok/audio/music track=battle&section=b&at=beat');
  assert.equal(await last({ section: 'a' }), 'POST /tok/audio/music section=a');
  assert.equal(await last({ next: true, at: 'bar' }), 'POST /tok/audio/music at=bar&next=1');
  assert.equal(await last({ stop: true }), 'POST /tok/audio/music stop=1');
  const from = seen.length;
  for (const bad of [{}, { at: 'bar' }, { track: 'a', stop: true }, { next: true, section: 'a' }, { track: 'a', at: 'soon' }, { stop: true, at: 'bar' }])
    assert.equal((await callTool('mealkit_audio_music', bad)).isError, true, JSON.stringify(bad));
  assert.equal(seen.length, from);
  mixAnswer = [404, '{"error":"not found"}'];
  const old = await callTool('mealkit_audio_music', { track: 'battle' });
  assert.match(old.content[0].text, /404.*older engine/);
  mixAnswer = [404, '{"ok":false,"error":"no music \'gone\' (saved?)"}'];
  const gone = await callTool('mealkit_audio_music', { track: 'gone' });
  assert.match(gone.content[0].text, /404.*no music 'gone'/);
  mixAnswer = null;
});
test('audio preview sends the text, keeps it alive and ends', async () => {
  const session = 'session=' + preview.session;
  const sent = (from) => seen.slice(from).filter((s) => s.includes('audio/preview'));
  preview.every = 20;
  let from = seen.length;
  for (const bad of [{}, { text: ' ' }, { muteEvents: 'hit' }, { text: 'x', soloBuses: [1] }]) assert.equal((await callTool('mealkit_audio_preview', bad)).isError, true);
  assert.deepEqual(sent(from), []);
  assert.equal(preview.timer, null);
  const r = await callTool('mealkit_audio_preview', { text: 'event a\nclips a.wav\n', muteEvents: ['b', 'c'], soloBuses: [] });
  assert.equal(r.isError, undefined);
  assert.equal(sent(from)[0], `POST /tok/audio/preview ${session}&text=event+a%0Aclips+a.wav%0A&muteEvents=b%0Ac&soloBuses=`);
  await sleep(200);
  assert.ok(sent(from).length > 2 && sent(from).slice(1).every((s) => s === 'POST /tok/audio/preview ' + session)); // kept alive
  await callTool('mealkit_audio_preview', { end: true });
  assert.equal(sent(from).at(-1), `POST /tok/audio/preview ${session}&end=1`);
  assert.equal(preview.timer, null);
});
test('audio preview: refused text, a lost preview, an older engine', async () => {
  previewAnswer = [400, '{"ok":false,"error":"line 3: bad value"}'];
  let r = await callTool('mealkit_audio_preview', { text: 'event a b' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /400.*line 3/);
  assert.equal(preview.timer, null);
  previewAnswer = [404, '{"error":"not found"}'];
  r = await callTool('mealkit_audio_preview', { text: 'event a' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /404.*older engine/);
  assert.equal(preview.timer, null);
  previewAnswer = null;
  await callTool('mealkit_audio_preview', { text: 'event a' });
  assert.notEqual(preview.timer, null);
  previewAnswer = [409, '{"ok":false,"error":"no preview"}']; // the file was saved: the keep-alive stops by itself
  await sleep(200);
  assert.equal(preview.timer, null);
  previewAnswer = null;
});
test('audio preview outlives a loading screen, not a closed game', async () => {
  const file = join(dir, 'build', 'live', 'editor-1.json');
  const info = readFileSync(file);
  await callTool('mealkit_audio_preview', { text: 'event a' });
  rmSync(file); // nobody answers
  await sleep(100);
  assert.notEqual(preview.timer, null);
  writeFileSync(file, info);
  const from = seen.length;
  await sleep(100);
  assert.ok(seen.slice(from).some((s) => s.includes('audio/preview')));
  preview.tries = 3;
  rmSync(file);
  await sleep(200);
  assert.equal(preview.timer, null);
  writeFileSync(file, info);
});
test('no editor is a tool error', async () => {
  server.close();
  mkdirSync(join(dir, 'empty'));
  const saved = process.env.MEALKIT_PROJECT;
  const r = await findEditor(join(dir, 'empty'));
  assert.equal(r, null);
  process.env.MEALKIT_PROJECT = saved;
});

test('check tools run the suite command lines', async () => {
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'ok' });
  await callTool('mealkit_qa_tests', { mp_test: true });
  assert.deepEqual(runs.at(-1), ['MkQA', '--run-tests', '--project', dir, '--mp-test']);
  await callTool('mealkit_check_scenes', { file: 'scenes/a.scene' });
  assert.deepEqual(runs.at(-1), ['MkRender', '--check-scene', join(dir, 'assets', 'scenes', 'a.scene')]);
});
test('audio recordings asks MkAudio', async () => {
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'RECORDING missing en guard/hurt.wav' });
  const r = await callTool('mealkit_audio_recordings', {});
  assert.deepEqual(runs.at(-1), ['MkAudio', '--recordings', '--project', dir]);
  assert.match(r.content[0].text, /missing en/);
  await callTool('mealkit_audio_recordings', { language: 'pt-BR' });
  assert.deepEqual(runs.at(-1), ['MkAudio', '--recordings', '--project', dir, '--language', 'pt-BR']);
  assert.equal((await callTool('mealkit_audio_recordings', { language: '--x' })).isError, true);
  assert.equal((await callTool('mealkit_audio_recordings', { project: join(dir, 'nowhere') })).isError, true);
  assert.equal(runs.length, 2);
});
test('check audio lists the problems of the events file', async () => {
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'warning event old: nothing plays it' });
  await callTool('mealkit_check_audio', { problems: true });
  assert.deepEqual(runs.at(-1), ['MkAudio', '--check', '--project', dir]);
  await callTool('mealkit_check_audio', { strict: true });
  assert.deepEqual(runs.at(-1), ['MkAudio', '--check', '--project', dir, '--strict']);
  assert.equal((await callTool('mealkit_check_audio', { strict: true, event: 'hit' })).isError, true);
  assert.equal(runs.length, 2);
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
// Files changed through the tools: a stand-in for their --write, which checks nothing and keeps one step for undo
test('project files are listed, read and changed through the tool each belongs to', async () => {
  const saved = runner.write;
  const assets = join(dir, 'assets');
  const put = (name, text) => { mkdirSync(join(assets, ...name.split('/').slice(0, -1)), { recursive: true }); writeFileSync(join(assets, ...name.split('/')), text); };
  put('scenes/w.scene', '\uFEFFone\r\ntwo\r\ntwo\r\n');
  put('tables/w.table', 'row a\n');
  put('notes.txt', 'x');
  const runs = [];
  runner.write = async (tool, file, args) => {
    const value = (name) => args[args.indexOf(name) + 1];
    runs.push({ tool, file, args, from: args.includes('--from') ? readFileSync(value('--from'), 'utf8') : null, base: args.includes('--base') ? readFileSync(value('--base'), 'utf8') : null, temp: value('--from') });
    return runs.length === 5 ? { code: 1, output: 'WRITE FAIL x' } : { code: 0, output: 'WRITE ok' };
  };
  const text = async (name, args) => { const r = await callTool(name, args); return (r.isError ? 'error ' : '') + r.content[0].text; };
  try {
    const list = await text('mealkit_assets', {});
    assert.match(list, /scenes\/w\.scene \(/);
    assert.match(list, /tables\/w\.table/);
    assert.doesNotMatch(list, /notes/);
    assert.doesNotMatch(await text('mealkit_assets', { kind: 'tables' }), /scene/);
    assert.match(await text('mealkit_assets', { kind: 'x' }), /^error kind/);

    const read = await text('mealkit_asset_read', { file: 'scenes/w.scene' });
    const base = /base ([0-9a-f]+),/.exec(read)[1];
    assert.equal(read.slice(read.indexOf('\n') + 1), 'one\ntwo\ntwo');
    assert.match(await text('mealkit_asset_read', { file: 'scenes/w.scene', from: 2, lines: 1 }), /lines 2 to 2 of 3\ntwo$/);
    for (const file of ['../w.scene', 'notes.txt', undefined, 'scenes/none.scene']) assert.match(await text('mealkit_asset_read', { file }), /^error /);

    const edit = (args) => text('mealkit_asset_edit', { file: 'scenes/w.scene', ...args });
    assert.match(await edit({ edits: [{ old: 'one\ntwo', new: '$&' }] }), /Nothing is written yet/); // a preview; new is taken as it is
    assert.deepEqual([runs[0].tool, runs[0].file, runs[0].from, runs[0].base], ['MkRender', 'scenes/w.scene', '$&\ntwo\n', 'one\ntwo\ntwo\n']);
    assert.ok(runs[0].args.includes('--dry-run'));
    assert.ok(!existsSync(runs[0].temp)); // cleaned up
    const wrote = await edit({ edits: [{ old: 'one', new: 'two' }, { old: 'two', new: '2', all: true }], write: true, base });
    assert.match(wrote, /WRITE ok\nbase [0-9a-f]+$/);
    assert.equal(runs[1].from, '2\n2\n2\n');
    assert.ok(!runs[1].args.includes('--dry-run'));
    await edit({ text: 'all\r\n', base, write: true });
    assert.equal(runs[2].from, 'all\n');
    await text('mealkit_asset_edit', { file: 'tables/new.table', text: 'row b\n', write: true });
    assert.deepEqual([runs[3].tool, runs[3].base], ['MkEditor', null]);
    assert.match(await edit({ edits: [{ old: 'one', new: '1' }] }), /^error WRITE FAIL/);
    assert.equal(runs.length, 5);
    for (const args of [{}, { edits: [] }, { edits: [{ old: 'two', new: 'x' }] }, { edits: [{ old: 'three', new: 'x' }] }, { edits: [{ old: '', new: 'x' }] }, { text: 'x' }, { text: 'x', base: 'old' },
      { edits: [{ old: 'one', new: 'x' }], base: 'old' }, { edits: [{ old: 'one', new: 'x' }], text: 'x' }]) assert.match(await edit(args), /^error /);
    assert.match(await text('mealkit_asset_edit', { file: 'tables/none.table', edits: [{ old: 'a', new: 'b' }] }), /^error /);
    assert.equal(runs.length, 5); // none of them got as far as the tool

    await text('mealkit_asset_undo', { file: 'scenes/w.scene' });
    assert.deepEqual(runs[5].args, ['--undo-write', 'scenes/w.scene', '--project', dir]);
    await text('mealkit_asset_undo', { file: 'tables/w.table', preview: true });
    assert.deepEqual([runs[6].tool, runs[6].args.at(-1)], ['MkEditor', '--dry-run']);
  } finally { runner.write = saved; }
});
test('an editor or tool without --write is not started with it', async () => {
  const saved = runner.command;
  const exe = join(dir, 'engine', 'build', { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux', 'Editor', 'bin', 'MkEditor' + (process.platform === 'win32' ? '.exe' : ''));
  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, '');
  writeFileSync(join(dir, 'mealkit.project'), 'name one\nengine engine\n');
  const runs = [];
  let output = 'Usage: MkEditor';
  runner.command = async (file, args) => (runs.push([file, ...args]), { code: 1, output });
  try {
    let r = await callTool('mealkit_asset_undo', { file: 'tables/w.table' });
    assert.match(r.content[0].text, /upgrade the engine/);
    assert.deepEqual(runs.at(-1), [exe, '--undo-write', 'tables/w.table', '--project', dir]);
    output = '[INFO] log\nWRITE FAIL tables/w.table: no';
    r = await callTool('mealkit_asset_undo', { file: 'tables/w.table' });
    assert.equal(r.content[0].text, 'WRITE FAIL tables/w.table: no');
  } finally {
    runner.command = saved;
    rmSync(join(dir, 'mealkit.project'));
  }
});
test('uses and renames go to the first tool that has them, else to the editor', async () => {
  const saved = runner.command, os = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux';
  const editor = join(dir, 'engine', 'build', os, 'Editor', 'bin', 'MkEditor' + (process.platform === 'win32' ? '.exe' : ''));
  mkdirSync(join(editor, '..'), { recursive: true });
  writeFileSync(editor, '');
  writeFileSync(join(dir, 'mealkit.project'), 'name one\nengine engine\n');
  const runs = [];
  let answer = { code: 0, output: '[INFO] log\nUSES ok models/a.glb: 1 use(s) in 1 file(s)' };
  runner.command = async (file, args) => (runs.push(args), answer);
  const text = async (name, args) => { const r = await callTool(name, args); return (r.isError ? 'error ' : '') + r.content[0].text; };
  try {
    assert.match(await text('mealkit_asset_uses', { asset: 'models\\a.glb' }), /^USES ok/);
    assert.deepEqual(runs.at(-1), ['--uses', 'models/a.glb', '--project', dir]);
    answer = { code: 0, output: 'RENAME preview a -> b' };
    assert.match(await text('mealkit_asset_rename', { asset: 'a.png', to: 'b.png' }), /Nothing is written yet/);
    assert.deepEqual(runs.at(-1), ['--rename-asset', 'a.png', '--to', 'b.png', '--dry-run', '--project', dir]);
    assert.equal(await text('mealkit_asset_rename', { asset: 'a.png', to: 'b.png', anyway: true, write: true }), answer.output);
    assert.deepEqual(runs.at(-1), ['--rename-asset', 'a.png', '--to', 'b.png', '--anyway', '--project', dir]);
    await text('mealkit_asset_rename', { undo: true });
    assert.deepEqual(runs.at(-1), ['--undo-rename', '--dry-run', '--project', dir]);
    await text('mealkit_asset_rename', { undo: true, write: true });
    assert.deepEqual(runs.at(-1), ['--undo-rename', '--project', dir]);
    const before = runs.length;
    for (const args of [{}, { asset: 'a.png' }, { undo: true, asset: 'a.png' }]) assert.match(await text('mealkit_asset_rename', args), /^error /);
    assert.match(await text('mealkit_asset_uses', {}), /^error asset/);
    assert.equal(runs.length, before);
    answer = { code: 1, output: 'RENAME FAIL a: no' };
    assert.equal(await text('mealkit_asset_rename', { asset: 'a.png', to: 'b.png' }), 'error RENAME FAIL a: no');
    answer = { code: 1, output: 'Usage: MkEditor' };
    assert.match(await text('mealkit_asset_uses', { asset: 'a.png' }), /^error nothing here can/);
  } finally {
    runner.command = saved;
    rmSync(join(dir, 'mealkit.project'));
  }
});
test('manager list and unknown effect', async () => {
  const runs = [];
  runner.run = async (name, args) => (runs.push([name, ...args]), { code: 0, output: 'engine: x' });
  await callTool('mealkit_manager_list', {});
  assert.deepEqual(runs.at(-1), ['MkManager', '--list']);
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

// What MkManager installs: the staged folder under <user folder>/tools, with the other tools beside it
test('the package starts, has its version and finds installed tools', (t) => {
  const user = mkdtempSync(join(tmpdir(), 'mkmcp user '));
  t.after(() => rmSync(user, { recursive: true, force: true }));
  const folder = join(user, 'tools', 'MealKit-MCP');
  const stage = fileURLToPath(new URL('../scripts/stage.mjs', import.meta.url));
  assert.equal(spawnSync(process.execPath, [stage, folder], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [stage, folder], { encoding: 'utf8' }).status, 1); // not over something else

  const manifest = Object.fromEntries(readFileSync(join(folder, 'mealkit-tool.txt'), 'utf8').split(/\r?\n/).filter((l) => /^[a-z]/.test(l)).map((l) => [l.split(' ')[0], l.slice(l.indexOf(' ') + 1)]));
  assert.equal(manifest.kind, 'mcp');
  assert.equal(manifest.runtime, 'node');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/); // package_tool.ps1 takes no other
  assert.ok(existsSync(join(folder, manifest.exe)));
  const r = spawnSync(process.execPath, [join(folder, manifest.exe), '--project', user], { input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n', encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout).result.serverInfo, { name: 'mealkit', version: manifest.version });

  const exe = (name) => name + (process.platform === 'win32' ? '.exe' : '');
  const os = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux';
  const put = (...path) => { mkdirSync(join(user, ...path.slice(0, -1)), { recursive: true }); writeFileSync(join(user, ...path), ''); return join(user, ...path); };
  const root = join(user, 'tools');
  assert.equal(findTool('MkQA', root), null);
  const installed = put('tools', 'MkQA', exe('MkQA'));
  assert.equal(findTool('MkQA', root), installed);
  const built = put('tools', 'MkQA', 'build', os, 'bin', exe('MkQA'));
  assert.equal(findTool('MkQA', root), built); // the one that was built here goes first
  assert.equal(findTool('MkManager', root), null);
  const manager = put('manager', exe('MkManager'));
  assert.equal(findTool('MkManager', root), manager);
});
