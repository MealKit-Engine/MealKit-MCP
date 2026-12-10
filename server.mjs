#!/usr/bin/env node
// MealKit MCP bridge: a stdio MCP server (JSON-RPC 2.0, newline-delimited) that forwards tool calls to the running editor's live
// service agent/ (docs/DECISIONS.md 2026-12-10). Reads, runs and sets tuning in memory (never saves). No dependencies (Node 18+).
// Project folder: --project <dir> or MEALKIT_PROJECT. The editor writes <project>/build/live/editor-<pid>.json while it runs.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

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

const str = (d) => ({ type: 'string', description: d });
const int = (d) => ({ type: 'integer', description: d });
const tool = (name, description, method, path, props = {}) => ({ name, description, method, path, inputSchema: { type: 'object', properties: props } });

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
      try { return { content: [{ type: 'text', text: await call(t.method, t.path, params.arguments) }] }; }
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
