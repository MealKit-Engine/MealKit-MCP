#!/usr/bin/env node
// MealKit MCP bridge: a stdio MCP server (JSON-RPC 2.0, newline-delimited) that forwards tool calls to the running editor's live
// service agent/ (docs/DECISIONS.md 2026-12-10). Reads, runs and sets tuning in memory (never saves). No dependencies (Node 18+).
// Check tools run the command lines of MkQA, MkRender, MkAudio and MkFx (built next to this folder, or under MEALKIT_TOOLS); no editor needed.
// Project folder: --project <dir> or MEALKIT_PROJECT. The editor writes <project>/build/live/editor-<pid>.json while it runs.
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const argIndex = process.argv.indexOf('--project');
const projectDir = (argIndex > 0 ? process.argv[argIndex + 1] : process.env.MEALKIT_PROJECT) || process.cwd();

export async function findEditor(dir = projectDir) {
  // The editor first, else a running game exe (both serve agent/ with the same paths)
  let names = [];
  try {
    const all = readdirSync(join(dir, 'build', 'live'));
    names = [...all.filter((n) => /^editor-\d+\.json$/.test(n)), ...all.filter((n) => /^game-\d+\.json$/.test(n))];
  } catch { /* none */ }
  for (const name of names) {
    try {
      const info = JSON.parse(readFileSync(join(dir, 'build', 'live', name), 'utf8'));
      const r = await fetch(`http://127.0.0.1:${info.port}/${info.token}/api/hello`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return { base: `http://127.0.0.1:${info.port}/${info.token}/`, info };
    } catch { /* stale file: the editor is gone */ }
  }
  return null;
}

async function call(method, path, params) {
  const editor = await findEditor();
  if (!editor) throw new Error(`no running MealKit editor or game found for project ${projectDir} (start it with --project, or set MEALKIT_PROJECT)`);
  const q = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== '')).toString();
  const url = editor.base + 'agent/' + path + (method === 'GET' && q ? '?' + q : '');
  const r = await fetch(url, {
    method,
    headers: method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
    body: method === 'POST' ? q : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status}: ${text}`);
  return text;
}

const toolsDir = process.env.MEALKIT_TOOLS || join(dirname(fileURLToPath(import.meta.url)), '..');

// Runs one suite tool and returns { code, output }; tests replace runner.run
export const runner = {
  run(name, args) {
    const os = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux';
    const exe = join(toolsDir, name, 'build', os, 'bin', name + (process.platform === 'win32' ? '.exe' : ''));
    if (!existsSync(exe)) return Promise.reject(new Error(`${name} is not built: ${exe}`));
    return new Promise((done, fail) => {
      execFile(exe, args, { cwd: dirname(exe), timeout: 600000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') return fail(new Error(`${name}: ${err.killed ? 'timed out' : err.message}\n${stdout}${stderr}`));
        done({ code: err ? err.code : 0, output: (stdout + stderr).trim() });
      });
    });
  },
};

// A failed check is a tool error, with the tool's own lines
async function runTool(name, args) {
  const { code, output } = await runner.run(name, args);
  if (code !== 0) throw new Error(output || `${name} exited with ${code}`);
  return output;
}

function filesUnder(dir, wanted) {
  try {
    return readdirSync(dir, { recursive: true }).map(String).filter(wanted).sort().map((n) => join(dir, n));
  } catch { return []; }
}

// One check command (MkRender --check-scene / --check-terrain, MkFx --check) over one asset file, or every one of the project
async function checkFiles(tool, flag, folder, wanted, file) {
  const assets = join(projectDir, 'assets');
  let files = filesUnder(join(assets, folder), wanted);
  if (file) {
    const path = resolve(assets, file);
    const rel = relative(assets, path);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('file must be inside the project\'s assets folder');
    files = [path];
  }
  if (!files.length) return `nothing to check under ${join(assets, folder)}`;
  const lines = [];
  let failed = false;
  for (const path of files) {
    const { code, output } = await runner.run(tool, [flag, path]);
    failed ||= code !== 0;
    lines.push(`${relative(assets, path)}: ${output}`);
  }
  if (failed) throw new Error(lines.join('\n'));
  return lines.join('\n');
}

// assets/effects/*.fx as {name: {key: value}} from their "key value" lines
function effects() {
  const dir = join(projectDir, 'assets', 'effects');
  const out = {};
  for (const path of filesUnder(dir, (n) => n.endsWith('.fx'))) {
    const values = {};
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([^#@\s]\S*)\s+(.*?)\s*$/.exec(line);
      if (m) values[m[1]] = m[2];
    }
    out[relative(dir, path).replace(/\.fx$/, '')] = values;
  }
  return JSON.stringify(out);
}

// MkAudio --golden writes golden files that don't exist yet: run it on a throwaway folder that links the assets
async function audioGolden(event) {
  const temp = mkdtempSync(join(tmpdir(), 'mkmcp-audio-'));
  try {
    symlinkSync(resolve(projectDir, 'assets'), join(temp, 'assets'), 'junction');
    const golden = join(projectDir, 'tests', 'audio');
    if (existsSync(golden)) cpSync(golden, join(temp, 'tests', 'audio'), { recursive: true });
    const output = await runTool('MkAudio', ['--golden', '--project', temp, ...(event ? ['--event', event] : [])]);
    return /^GOLDEN new /m.test(output)
      ? `${output}\n"new" = the project has no golden file for that event, so nothing was compared (nothing was written to the project).`
      : output;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const str = (d) => ({ type: 'string', description: d });
const int = (d) => ({ type: 'integer', description: d });
const tool = (name, description, method, path, props = {}) => ({ name, description, method, path, inputSchema: { type: 'object', properties: props } });

const local = (name, description, props, run) => ({ name, description, run, inputSchema: { type: 'object', properties: props } });

export const tools = [
  tool('mealkit_state', 'Editor mode (edit/play), open scene, players, simulation timeline (paused, tick).', 'GET', 'state'),
  tool('mealkit_scene_objects', 'Objects of the open scene (id, name, type, position, model).', 'GET', 'scene',
    { type: str('only this object kind'), limit: int('max objects (default 500)') }),
  tool('mealkit_world_state', 'WorldState fields of the running game as path -> text. Optional path narrows to one field or subtree (e.g. players[0].health). Only while playing.', 'GET', 'world',
    { path: str('field path, e.g. match.timer') }),
  tool('mealkit_tuning', 'Tuning values as path -> text (game.tuning, or view.tuning with file=view).', 'GET', 'tuning', { path: str('field path'), file: str('"game" (default) or "view"') }),
  tool('mealkit_tuning_set', 'Set one tuning value in the editor (in memory: marked as changed, undoable, applied to the running game, NOT saved; the user saves or reverts).', 'POST', 'tuning/set',
    { path: str('field path, e.g. move.speed'), value: str('value text'), file: str('"game" (default) or "view"') }),
  tool('mealkit_tuning_revert', 'Undo all unsaved tuning changes (back to the file).', 'POST', 'tuning/revert', { file: str('"game" (default) or "view"') }),
  tool('mealkit_perf', 'Latest performance batch: fps, frame ms, p99, sim ms per tick, draw calls.', 'GET', 'perf'),
  tool('mealkit_log', 'Recent log lines of the editor.', 'GET', 'log', { lines: int('how many (default 100, max 500)'), level: str('"warn" for warnings and errors only') }),
  tool('mealkit_commands', 'List the dev commands of a running game exe (the same table the in-game console, F2, uses).', 'GET', 'commands'),
  tool('mealkit_command', 'Run one dev command line in a running game exe, e.g. "state flow.phase" or "tuning.set move.speed 9" (JSON result; see mealkit_commands).', 'POST', 'command',
    { line: str('command and arguments') }),
  tool('mealkit_play', 'Start playing the open scene in the editor.', 'POST', 'play'),
  tool('mealkit_stop', 'Stop playing.', 'POST', 'stop'),
  tool('mealkit_pause', 'Pause the simulation.', 'POST', 'pause'),
  tool('mealkit_resume', 'Resume the simulation.', 'POST', 'resume'),
  tool('mealkit_step', 'Advance one tick while paused.', 'POST', 'step'),
  tool('mealkit_capture', 'Save the editor frame as <project>/build/agent/<name>.png (written after the next frame); returns the path.', 'POST', 'capture',
    { name: str('file name without extension (letters, digits, _ and -)') }),
  local('mealkit_qa_reports', 'Bug reports, crash reports and replays of the project\'s game (MkQA). No editor needed.', {},
    () => runTool('MkQA', ['--list', '--project', projectDir])),
  local('mealkit_qa_tests', 'Run the project\'s scenario tests (MkQA; needs the game\'s headless build, which may be older than the source). Never updates expected values.',
    { mp_test: { type: 'boolean', description: 'also run the multiplayer test (slower)' } },
    (a) => runTool('MkQA', ['--run-tests', '--project', projectDir, ...(a.mp_test === true ? ['--mp-test'] : [])])),
  local('mealkit_check_scenes', 'Check that .scene files read and write back the same (MkRender). No editor needed.',
    { file: str('one file relative to assets/ (default: every scene)') },
    (a) => checkFiles('MkRender', '--check-scene', 'scenes', (n) => n.endsWith('.scene'), a.file)),
  local('mealkit_check_terrain', 'Check the project\'s heightmaps (.png) and scatter files (MkRender).',
    { file: str('one file relative to assets/ (default: everything in terrain/)') },
    (a) => checkFiles('MkRender', '--check-terrain', 'terrain', (n) => n.endsWith('.scatter') || n.endsWith('.png'), a.file)),
  local('mealkit_check_effects', 'Check that the project\'s .fx effect files read like the engine reads them (MkFx). No editor needed.',
    { file: str('one file relative to assets/ (default: every effect)') },
    (a) => checkFiles('MkFx', '--check', 'effects', (n) => n.endsWith('.fx'), a.file)),
  local('mealkit_effects', 'The project\'s effects and their values (assets/effects/*.fx). Read only: the user edits them in MkFx.', {},
    async () => effects()),
  local('mealkit_check_audio', 'Compare each sound event\'s rendered loudness with the project\'s golden files (MkAudio). Writes nothing to the project.',
    { event: str('only this event') }, (a) => audioGolden(a.event)),
];

export async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mealkit', version: '0.1.0' } };
    case 'ping': return {};
    case 'tools/list':
      return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const t = tools.find((x) => x.name === params?.name);
      if (!t) return { isError: true, content: [{ type: 'text', text: `unknown tool ${params?.name}` }] };
      try { return { content: [{ type: 'text', text: await (t.run ? t.run(params.arguments || {}) : call(t.method, t.path, params.arguments)) }] }; }
      catch (e) { return { isError: true, content: [{ type: 'text', text: String(e.message || e) }] }; }
    }
    default:
      if (id === undefined) return undefined; // notification
      throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    try {
      const result = await handle(msg);
      if (msg.id !== undefined && result !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    } catch (e) {
      if (msg.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: e.code || -32603, message: String(e.message) } }) + '\n');
    }
  });
}
