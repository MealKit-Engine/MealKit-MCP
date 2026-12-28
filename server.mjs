#!/usr/bin/env node
// MealKit MCP bridge: a stdio MCP server (JSON-RPC 2.0, newline-delimited) that forwards tool calls to the running editor's live
// service agent/ (docs/DECISIONS.md 2026-12-10). Reads, runs and sets tuning in memory (never saves). No dependencies (Node 18+).
// Project files are changed only by the suite tools' --write, after their checks, and --undo-write takes it back (docs/DECISIONS.md 2026-12-25).
// Check tools run the command lines of MkQA, MkRender, MkAudio, MkFx and MkManager (built or installed next to this folder, or under MEALKIT_TOOLS);
// no editor needed.
// Project folder: --project <dir> or MEALKIT_PROJECT. The editor writes <project>/build/live/editor-<pid>.json while it runs.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const argIndex = process.argv.indexOf('--project');
// let: mealkit_project switches it for the rest of the session
let projectDir = resolve((argIndex > 0 ? process.argv[argIndex + 1] : process.env.MEALKIT_PROJECT) || process.cwd());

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
  if (!editor) throw new Error(`no running MkEditor or game found for project ${projectDir} (start it with --project, or set MEALKIT_PROJECT)`);
  const q = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => [k, Array.isArray(v) ? v.join('\n') : v])).toString(); // a list is sent one per line, also an empty one
  const url = editor.base + (/^(ui|audio)\//.test(path) ? path : 'agent/' + path) + (method === 'GET' && q ? '?' + q : '');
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

// A suite tool's program: built in its repository beside this one, or installed by MkManager (<user folder>/tools/<name>; the Manager itself is in
// <user folder>/manager). null: neither
export function findTool(name, dir = toolsDir) {
  const os = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux';
  const exe = name + (process.platform === 'win32' ? '.exe' : '');
  const places = [join(dir, name, 'build', os, 'bin', exe), join(dir, name, exe)];
  if (name === 'MkManager') places.push(join(dir, '..', 'manager', exe));
  return places.find((p) => { try { return statSync(p).isFile(); } catch { return false; } }) || null;
}

// Runs one suite tool and returns { code, output }; tests replace runner.run
export const runner = {
  run(name, args) {
    const exe = findTool(name);
    if (!exe) return Promise.reject(new Error(`${name} is not here: install it with MkManager, or build it in ${join(toolsDir, name)}`));
    return new Promise((done, fail) => {
      execFile(exe, args, { cwd: dirname(exe), timeout: 600000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') return fail(new Error(`${name}: ${err.killed ? 'timed out' : err.message}\n${stdout}${stderr}`));
        done({ code: err ? err.code : 0, output: (stdout + stderr).trim() });
      });
    });
  },
};

// The workspace around this folder (tools/MealKit-MCP): the build wrapper and the engine live there
const workspaceDir = process.env.MEALKIT_WORKSPACE || resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const engineDir = process.env.MEALKIT_ENGINE || join(workspaceDir, 'MealKit');
const hostOs = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux';

// Runs any command; returns { code, output }. Tests replace runner.command.
runner.command = (file, args, cwd, timeout) => new Promise((done, fail) => {
  execFile(file, args, { cwd, timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err && typeof err.code !== 'number') return fail(new Error(`${file}: ${err.killed ? 'timed out' : err.message}\n${stdout}${stderr}`));
    done({ code: err ? err.code : 0, output: (stdout + stderr).trim() });
  });
});

// mealkit_build: always through the workspace build wrapper (header dependency checks, short output, log in the build folder)
async function build(a) {
  const script = join(workspaceDir, '.claude', 'scripts', 'mk-build.ps1');
  if (!existsSync(script)) throw new Error(`no build wrapper at ${script} (set MEALKIT_WORKSPACE)`);
  const repo = a.repo ? String(a.repo) : projectDir;
  const args = ['-NoProfile', ...(process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', script, '-Repo', repo];
  if (a.config) args.push('-Config', String(a.config));
  const { code, output } = await runner.command(process.platform === 'win32' ? 'powershell' : 'pwsh', args, workspaceDir, 3600000);
  if (code !== 0) throw new Error(output || `build failed (exit ${code})`);
  return output;
}

// mealkit_tests: the engine's unit tests; passing tests and log noise are left out of the answer
async function engineTests(a) {
  const config = a.config ? String(a.config) : 'Editor';
  const exe = join(engineDir, 'build', hostOs, config, 'bin', 'mealkit_tests' + (process.platform === 'win32' ? '.exe' : ''));
  if (!existsSync(exe)) throw new Error(`mealkit_tests is not built: ${exe} (mealkit_build with repo "MealKit" and config "${config}")`);
  const { code, output } = await runner.command(exe, a.only ? ['--only', String(a.only)] : [], dirname(exe), 1800000);
  const lines = output.split(/\r?\n/);
  const kept = lines.filter((l) => !/^ok\s/.test(l) && !/^\[\s*[\d.]+\]\[(WARN|INFO)/.test(l) && l.trim() !== '');
  const passed = lines.filter((l) => /^ok\s/.test(l)).length;
  const text = `${passed} passed\n${kept.join('\n')}`;
  if (code !== 0) throw new Error(text);
  return text;
}

// mealkit_project: which game project the other tools act on
function project(a) {
  if (a.path) {
    const dir = resolve(String(a.path));
    if (!existsSync(join(dir, 'mealkit.project'))) throw new Error(`no mealkit.project in ${dir}`);
    projectDir = dir;
  }
  return projectDir;
}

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

function insideAssets(file) {
  const assets = join(projectDir, 'assets');
  const path = resolve(assets, file);
  const rel = relative(assets, path);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('file must be inside the project\'s assets folder');
  return path;
}

// ---------------------------------------------------------------- Project files: read here, written by the tool each kind belongs to

const assetKinds = {
  scenes: { ends: '.scene', tool: 'MkRender' }, prefabs: { ends: '.prefab', tool: 'MkRender' }, screens: { ends: '.ui', tool: 'MkUI' },
  effects: { ends: '.fx', tool: 'MkFx' }, sounds: { ends: 'sounds.events', tool: 'MkAudio' }, tables: { ends: '.table', tool: 'MkEditor' },
};
const slashes = (path) => path.replaceAll('\\', '/');

// file (under assets) as { file, path, tool }: only the kinds a tool writes
function assetOf(file) {
  if (typeof file !== 'string' || !file) throw new Error('give file, relative to assets/ (see mealkit_assets)');
  const path = insideAssets(file);
  const name = slashes(relative(join(projectDir, 'assets'), path));
  const kind = Object.values(assetKinds).find((k) => name.endsWith(k.ends));
  if (!kind) throw new Error(`${name}: these tools are for ${Object.values(assetKinds).map((k) => k.ends).join(', ')} files`);
  return { file: name, path, tool: kind.tool };
}

// As the tools compare texts: \n line ends, no BOM. null: the file isn't there
function assetText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n') : null;
}
const stamp = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

function listAssets(kind) {
  if (kind !== undefined && !assetKinds[kind]) throw new Error(`kind: ${Object.keys(assetKinds).join(', ')}`);
  const assets = join(projectDir, 'assets');
  const ends = kind ? [assetKinds[kind].ends] : Object.values(assetKinds).map((k) => k.ends);
  const files = filesUnder(assets, (n) => ends.some((e) => n.endsWith(e)));
  return files.map((f) => `${slashes(relative(assets, f))} (${statSync(f).size} bytes)`).join('\n') || `none under ${assets}`;
}

const mostLines = 2000;
function readAsset(a) {
  const { file, path } = assetOf(a.file);
  const text = assetText(path);
  if (text === null) throw new Error(`no file assets/${file}`);
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const whole = (v, name, or) => {
    if (v === undefined) return or;
    if (!Number.isInteger(v) || v < 1) throw new Error(`${name}: a whole number from 1`);
    return v;
  };
  const from = whole(a.from, 'from', 1), count = Math.min(whole(a.lines, 'lines', mostLines), mostLines);
  const shown = lines.slice(from - 1, from - 1 + count);
  return `assets/${file}, base ${stamp(text)}, ${shown.length ? `lines ${from} to ${from + shown.length - 1}` : 'no lines'} of ${lines.length}\n${shown.join('\n')}`;
}

// The new text from edits, each on the text the one before left. An unclear place is an error, never a guess
function applyEdits(text, edits) {
  if (!Array.isArray(edits) || !edits.length) throw new Error('edits: a list of {old, new}');
  edits.forEach((e, i) => {
    const which = `edits[${i}]`;
    if (typeof e?.old !== 'string' || !e.old || typeof e.new !== 'string') throw new Error(`${which}: give old (not empty) and new`);
    const from = e.old.replaceAll('\r\n', '\n');
    const parts = text.split(from);
    if (parts.length === 1) throw new Error(`${which}: old isn't in the file`);
    if (parts.length > 2 && e.all !== true) throw new Error(`${which}: old is there ${parts.length - 1} times: give more of the lines around it, or all`);
    text = parts.join(e.new.replaceAll('\r\n', '\n'));
  });
  return text;
}

// The editor of the engine the project uses: its engine line, else the nearest engine above it, else the workspace's
function findEditorProgram() {
  const name = 'MkEditor' + (process.platform === 'win32' ? '.exe' : '');
  const line = /^\s*engine\s+(.+?)\s*$/m.exec(assetText(join(projectDir, 'mealkit.project')) || '')?.[1];
  const engines = [];
  if (line) engines.push(resolve(projectDir, line));
  else for (let up = projectDir; ; up = dirname(up)) {
    engines.push(up);
    if (up === dirname(up)) { engines.push(engineDir); break; }
  }
  return engines.map((e) => join(e, 'build', hostOs, 'Editor', 'bin', name)).find(existsSync) || null;
}

// Runs --write or --undo-write of the tool. One that is too old for them would open its window instead, so its manifest is asked first
runner.write = async (tool, file, args) => {
  if (tool === 'MkEditor') {
    const exe = findEditorProgram();
    if (!exe) throw new Error('no built MkEditor for this project (mealkit_build, or install the engine with MkManager)');
    const r = await runner.command(exe, args, dirname(exe), 600000);
    if (!/^WRITE /m.test(r.output)) throw new Error(`the editor of this project's engine can't write tables yet: upgrade the engine\n${r.output.slice(0, 500)}`);
    return { code: r.code, output: r.output.slice(r.output.search(/^WRITE /m)) };
  }
  const exe = findTool(tool);
  if (exe) {
    const writes = /^writes\s+(.+)$/m.exec(assetText(join(dirname(exe), 'mealkit-tool.txt')) || '')?.[1].trim().split(/\s+/) || [];
    if (!writes.some((e) => file.endsWith(e))) throw new Error(`this ${tool} can't write files from the command line yet: update it with MkManager`);
  }
  return runner.run(tool, args);
};

async function editAsset(a) {
  const { file, path, tool } = assetOf(a.file);
  if ((a.text === undefined) === (a.edits === undefined)) throw new Error('give edits, or text (the whole file)');
  if (a.text !== undefined && typeof a.text !== 'string') throw new Error('text: the whole new file as text');
  const before = assetText(path);
  if (before === null && a.edits !== undefined) throw new Error(`no file assets/${file}: give text to make it`);
  if (before !== null) {
    if (a.base !== undefined && a.base !== stamp(before)) throw new Error(`assets/${file} was changed since base ${a.base}: read it again`);
    if (a.text !== undefined && a.base === undefined) throw new Error(`assets/${file} is there already: give base, from mealkit_asset_read, to replace all of it`);
  } else if (a.base !== undefined) throw new Error(`no file assets/${file} (anymore)`);
  const next = a.edits !== undefined ? applyEdits(before, a.edits) : a.text.replaceAll('\r\n', '\n');

  const temp = mkdtempSync(join(tmpdir(), 'mkmcp-write-'));
  try {
    const from = join(temp, 'new.txt'), base = join(temp, 'base.txt');
    writeFileSync(from, next);
    const args = ['--write', file, '--from', from, '--project', projectDir];
    if (before !== null) {
      writeFileSync(base, before);
      args.push('--base', base);
    }
    if (a.write !== true) args.push('--dry-run');
    const { code, output } = await runner.write(tool, file, args);
    if (code !== 0) throw new Error(output || `${tool} exited with ${code}`);
    return a.write === true ? `${output}\nbase ${stamp(next)}` : `${output}\nNothing is written yet. The same call with write: true writes it.`;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function undoAsset(a) {
  const { file, tool } = assetOf(a.file);
  const { code, output } = await runner.write(tool, file, ['--undo-write', file, '--project', projectDir, ...(a.preview === true ? ['--dry-run'] : [])]);
  if (code !== 0) throw new Error(output || `${tool} exited with ${code}`);
  return output;
}

// --uses, --rename-asset and --undo-rename are the same in every tool (MealKit-Contract docs/CONTRACT.md "Asset references"): the first one here
// that says it has them, else the editor
runner.references = async (args) => {
  const manifest = (exe) => assetText(join(dirname(exe), 'mealkit-tool.txt')) || '';
  const exe = ['MkRender', 'MkUI', 'MkFx', 'MkAudio'].map((t) => findTool(t)).find((e) => e && /^references\s+1\s*$/m.test(manifest(e))) || findEditorProgram();
  const r = exe && await runner.command(exe, [...args, '--project', projectDir], dirname(exe), 600000);
  const at = r ? r.output.search(/^(USES|RENAME|UNDO) /m) : -1;
  if (at < 0) throw new Error(`nothing here can find and rename assets yet: update MkRender, MkUI, MkFx or MkAudio with MkManager, or upgrade the engine${r ? `\n${r.output.slice(0, 500)}` : ''}`);
  if (r.code !== 0) throw new Error(r.output.slice(at));
  return r.output.slice(at);
};

const assetName = (name, value) => {
  if (typeof value !== 'string' || !value) throw new Error(`${name}: a path relative to assets/, such as models/tree.glb`);
  return slashes(value);
};

async function renameAsset(a) {
  if (a.undo === true) {
    if (a.asset !== undefined || a.to !== undefined) throw new Error('undo takes the newest rename back: leave asset and to out');
    const output = await runner.references(['--undo-rename', ...(a.write === true ? [] : ['--dry-run'])]);
    return a.write === true ? output : `${output}\nNothing is written yet. The same call with write: true does it.`;
  }
  const args = ['--rename-asset', assetName('asset', a.asset), '--to', assetName('to', a.to)];
  if (a.anyway === true) args.push('--anyway');
  if (a.write !== true) args.push('--dry-run');
  const output = await runner.references(args);
  return a.write === true ? output : `${output}\nNothing is written yet. The same call with write: true renames it.`;
}

// One check command (MkRender --check-scene / --check-terrain, MkFx --check) over one asset file, or every one of the project
async function checkFiles(tool, flag, folder, wanted, file) {
  const assets = join(projectDir, 'assets');
  let files = filesUnder(join(assets, folder), wanted);
  if (file) files = [insideAssets(file)];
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

// A file name for build/agent from what the caller gave
const safeName = (name, fallback) => String(name || fallback).replace(/[^A-Za-z0-9_-]/g, '_');

// MkRender --render-golden: one view (scene and camera) or a shots file, as PNGs under build/agent/render
async function render(a) {
  const out = join(projectDir, 'build', 'agent', 'render');
  mkdirSync(out, { recursive: true });
  let shots = a.shots_file && resolve(projectDir, a.shots_file);
  if (!shots) {
    if (!a.scene) throw new Error('give scene (with x, y, z) or shots_file');
    const scene = relative(join(projectDir, 'assets'), insideAssets(a.scene)).replaceAll('\\', '/');
    if (/\s/.test(scene)) throw new Error('scene paths with spaces cannot be rendered');
    const numbers = [a.x, a.y, a.z, a.yaw, a.pitch].map((v) => Number(v || 0));
    if (!numbers.every(Number.isFinite)) throw new Error('x, y, z, yaw and pitch must be numbers');
    const lighting = ['pbr', 'toon', 'unlit'].includes(a.lighting) ? a.lighting : '';
    shots = join(out, 'shot.txt');
    writeFileSync(shots, [safeName(a.name, 'view'), scene, ...numbers, lighting].join(' ').trim() + '\n');
  }
  return runTool('MkRender', ['--project', projectDir, '--render-golden', shots, out]);
}

// MkRender --bake-probes: writes assets/probes/*.mkprobe (MkRender does not save the scene)
async function bakeProbes(scene) {
  if (!scene) throw new Error('give scene');
  const file = relative(join(projectDir, 'assets'), insideAssets(scene)).replaceAll('\\', '/');
  const probes = join(projectDir, 'assets', 'probes');
  const started = Date.now() - 1000;
  const output = await runTool('MkRender', ['--project', projectDir, '--file', file, '--bake-probes', '--frames', '600']);
  const written = filesUnder(probes, (n) => n.endsWith('.mkprobe')).filter((p) => statSync(p).mtimeMs >= started);
  if (!written.length) throw new Error(`no probe was written (does ${file} have reflection probes?)\n${output}`);
  return [...written.map((p) => `baked ${relative(projectDir, p)}`),
    'The scene file was not saved: if a probe was never baked before, bake or save it once in MkRender so the scene points to it.'].join('\n');
}

// A screenshot of one effect playing in MkFx
async function effectPreview(a) {
  const name = String(a.effect || '').replace(/\.fx$/, '');
  if (!name || !existsSync(insideAssets(join('effects', name + '.fx')))) throw new Error(`no effect named ${a.effect}`);
  const png = join(projectDir, 'build', 'agent', `fx_${safeName(name)}.png`);
  mkdirSync(dirname(png), { recursive: true });
  rmSync(png, { force: true });
  const frames = Math.min(Math.max(Math.trunc(Number(a.frames)) || 30, 2), 600);
  await runTool('MkFx', ['--project', projectDir, '--file', name, '--frames', String(frames), '--capture', png]);
  if (!existsSync(png)) throw new Error('MkFx wrote no screenshot');
  return png;
}

// Which voices still have to be recorded
function audioRecordings(a) {
  if (a.language !== undefined && !/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(String(a.language))) throw new Error('language: a folder of assets/voices/, e.g. en or pt-BR');
  const dir = a.project ? resolve(String(a.project)) : projectDir;
  if (a.project && !existsSync(join(dir, 'mealkit.project'))) throw new Error(`no mealkit.project in ${dir}`);
  return runTool('MkAudio', ['--recordings', '--project', dir, ...(a.language ? ['--language', String(a.language)] : [])]);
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

// Plays a sound event in the running game or editor: audio/play, or audio/say as a dialogue line
async function audioPlay(a) {
  if (!a.event) throw new Error('give event');
  if ((a.param === undefined) !== (a.value === undefined)) throw new Error('give param and value together');
  const values = { ...(a.params || {}), ...(a.param !== undefined ? { [a.param]: a.value } : {}) };
  for (const [name, value] of Object.entries(values))
    if (typeof value !== 'number' && (typeof value !== 'string' || value === '')) throw new Error(`params.${name}: give a number or a state name`);
  return call('POST', a.line === true ? 'audio/say' : 'audio/play', { event: a.event, ...Object.fromEntries(Object.entries(values).map(([name, value]) => ['p.' + name, value])) });
}

// An unsaved events file heard in the game. The game drops it 5 seconds after the last request, so this server repeats one until it ends
export const preview = { session: randomBytes(8).toString('hex'), every: 1500, tries: 20, timer: null };
function stopPreview() {
  clearInterval(preview.timer);
  preview.timer = null;
}
async function audioPreview(a) {
  const lists = { muteEvents: a.muteEvents, soloEvents: a.soloEvents, muteBuses: a.muteBuses, soloBuses: a.soloBuses };
  for (const [name, list] of Object.entries(lists))
    if (list !== undefined && !(Array.isArray(list) && list.every((x) => typeof x === 'string'))) throw new Error(`${name}: give a list of names`);
  const session = preview.session;
  if (a.end === true) {
    stopPreview();
    return call('POST', 'audio/preview', { session, end: 1 });
  }
  if (typeof a.text !== 'string' ? Object.values(lists).every((l) => l === undefined) : !a.text.trim()) throw new Error('give text (the whole events file), a mute or solo list, or end');
  const answer = await call('POST', 'audio/preview', { session, text: a.text, ...lists }).catch((e) => {
    if (e.message.startsWith('404')) throw new Error('404: this game or editor has an older engine without audio/preview: save assets/sounds.events to hear changes');
    if (e.message.startsWith('409')) stopPreview();
    throw e;
  });
  if (!preview.timer) {
    let missed = 0;
    preview.timer = setInterval(() => call('POST', 'audio/preview', { session }).then(() => (missed = 0), (e) => {
      // 409, 404: saved, taken over or restarted. No answer: a game that loads answers later, a closed one never does
      if (/^40[49]:/.test(e.message) || ++missed >= preview.tries) stopPreview();
    }), preview.every);
    preview.timer.unref();
  }
  return answer;
}

const str = (d) => ({ type: 'string', description: d });
// Snapshots and output presets of the running game. Nothing is written
async function audioMix(a) {
  const isSnapshot = typeof a.snapshot === 'string' && a.snapshot !== '';
  if (isSnapshot === (typeof a.output === 'string')) throw new Error('give snapshot (with on, intensity or both) or output ("" for none)');
  if (!isSnapshot && (a.on !== undefined || a.intensity !== undefined)) throw new Error('on and intensity are for a snapshot: an output preset is on until another one, or ""');
  if (isSnapshot && a.on === undefined && a.intensity === undefined) throw new Error('give on, intensity or both');
  if (a.on !== undefined && typeof a.on !== 'boolean') throw new Error('on: true or false');
  if (a.intensity !== undefined && !(typeof a.intensity === 'number' && a.intensity >= 0 && a.intensity <= 1)) throw new Error('intensity: a number from 0 to 1');
  const sent = isSnapshot ? call('POST', 'audio/snapshot', { name: a.snapshot, on: a.on === undefined ? undefined : a.on ? 1 : 0, intensity: a.intensity })
    : call('POST', 'audio/output', { name: [a.output] }); // as a list: an empty name is sent too
  return sent.catch((e) => {
    if (e.message.startsWith('404') && !e.message.includes('"ok"')) throw new Error('404: this game or editor has an older engine without audio/snapshot and audio/output');
    throw e;
  });
}

async function audioMusic(a) {
  const asked = [a.stop === true, a.next === true, !!(a.track || a.section)].filter(Boolean).length;
  if (asked !== 1) throw new Error('give track, section (of the track that plays), next or stop');
  if (a.at !== undefined && !['immediate', 'beat', 'bar'].includes(a.at)) throw new Error('at: immediate, beat or bar');
  if (a.at !== undefined && a.stop === true) throw new Error('stop has no at');
  return call('POST', 'audio/music', { track: a.track, section: a.section, at: a.at, stop: a.stop === true ? 1 : undefined, next: a.next === true ? 1 : undefined }).catch((e) => {
    if (e.message.startsWith('404') && !e.message.includes('"ok"')) throw new Error('404: this game or editor has an older engine without audio/music');
    throw e;
  });
}

// Records what the mixer of the running game does. The file is fetched in pieces and written under build/agent/audio
const oldRecorder = (e) => {
  if (e.message.startsWith('404') && !e.message.includes('"ok"')) throw new Error('404: this game or editor has an older engine without audio/record');
  throw e;
};
async function audioRecord(a) {
  if (!['start', 'stop', 'save', 'summary'].includes(a.action)) throw new Error('action: start, stop, save or summary');
  if (a.maxSeconds !== undefined && !(typeof a.maxSeconds === 'number' && a.maxSeconds >= 10 && a.maxSeconds <= 7200)) throw new Error('maxSeconds: a number from 10 to 7200');
  if (a.action !== 'start' && (a.maxSeconds !== undefined || a.sound !== undefined)) throw new Error('maxSeconds and sound are for start');
  if (a.action === 'start') return call('POST', 'audio/record', { on: 1, maxSeconds: a.maxSeconds, audio: a.sound === true ? 1 : undefined }).catch(oldRecorder);
  if (a.action === 'stop') return call('POST', 'audio/record', { on: 0 }).catch(oldRecorder);
  const now = await call('GET', 'audio/record', {}).catch(oldRecorder);
  if (a.action === 'summary') return now;
  const parts = [];
  let head = '', lost = 0, from = 0;
  const end = Date.now() + 60000; // a recording that goes on is read up to about now
  for (let i = 0; i < 10000 && Date.now() < end; ++i) {
    const piece = JSON.parse(await call('GET', 'audio/record/data', { chunk: from }).catch(oldRecorder));
    head = piece.head;
    if (piece.next === piece.first) break;
    if (piece.first > from) { // those before are gone from the game too; the ones already read still belong to the file
      if (parts.length) lost += piece.first - from;
    }
    const step = piece.next - piece.first;
    parts.push(Buffer.from(piece.data, 'base64'));
    from = piece.next;
    if (JSON.parse(now).on && step <= 1) break;
  }
  if (!parts.length) throw new Error('the recording is still empty');
  const file = join(projectDir, 'build', 'agent', 'audio', safeName(String(a.name || '').replace(/\.mkas$/, ''), 'recording') + '.mkas');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.concat([Buffer.from(head, 'base64'), ...parts]));
  return `${file}\n${now}${lost ? `\n${lost} chunk(s) of a second are missing in between` : ''}\nOpen it in MkAudio (Profiler, Open...).`;
}

// Problems of the events file. MkAudio reads the project's code itself: also names the code plays that no event has, and events nothing plays
function audioProblems(strict) {
  return runTool('MkAudio', ['--check', '--project', projectDir, ...(strict ? ['--strict'] : [])]);
}

const names = (d) => ({ type: 'array', items: { type: 'string' }, description: d + '; left out: as before, []: none' });
const int = (d) => ({ type: 'integer', description: d });
const tool = (name, description, method, path, props = {}) => ({ name, description, method, path, inputSchema: { type: 'object', properties: props } });

const local = (name, description, props, run) => ({ name, description, run, inputSchema: { type: 'object', properties: props } });

export const tools = [
  local('mealkit_project', 'The game project the other tools act on; with path, switch to another project folder (one with mealkit.project) for the rest of the session.',
    { path: str('project folder to switch to') }, project),
  local('mealkit_build', 'Build through the workspace wrapper (mk-build.ps1: header dependency checks; short answer, full log in <build dir>/last_build.log). Default: the current project and its default config.',
    { repo: str('repository name ("MealKit", "MkRender", ...) or folder; default the current project'), config: str('build config, e.g. Editor, Release, Headless') },
    build),
  local('mealkit_tests', 'Run the engine unit tests (mealkit_tests); answers with the failures and the summary only.',
    { only: str('comma-separated areas, e.g. "net,physics"'), config: str('engine build config whose tests to run (default Editor)') }, engineTests),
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
  local('mealkit_effects', 'The project\'s effects and their values (assets/effects/*.fx). mealkit_asset_edit changes them.', {},
    async () => effects()),
  local('mealkit_effect_preview', 'Screenshot of one effect playing in MkFx, saved under <project>/build/agent/; returns the path. Needs a desktop session.',
    { effect: str('effect name (see mealkit_effects)'), frames: int('frames before the shot (default 30, max 600)') }, effectPreview),
  local('mealkit_render', 'Render a scene from a camera (or every line of a shots file) with MkRender to PNGs under <project>/build/agent/render/. Needs a desktop session; no editor needed.',
    { scene: str('scene relative to assets/, e.g. scenes/graybox.scene'), x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' },
      yaw: { type: 'number', description: 'radians' }, pitch: { type: 'number', description: 'radians' },
      lighting: str('pbr, toon or unlit'), name: str('PNG name'),
      shots_file: str('instead of scene: file of "name scene x y z yaw pitch [lighting]" lines, relative to the project') }, render),
  local('mealkit_bake_probes', 'Bake a scene\'s reflection probes with MkRender. WRITES assets/probes/*.mkprobe in the project: only when the user asks. Needs a desktop session.',
    { scene: str('scene relative to assets/') }, (a) => bakeProbes(a.scene)),
  local('mealkit_assets', 'The project\'s text files that mealkit_asset_edit can change: scenes, prefabs, screens, effects, sounds (assets/sounds.events) and tables, with paths relative to assets/.',
    { kind: { type: 'string', enum: Object.keys(assetKinds), description: 'only these' } }, async (a) => listAssets(a.kind)),
  local('mealkit_asset_read', `Read one of the files of mealkit_assets, as it is saved (up to ${mostLines} lines at a time). The first line of the answer is not part of the file: it has the base that mealkit_asset_edit takes.`,
    { file: str('path relative to assets/, e.g. scenes/arena.scene'), from: int('first line, from 1'), lines: int('how many lines') }, async (a) => readAsset(a)),
  local('mealkit_asset_edit', 'Change a scene, prefab, screen, effect, sounds.events or table of the project, or make a new one. The tool the file belongs to (MkRender, MkUI, MkFx, MkAudio, MkEditor) checks the new text first; a mistake it brings in stops the change and is listed with its line. Without write: true this is a PREVIEW: it answers with the difference and warnings and writes nothing. WRITES the project file with write: true; show the user the preview before, unless they asked for the change. mealkit_asset_undo takes it back.',
    { file: str('path relative to assets/'),
      edits: { type: 'array', description: 'parts to replace, in order, each on the result of the one before',
        items: { type: 'object', required: ['old', 'new'], properties: { old: str('text that is in the file exactly once, whole lines are safest'), new: str('what comes in its place'), all: { type: 'boolean', description: 'replace every place old is at' } } } },
      text: str('instead of edits: the whole file. For one that is there already give base too'), base: str('base from mealkit_asset_read: if the file was changed since, nothing happens'),
      write: { type: 'boolean', description: 'write it. Left out: only the preview' } }, editAsset),
  local('mealkit_asset_undo', 'Take back the last change mealkit_asset_edit wrote to a file (again: the one before, up to 20). Not when the file was changed by someone else since. A file the change made is removed.',
    { file: str('path relative to assets/'), preview: { type: 'boolean', description: 'only show what would change' } }, undoAsset),
  local('mealkit_asset_uses', 'Every place in the project that names an asset (model, picture, sound, effect, screen, scene, any file under assets/, or a folder): file, line and what it says there. Scenes, prefabs, tables, screens, effects, sound events, cutscenes, feedback, code and exported models are looked at. Use it before deleting or changing an asset.',
    { asset: str('path relative to assets/, e.g. models/tree.glb, or a folder') }, (a) => runner.references(['--uses', assetName('asset', a.asset)])),
  local('mealkit_asset_rename', 'Rename or move an asset, or a folder of them, and change every place in the project that names it, all or nothing. Without write: true this is a PREVIEW that lists the places and writes nothing. WRITES project files with write: true; show the user the preview before, unless they asked for the change. undo: true takes the newest rename back (up to 20), also a preview without write. Unsaved work in an open editor or tool is not seen: ask the user to save first.',
    { asset: str('path relative to assets/'), to: str('its new path relative to assets/, with the same extension'),
      anyway: { type: 'boolean', description: 'rename although places stay that can\'t be changed here (exported models, files of modules), listed in the preview' },
      undo: { type: 'boolean', description: 'instead of asset and to: take the newest rename back' },
      write: { type: 'boolean', description: 'do it. Left out: only the preview' } }, renameAsset),
  local('mealkit_manager_list', 'Engines, projects and installed tools that MkManager knows.', {}, () => runTool('MkManager', ['--list'])),
  local('mealkit_releases', 'Engine releases in the release index (needs MEALKIT_RELEASE_INDEX). Installs nothing.', {},
    () => runTool('MkManager', ['--releases'])),
  tool('mealkit_ui_screens', 'Open UI screens and their view models, from the running game (or the editor while playing).', 'GET', 'ui/screens'),
  tool('mealkit_ui_values', 'Current view model values of one open UI screen.', 'GET', 'ui/values', { screen: str('screen path from mealkit_ui_screens, e.g. ui/hud.ui') }),
  local('mealkit_audio_state', 'What the sound of the running game (or editor) is doing: voices, buses, music, dialogue lines (with dialogue, speaker and how far the mouth is open), subtitles, the language of the voices, banks in memory (with progress while one loads in the background), and the last sounds it dropped with the reason (cooldown, voice limit, missing clip...). A voice has the clip it plays (synth:<id>: a sound made without a file), how much walls block it, and in scenes with rooms its room and whether it comes through a portal; under spatial, a portal with the same room as a and b does nothing, and roomBoxes, portals and listeners have places (y is up, yaw in radians) for a map. To follow the drops, pass the dropSeq of the last answer as since; a dropSeq smaller than that means the audio was started again: ask once without since. With notices it also tells what sounds and music did: started, ended and why, markers, beats, bars. Pass 0 first, which starts the recording, then the noticeSeq of the last answer; it stops 5 seconds after the last such call. With cpu it measures what the audio thread and the effects of each bus cost: cpu.load is 1 when it is just in time; call it again after a second for real numbers.', {
    cpu: { type: 'boolean', description: 'also measure CPU time' }, since: int('only drops with a higher seq than this'), notices: int('also notices with a higher seq than this; 0 to start') }, async ({ cpu, ...rest }) => {
    if (cpu === true)
      await call('POST', 'audio/profile', { on: 1 }).catch((e) => {
        throw e.message.startsWith('404') && !e.message.includes('"ok"') ? new Error('404: this game or editor has an older engine without audio/profile') : e;
      });
    return call('GET', 'audio/state', rest);
  }),
  local('mealkit_audio_record', 'Record what the sound of the running game (or editor) does over time (voices, buses, music, dropped sounds; 30 times a second), to look at afterwards in MkAudio. start, play the part in question, then stop and save: save writes build/agent/audio/<name>.mkas and answers with its path. summary: how long it is now.',
    { action: { type: 'string', enum: ['start', 'stop', 'save', 'summary'], description: 'what to do' }, maxSeconds: { type: 'number', description: 'with start: keep only the last seconds, 10 to 7200 (default 1800)' },
      sound: { type: 'boolean', description: 'with start: also the sound itself, the last 120 seconds' }, name: str('with save: file name') }, audioRecord),
  local('mealkit_audio_play', 'Play a sound event of assets/sounds.events in the running game (or editor), at the listener. 404: no such event in the saved file, no such state, or, with line, an engine without dialogue lines.',
    { event: str('event name'), param: str('the event\'s parameter, e.g. speed'), value: { type: ['number', 'string'], description: 'value of param: a number or one of its state names' },
      params: { type: 'object', additionalProperties: { type: ['number', 'string'] }, description: 'several parameters at once, e.g. {"surface": "wood", "speed": 3}' },
      line: { type: 'boolean', description: 'say it as a dialogue line: it waits for the line playing now. event may then also be the name of a dialogue; its line is picked by params, e.g. {"speaker": "guard", "health": 0.2}' } }, audioPlay),
  local('mealkit_audio_preview', 'Hear an unsaved assets/sounds.events in the running game (or editor): the whole file as text. Nothing is written, and errors in it change nothing (400). It stays until end, until the file on disk changes, or until another tool previews (409). Then try events with mealkit_audio_play.',
    { text: str('the whole events file, not a part of it'), end: { type: 'boolean', description: 'go back to the file on disk' },
      muteEvents: names('events not heard'), soloEvents: names('only these events are heard'), muteBuses: names('buses not heard'), soloBuses: names('only these buses are heard') }, audioPreview),
  local('mealkit_audio_mix', 'Turn a snapshot of assets/sounds.events on or off in the running game (or editor), or choose the output preset (headphones, TV, night). Nothing is written, and the game may set them again itself. mealkit_audio_state lists both under snapshots: output presets have "output":true. 404: none of that name in the saved file.',
    { snapshot: str('snapshot name'), on: { type: 'boolean', description: 'turn the snapshot on or off' }, intensity: { type: 'number', description: 'how much of the snapshot is heard, 0 to 1' },
      output: str('instead of snapshot: the output preset, "" for none') }, audioMix),
  local('mealkit_audio_music', 'Play music of assets/sounds.events in the running game (or editor): a track or playlist, a section of the track that plays, the next track of the playlist, or stop. Nothing is written, and the game may choose something else itself. mealkit_audio_state shows track, section and what comes next under music. 404: no such track or section in the saved file.',
    { track: str('track or playlist name'), section: str('section of the track that plays'), at: { type: 'string', enum: ['immediate', 'beat', 'bar'], description: 'when; left out: a track where it says itself, else the next bar' },
      next: { type: 'boolean', description: 'the next track of the playlist' }, stop: { type: 'boolean', description: 'stop the music' } }, audioMusic),
  local('mealkit_audio_recordings', 'Voice recordings the project still needs (MkAudio): files missing in a language, and placeholders made by text-to-speech. Languages are the folders of assets/voices/. No editor needed; writes nothing.',
    { project: str('project folder (default: the current project)'), language: str('only this language, e.g. en') }, audioRecordings),
  local('mealkit_check_audio', 'Compare each sound event\'s rendered loudness with the project\'s golden files (MkAudio). Writes nothing to the project. With problems or strict it lists the mistakes in assets/sounds.events instead: missing clips, names the code plays that no event has, events nothing plays, and more.',
    { event: str('only this event'), problems: { type: 'boolean', description: 'list problems of the events file instead' }, strict: { type: 'boolean', description: 'as problems, and a warning fails too' } },
    (a) => {
      if ((a.problems === true || a.strict === true) && a.event) throw new Error('problems are for the whole file: leave event out');
      return a.problems === true || a.strict === true ? audioProblems(a.strict === true) : audioGolden(a.event);
    }),
];

// The version line of the manifest beside this file is the one place that has it
function version() {
  try { return /^version\s+(\S+)/m.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'mealkit-tool.txt'), 'utf8'))?.[1] || '0'; } catch { return '0'; }
}

export async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mealkit', version: version() } };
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

// Started as a program, not imported by the tests. Compared as real paths: the module's URL is percent-encoded (spaces, Korean), has
// another shape on Windows and has symbolic links resolved
function isMain() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isMain()) {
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
