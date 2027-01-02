#!/usr/bin/env node
// MealKit MCP bridge: a stdio MCP server (JSON-RPC 2.0, newline-delimited) that forwards tool calls to the running editor's live
// service agent/ (docs/DECISIONS.md 2026-12-10). Reads, runs and sets tuning in memory (never saves). No dependencies (Node 18+).
// Project files are changed only by the suite tools' --write, after their checks, and --undo-write takes it back (docs/DECISIONS.md 2026-12-25).
// Check tools run the command lines of MkQA, MkRender, MkAudio, MkFx and MkManager (built or installed next to this folder, or under MEALKIT_TOOLS);
// no editor needed. process.mjs runs them, picture.mjs makes images for answers, docs.mjs searches the manual and the engine's API.txt files.
// Project folder: --project <dir> or MEALKIT_PROJECT. The editor writes <project>/build/live/editor-<pid>.json while it runs.
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { docPages, findPage, readPage, searchDocs } from './docs.mjs';
import { isWholePng, pictureContent } from './picture.mjs';
import { currentCall, duringCall, patience, progressOf, runProgram, throwIfCancelled, uncancellable } from './process.mjs';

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
  const limit = AbortSignal.timeout(10000), cancel = currentCall()?.signal;
  const r = await fetch(url, {
    method,
    headers: method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
    body: method === 'POST' ? q : undefined,
    signal: cancel ? AbortSignal.any([limit, cancel]) : limit,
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

// Runs one suite tool and returns { code, output }; tests replace runner.run. options: timeout in ms, and job for one that ends what it started
// itself when the call is cancelled
export const runner = {
  run(name, args, options = {}) {
    const exe = findTool(name);
    if (!exe) return Promise.reject(new Error(`${name} is not here: install it with MkManager, or build it in ${join(toolsDir, name)}`));
    return runProgram(exe, args, { cwd: dirname(exe), timeout: 600000, ...options });
  },
};

// The workspace around this folder (tools/MealKit-MCP): the build wrapper and the engine live there
const workspaceDir = process.env.MEALKIT_WORKSPACE || resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const engineDir = process.env.MEALKIT_ENGINE || join(workspaceDir, 'MealKit');
const hostOs = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux';

// Runs any command; returns { code, output }. Tests replace runner.command.
runner.command = (file, args, cwd, timeout) => runProgram(file, args, { cwd, timeout });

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
async function runTool(name, args, options) {
  const { code, output } = await runner.run(name, args, options);
  if (code !== 0) throw new Error(output || `${name} exited with ${code}`);
  return output;
}

function filesUnder(dir, wanted) {
  try {
    return readdirSync(dir, { recursive: true }).map(String).filter(wanted).sort().map((n) => join(dir, n));
  } catch { return []; }
}

function insideAssets(file, folder = 'assets') {
  const assets = join(projectDir, folder);
  const path = resolve(assets, file);
  const rel = relative(assets, path);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`file must be inside the project's ${folder} folder`);
  return path;
}

// ---------------------------------------------------------------- Project files: read here, written by the tool each kind belongs to

const assetKinds = {
  scenes: { ends: '.scene', tool: 'MkRender' }, prefabs: { ends: '.prefab', tool: 'MkRender' }, screens: { ends: '.ui', tool: 'MkUI' },
  effects: { ends: '.fx', tool: 'MkFx' }, sounds: { ends: 'sounds.events', tool: 'MkAudio' }, tables: { ends: '.table', tool: 'MkEditor' },
  scenarios: { ends: '.scenario', tool: 'MkQA', folder: 'tests' }, // not under assets: their paths here start with tests/
};
const kindOf = (name) => Object.values(assetKinds).find((k) => name.endsWith(k.ends) && name.startsWith(k.folder ? k.folder + '/' : ''));
const slashes = (path) => path.replaceAll('\\', '/');

// file (under assets, or tests/<name>.scenario) as { file, path, tool, arg }: only the kinds a tool writes. shown is for messages, arg for the tool
function assetOf(file) {
  if (typeof file !== 'string' || !file) throw new Error('give file, relative to assets/ (see mealkit_assets)');
  const folder = file.endsWith(assetKinds.scenarios.ends) ? 'tests' : 'assets';
  const given = slashes(file);
  if (folder === 'tests' && !given.startsWith('tests/')) throw new Error(`${file}: scenarios are in the tests folder: give tests/<name>.scenario`);
  const path = insideAssets(folder === 'tests' ? given.slice(6) : file, folder);
  const arg = slashes(relative(join(projectDir, folder), path));
  const name = folder === 'tests' ? `tests/${arg}` : arg;
  const kind = kindOf(name);
  if (!kind) throw new Error(`${name}: these tools are for ${Object.values(assetKinds).map((k) => k.ends).join(', ')} files`);
  return { file: name, shown: folder === 'tests' ? name : `assets/${name}`, path, tool: kind.tool, arg };
}

// As the tools compare texts: \n line ends, no BOM. null: the file isn't there
function assetText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n') : null;
}
const stamp = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

function listAssets(kind) {
  if (kind !== undefined && !assetKinds[kind]) throw new Error(`kind: ${Object.keys(assetKinds).join(', ')}`);
  const lines = [];
  const kinds = kind ? [assetKinds[kind]] : Object.values(assetKinds);
  for (const folder of ['assets', 'tests']) {
    const ends = kinds.filter((k) => (k.folder || 'assets') === folder).map((k) => k.ends);
    const under = join(projectDir, folder);
    if (ends.length) for (const f of filesUnder(under, (n) => ends.some((e) => n.endsWith(e)))) lines.push(`${folder === 'tests' ? 'tests/' : ''}${slashes(relative(under, f))} (${statSync(f).size} bytes)`);
  }
  return lines.join('\n') || `none in ${projectDir}`;
}

const mostLines = 2000;
function readAsset(a) {
  const { shown: file, path } = assetOf(a.file);
  const text = assetText(path);
  if (text === null) throw new Error(`no file ${file}`);
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const whole = (v, name, or) => {
    if (v === undefined) return or;
    if (!Number.isInteger(v) || v < 1) throw new Error(`${name}: a whole number from 1`);
    return v;
  };
  const from = whole(a.from, 'from', 1), count = Math.min(whole(a.lines, 'lines', mostLines), mostLines);
  const shown = lines.slice(from - 1, from - 1 + count);
  return `${file}, base ${stamp(text)}, ${shown.length ? `lines ${from} to ${from + shown.length - 1}` : 'no lines'} of ${lines.length}\n${shown.join('\n')}`;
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

// Where the engine of the project may be: its engine line, else the folders above it, else the workspace's
function engineFolders() {
  const line = /^\s*engine\s+(.+?)\s*$/m.exec(assetText(join(projectDir, 'mealkit.project')) || '')?.[1];
  const engines = [];
  if (line) engines.push(resolve(projectDir, line));
  else for (let up = projectDir; ; up = dirname(up)) {
    engines.push(up);
    if (up === dirname(up)) { engines.push(engineDir); break; }
  }
  return engines;
}
function findEditorProgram() {
  const name = 'MkEditor' + (process.platform === 'win32' ? '.exe' : '');
  return engineFolders().map((e) => join(e, 'build', hostOs, 'Editor', 'bin', name)).find(existsSync) || null;
}

// The manual beside this folder or in the workspace, else the copy a download has; the code index of the project's engine
const here = dirname(fileURLToPath(import.meta.url));
function docs() {
  const manual = [process.env.MEALKIT_DOCS, join(workspaceDir, 'MealKit-Docs'), join(toolsDir, 'MealKit-Docs'), join(here, 'docs')].find((d) => d && existsSync(join(d, 'manual')));
  return docPages({ manual: manual || null, engine: engineFolders().find((e) => existsSync(join(e, 'engine', 'core'))) || null, project: projectDir });
}
const noDocs = 'neither the manual (MEALKIT_DOCS, or a MealKit-Docs folder in the workspace) nor the engine\'s API.txt files are here';

async function docsSearch(a) {
  const pages = docs();
  if (!pages.length) throw new Error(noDocs);
  const r = searchDocs(pages, a.query, a.in, Math.min(Math.max(a.limit ?? 8, 1), 50));
  return r.found ? `${r.text}\nmealkit_docs_read reads a page, or one section of it.` : `nothing about "${a.query}" in ${pages.length} pages: try other or fewer words`;
}
async function docsRead(a) {
  const pages = docs();
  if (a.page === undefined) return pages.map((p) => `${p.uri}: ${p.title}`).join('\n') || noDocs;
  const page = findPage(pages, a.page);
  if (!page) throw new Error(`no page ${a.page}: leave page out for the list`);
  if (a.from !== undefined && a.from < 1) throw new Error('from: a whole number from 1');
  return readPage(page, a);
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

// A preview can be cancelled, a write goes on to its end
const changing = (writes, run) => (writes ? uncancellable(run) : run());

async function editAsset(a) {
  const { file, shown, path, tool, arg } = assetOf(a.file);
  if ((a.text === undefined) === (a.edits === undefined)) throw new Error('give edits, or text (the whole file)');
  if (a.text !== undefined && typeof a.text !== 'string') throw new Error('text: the whole new file as text');
  const before = assetText(path);
  if (before === null && a.edits !== undefined) throw new Error(`no file ${shown}: give text to make it`);
  if (before !== null) {
    if (a.base !== undefined && a.base !== stamp(before)) throw new Error(`${shown} was changed since base ${a.base}: read it again`);
    if (a.text !== undefined && a.base === undefined) throw new Error(`${shown} is there already: give base, from mealkit_asset_read, to replace all of it`);
  } else if (a.base !== undefined) throw new Error(`no file ${shown} (anymore)`);
  const next = a.edits !== undefined ? applyEdits(before, a.edits) : a.text.replaceAll('\r\n', '\n');

  const temp = mkdtempSync(join(tmpdir(), 'mkmcp-write-'));
  try {
    const from = join(temp, 'new.txt'), base = join(temp, 'base.txt');
    writeFileSync(from, next);
    const args = ['--write', arg, '--from', from, '--project', projectDir];
    if (before !== null) {
      writeFileSync(base, before);
      args.push('--base', base);
    }
    if (a.write !== true) args.push('--dry-run');
    const { code, output } = await changing(a.write === true, () => runner.write(tool, file, args));
    if (code !== 0) throw new Error(output || `${tool} exited with ${code}`);
    return a.write === true ? `${output}\nbase ${stamp(next)}` : `${output}\nNothing is written yet. The same call with write: true writes it.`;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function undoAsset(a) {
  const { file, tool, arg } = assetOf(a.file);
  const { code, output } = await changing(a.preview !== true, () => runner.write(tool, file, ['--undo-write', arg, '--project', projectDir, ...(a.preview === true ? ['--dry-run'] : [])]));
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
    const output = await changing(a.write === true, () => runner.references(['--undo-rename', ...(a.write === true ? [] : ['--dry-run'])]));
    return a.write === true ? output : `${output}\nNothing is written yet. The same call with write: true does it.`;
  }
  const args = ['--rename-asset', assetName('asset', a.asset), '--to', assetName('to', a.to)];
  if (a.anyway === true) args.push('--anyway');
  if (a.write !== true) args.push('--dry-run');
  const output = await changing(a.write === true, () => runner.references(args));
  return a.write === true ? output : `${output}\nNothing is written yet. The same call with write: true renames it.`;
}

// Drafts of the game's text in other languages: the engine's tools/translate.ps1 says what needs one, checks and writes it (a reviewed line
// is never overwritten). Nothing is sent anywhere: the agent that calls these is the translator
async function translate(command, args = []) {
  const script = [...engineFolders(), engineDir].map((e) => join(e, 'tools', 'translate.ps1')).find(existsSync);
  if (!script) throw new Error('the engine of this project has no tools/translate.ps1: upgrade the engine');
  const windows = process.platform === 'win32';
  const r = await runner.command(windows ? 'powershell' : 'pwsh',
    ['-NoProfile', ...(windows ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', script, command, '-Project', projectDir, ...args], projectDir, 600000);
  if (r.code !== 0 && !(command === 'write' && r.code === 1)) throw new Error(r.output || `translate.ps1 exited with ${r.code}`);
  return r.output;
}
const translationJson = (output) => JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
const languageCode = (value) => {
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value)) throw new Error('language: a code such as ja, zh-Hans or pt-BR');
  return value;
};

async function translationStatus(a) {
  return translate('status', a.languages ? ['-Languages', a.languages] : []);
}

async function translationTodo(a) {
  const language = languageCode(a.language);
  const todo = translationJson(await translate('todo', ['-Language', language]));
  const most = Math.min(Math.max(a.limit ?? 100, 1), 500);
  const more = todo.items.length - most;
  todo.items = todo.items.slice(0, most);
  return JSON.stringify(todo, null, 1) + (more > 0 ? `
${more} more line(s): write these, then ask again.` : '');
}

// What the screens do with the new text, when MkUI is here: the lines of --layout-check about texts that don't fit
async function textsThatDontFit(language) {
  if (!findTool('MkUI')) return 'Whether the text fits the screens wasn\'t checked (MkUI isn\'t installed).';
  const { output } = await runner.run('MkUI', ['--layout-check', '--game-lang', language, '--project', projectDir]);
  const found = [];
  let screen = '';
  for (const line of output.split(/\r?\n/)) {
    screen = /^LAYOUT (?:ok|FAIL) (.+?): \d+ view/.exec(line)?.[1] ?? screen;
    if (/: (the text is cut|runs over the edge of the screen)/.test(line)) found.push(`${screen} ${line.trim()}`);
  }
  if (found.length) return `Text that doesn't fit (shorten it and write again):\n${found.join('\n')}`;
  return /^LAYOUT (PASS|FAIL)/m.test(output) ? 'MkUI found no cut text on the screens.' : `MkUI couldn't check the screens: ${output.slice(0, 300)}`;
}

// Undo of mealkit_translation_write, newest first: what the two files of the language were before, kept under build/
const translationFiles = (language) => [join('assets', 'strings', `${language}.txt`), join('art', 'translations', `${language}.txt`)];
const undoFile = (language) => join(projectDir, 'build', 'agent', `translation-undo-${language}.json`);
const readOrNull = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
const undoStack = (language) => JSON.parse(readOrNull(undoFile(language)) || '[]');
function saveUndoStack(language, stack) {
  mkdirSync(dirname(undoFile(language)), { recursive: true });
  writeFileSync(undoFile(language), JSON.stringify(stack.slice(-20)));
}

function undoTranslation(language, write) {
  const stack = undoStack(language);
  const last = stack.pop();
  if (!last) throw new Error(`no translation write of ${language} to take back`);
  const changed = translationFiles(language).filter((f, i) => readOrNull(join(projectDir, f)) !== last.after[i]);
  if (changed.length) throw new Error(`${changed.join(', ')}: changed since that write (edited or reviewed), so it stays as it is`);
  if (!write) return `takes the last write of ${language} back (${translationFiles(language).join(', ')}). The same call with write: true does it.`;
  for (const [i, f] of translationFiles(language).entries()) {
    const path = join(projectDir, f);
    if (last.before[i] === null) rmSync(path, { force: true });
    else writeFileSync(path, last.before[i]);
  }
  saveUndoStack(language, stack);
  return `the last write of ${language} is taken back`;
}

async function translationWrite(a) {
  const language = languageCode(a.language);
  if (a.undo === true) {
    if (a.lines !== undefined) throw new Error('undo takes the newest write back: leave lines out');
    return changing(a.write === true, async () => undoTranslation(language, a.write === true));
  }
  if (!a.lines || !Object.keys(a.lines).length) throw new Error('lines: {"key": "translated text", ...}, the keys of mealkit_translation_todo');
  return changing(a.write === true, async () => {
    const temp = mkdtempSync(join(tmpdir(), 'mkmcp-translate-'));
    try {
      const from = join(temp, 'lines.json');
      writeFileSync(from, JSON.stringify(a.lines));
      const read = () => translationFiles(language).map((f) => readOrNull(join(projectDir, f)));
      const before = read();
      const r = translationJson(await translate('write', ['-Language', language, '-From', from, '-Json', ...(a.write === true ? [] : ['-DryRun'])]));
      const named = (list) => list.map((e) => `  ${e.key}: ${e.message}`).join('\n');
      const out = [`${language}: ${r.written.length} line(s) ${a.write === true ? 'written as drafts' : 'would be written as drafts'}`];
      if (r.suggested.length) out.push(`${r.suggested.length} reviewed line(s) keep their text, the new one is their suggestion: ${r.suggested.join(', ')}`);
      if (r.refused.length) out.push(`refused:\n${named(r.refused)}`);
      if (r.warnings.length) out.push(`warnings:\n${named(r.warnings)}`);
      if (a.write !== true) out.push('Nothing is written yet. The same call with write: true writes it.');
      else {
        const after = read();
        if (after.some((t, i) => t !== before[i])) saveUndoStack(language, [...undoStack(language), { before, after }]);
        if (r.written.length) out.push(await textsThatDontFit(language));
        out.push('A person reviews the drafts and marks them (tools/translate.ps1 approve), or edits them by hand.');
      }
      return out.join('\n');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

// One check command (MkRender --check-scene / --check-terrain, MkFx --check) over one asset file, or every one of the project
async function checkFiles(tool, flag, folder, wanted, file) {
  const assets = join(projectDir, 'assets');
  let files = filesUnder(join(assets, folder), wanted);
  if (file) files = [insideAssets(file)];
  if (!files.length) return `nothing to check under ${join(assets, folder)}`;
  const lines = [];
  let failed = false;
  for (const [i, path] of files.entries()) {
    throwIfCancelled();
    currentCall()?.progress?.(i / files.length, `${i} of ${files.length} files`);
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

// An answer with pictures: their paths in the text, the first ones as images. image false: only the paths
const mostPictures = 6;
function withPictures(text, paths, image) {
  if (image === false) return text;
  const lines = [text], content = [];
  for (const path of paths.slice(0, mostPictures)) {
    const picture = pictureContent(path);
    if (picture.content) content.push(picture.content);
    if (picture.note) lines.push(`${path}: ${picture.note}`);
  }
  if (paths.length > mostPictures) lines.push(`${paths.length - mostPictures} more picture(s) are only in their files`);
  return [{ type: 'text', text: lines.join('\n') }, ...content];
}

// The editor or game writes the picture after its next frame
export const captureWait = { most: 3000, every: 50 };
async function capture(a) {
  const stampOf = (path) => { try { const s = statSync(path); return `${s.mtimeMs} ${s.size}`; } catch { return ''; } };
  const before = stampOf(join(projectDir, 'build', 'agent', `${a.name || 'capture'}.png`));
  const answer = await call('POST', 'capture', { name: a.name });
  let path;
  try { path = JSON.parse(answer).path; } catch { /* an older one */ }
  if (a.image === false || typeof path !== 'string') return answer;
  for (const end = Date.now() + captureWait.most; Date.now() < end; await new Promise((r) => setTimeout(r, captureWait.every))) {
    throwIfCancelled();
    if (!stampOf(path) || stampOf(path) === before) continue;
    try { if (isWholePng(readFileSync(path))) return withPictures(path, [path]); } catch { /* being written */ }
  }
  return `${answer}\nNo picture after ${captureWait.most / 1000} seconds: is the window minimized?`;
}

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
  const pictures = (assetText(shots) || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => join(out, `${l.split(/\s+/)[0]}.png`));
  for (const old of pictures) rmSync(old, { force: true });
  const output = await runTool('MkRender', ['--project', projectDir, '--render-golden', shots, out]);
  return withPictures(output, pictures.filter(existsSync), a.image);
}

// MkRender --bake-probes: writes assets/probes/*.mkprobe (MkRender does not save the scene)
async function bakeProbes(scene) {
  if (!scene) throw new Error('give scene');
  const file = relative(join(projectDir, 'assets'), insideAssets(scene)).replaceAll('\\', '/');
  const probes = join(projectDir, 'assets', 'probes');
  const started = Date.now() - 1000;
  const output = await uncancellable(() => runTool('MkRender', ['--project', projectDir, '--file', file, '--bake-probes', '--frames', '600']));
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
  return withPictures(png, [png], a.image);
}

// ---------------------------------------------------------------- MkQA: tests, reports and replays

// These came with the version that writes scenarios. An older one would open its window instead
function needsNewQa() {
  const exe = findTool('MkQA');
  if (exe && !/^writes\s.*\.scenario\b/m.test(assetText(join(dirname(exe), 'mealkit-tool.txt')) || '')) throw new Error('this MkQA is too old for that: update it with MkManager (0.9 or newer)');
}
const qaProject = () => ['--project', projectDir];

async function qaTests(a) {
  const args = ['--run-tests', ...qaProject()];
  const list = (name, flag, ok) => {
    if (a[name] === undefined) return;
    if (!a[name].length || !a[name].every(ok)) throw new Error(`${name}: give a list like ${name === 'test' ? '["push"]' : name === 'tags' ? '["smoke", "-slow"]' : '[0, 80]'}`);
    args.push(flag, a[name].join(','));
  };
  const word = (v) => typeof v === 'string' && v.trim() !== '' && !v.includes(',');
  const number = (most) => (v) => typeof v === 'number' && v >= 0 && v <= most;
  const network = ['clients', 'lag', 'jitter', 'loss'].some((k) => a[k] !== undefined);
  if (a.mp_test === false && network) throw new Error('clients, lag, jitter and loss are for mp_test');
  if (a.mp_test === true || network) args.push('--mp-test');
  list('test', '--test', word);
  list('tags', '--tag', word);
  if (a.suite) args.push('--suite', a.suite);
  list('clients', '--clients', (v) => Number.isInteger(v) && v >= 1 && v <= 7);
  list('lag', '--lag', number(2000));
  list('jitter', '--jitter', number(2000));
  list('loss', '--loss', number(100));
  for (const [name, flag, least] of [['random', '--random', 1], ['players', '--players', 1], ['seed', '--seed', 0], ['ticks', '--ticks', 1], ['repeat', '--repeat', 1], ['retry', '--retry', 0]]) {
    if (a[name] === undefined) continue;
    if (a[name] < least) throw new Error(`${name}: a whole number from ${least}`);
    args.push(flag, String(a[name]));
  }
  if (a.scene) args.push('--scene', a.scene);
  return runTool('MkQA', args, { job: true, timeout: 2 * 3600000 }); // each test has its own limit
}

// Every file of the project, each through the tool it belongs to
async function checkProject(a) {
  const exe = findTool('MkQA');
  if (exe && !/^checks\s+1\s*$/m.test(assetText(join(dirname(exe), 'mealkit-tool.txt')) || '')) throw new Error('this MkQA is too old for that: update it with MkManager (0.11 or newer)');
  const { code, output } = await runner.run('MkQA', [a.all === true ? '--check-all' : '--check', ...qaProject()]);
  if (code !== 0 && !/^CHECKED /m.test(output)) throw new Error(output || `MkQA exited with ${code}`);
  return output;
}

// One report: what MkQA says about it, the end of its log and its screenshot
async function qaReport(a) {
  const folder = join(projectDir, 'build', 'agent', 'qa', safeName(a.report, 'report'));
  rmSync(folder, { recursive: true, force: true });
  const output = await runTool('MkQA', ['--show', a.report, ...qaProject(), '--files', folder]);
  const lines = output.split('\n').filter((l) => !l.startsWith('wrote: '));
  const parts = ['screenshot.png', 'log.txt', 'replay.rec'].map((n) => join(folder, n)).filter(existsSync);
  if (parts.length) lines.push(`its files: ${parts.join(', ')}`);
  const log = assetText(join(folder, 'log.txt'))?.trimEnd().split('\n') || [];
  const most = Math.min(Math.max(a.log ?? 40, 0), 500);
  if (log.length && most) lines.push(`log, the last ${Math.min(most, log.length)} of ${log.length} lines:`, ...log.slice(-most));
  return withPictures(lines.join('\n'), parts.filter((p) => p.endsWith('.png')), a.image);
}

const mostFields = 200;
async function scenarioFields(a) {
  needsNewQa();
  const args = ['--fields', ...qaProject()];
  if (a.file) args.push('--file', assetOf(a.file).path);
  if (a.scene) args.push('--scene', a.scene);
  if (a.seed !== undefined) args.push('--seed', String(a.seed));
  if (a.tick !== undefined) args.push('--tick', String(a.tick));
  const lines = (await runTool('MkQA', args)).split('\n');
  const words = String(a.search || '').toLowerCase().split(/\s+/).filter(Boolean);
  const head = lines.filter((l) => !l.includes(' = '));
  const all = lines.filter((l) => l.includes(' = '));
  const fields = all.filter((l) => words.every((w) => l.toLowerCase().includes(w)));
  const note = fields.length > mostFields ? `the first ${mostFields} of ${fields.length} fields: narrow them with search` : `${fields.length} of ${all.length} fields`;
  return [...head, note, ...fields.slice(0, mostFields)].join('\n');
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
const yes = (d) => ({ type: 'boolean', description: d });
const some = (type, d) => ({ type: 'array', items: { type }, description: d });
const image = yes('false: only the path, without the picture');

// What a call does, for the program that asks the user (MCP tool annotations)
const reads = { readOnlyHint: true, openWorldHint: false };                         // changes nothing
const runs = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }; // starts or steers something, writes only under build/ or a new file
const changes = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }; // project files, or edits the user hasn't saved

// props whose key ends with ! have to be given
function schema(props) {
  const names = Object.keys(props);
  const required = names.filter((n) => n.endsWith('!')).map((n) => n.slice(0, -1));
  return { type: 'object', properties: Object.fromEntries(names.map((n) => [n.replace(/!$/, ''), props[n]])), ...(required.length ? { required } : {}) };
}
const tool = (annotations, name, description, method, path, props = {}) => ({ name, description, method, path, annotations, inputSchema: schema(props) });
const local = (annotations, name, description, props, run) => ({ name, description, run, annotations, inputSchema: schema(props) });

const isType = {
  string: (v) => typeof v === 'string', number: (v) => typeof v === 'number', integer: Number.isInteger, boolean: (v) => typeof v === 'boolean',
  array: Array.isArray, object: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
};
// What is wrong with the arguments, "" when nothing is. The names it has are in the answer, so that the next call is right
function badArguments({ inputSchema: { properties, required = [] } }, args) {
  const missing = required.filter((n) => args[n] === undefined || args[n] === '');
  if (missing.length) return `${missing.join(', ')}: missing. ${missing.map((n) => `${n}: ${properties[n].description || properties[n].type}`).join('. ')}`;
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const wanted = properties[name];
    if (!wanted) return `no argument "${name}", it has: ${Object.keys(properties).join(', ') || 'none'}`;
    const types = [wanted.type].flat();
    if (!types.some((t) => isType[t](value))) return `${name}: give ${types.join(' or ')}`;
    if (wanted.enum && !wanted.enum.includes(value)) return `${name}: ${wanted.enum.join(', ')}`;
  }
  return '';
}

export const tools = [
  local(runs, 'mealkit_project', 'The game project the other tools act on; with path, switch to another project folder (one with mealkit.project) for the rest of the session.',
    { path: str('project folder to switch to') }, project),
  local(runs, 'mealkit_build', 'Build through the workspace wrapper (mk-build.ps1: header dependency checks; short answer, full log in <build dir>/last_build.log). Default: the current project and its default config.',
    { repo: str('repository name ("MealKit", "MkRender", ...) or folder; default the current project'), config: str('build config, e.g. Editor, Release, Headless') },
    build),
  local(runs, 'mealkit_tests', 'Run the engine unit tests (mealkit_tests); answers with the failures and the summary only.',
    { only: str('comma-separated areas, e.g. "net,physics"'), config: str('engine build config whose tests to run (default Editor)') }, engineTests),
  tool(reads, 'mealkit_state', 'Editor mode (edit/play), open scene, players, simulation timeline (paused, tick).', 'GET', 'state'),
  tool(reads, 'mealkit_scene_objects', 'Objects of the open scene (id, name, type, position, model).', 'GET', 'scene',
    { type: str('only this object kind'), limit: int('max objects (default 500)') }),
  tool(reads, 'mealkit_world_state', 'WorldState fields of the running game as path -> text. Optional path narrows to one field or subtree (e.g. players[0].health). Only while playing.', 'GET', 'world',
    { path: str('field path, e.g. match.timer') }),
  tool(reads, 'mealkit_tuning', 'Tuning values as path -> text (game.tuning, or view.tuning with file=view).', 'GET', 'tuning', { path: str('field path'), file: str('"game" (default) or "view"') }),
  tool(changes, 'mealkit_tuning_set', 'Set one tuning value in the editor (in memory: marked as changed, undoable, applied to the running game, NOT saved; the user saves or reverts).', 'POST', 'tuning/set',
    { 'path!': str('field path, e.g. move.speed'), 'value!': { type: ['string', 'number', 'boolean'], description: 'value text' }, file: str('"game" (default) or "view"') }),
  tool(changes, 'mealkit_tuning_revert', 'Undo all unsaved tuning changes (back to the file).', 'POST', 'tuning/revert', { file: str('"game" (default) or "view"') }),
  tool(reads, 'mealkit_perf', 'Latest performance batch: fps, frame ms, p99, sim ms per tick, draw calls.', 'GET', 'perf'),
  tool(reads, 'mealkit_log', 'Recent log lines of the editor.', 'GET', 'log', { lines: int('how many (default 100, max 500)'), level: str('"warn" for warnings and errors only') }),
  tool(reads, 'mealkit_commands', 'List the dev commands of a running game exe (the same table the in-game console, F2, uses).', 'GET', 'commands'),
  tool(changes, 'mealkit_command', 'Run one dev command line in a running game exe, e.g. "state flow.phase" or "tuning.set move.speed 9" (JSON result; see mealkit_commands).', 'POST', 'command',
    { 'line!': str('command and arguments') }),
  tool(runs, 'mealkit_play', 'Start playing the open scene in the editor.', 'POST', 'play'),
  tool(runs, 'mealkit_stop', 'Stop playing.', 'POST', 'stop'),
  tool(runs, 'mealkit_pause', 'Pause the simulation.', 'POST', 'pause'),
  tool(runs, 'mealkit_resume', 'Resume the simulation.', 'POST', 'resume'),
  tool(runs, 'mealkit_step', 'Advance one tick while paused.', 'POST', 'step'),
  local(runs, 'mealkit_capture', 'A picture of what the editor or the running game shows now, also saved as <project>/build/agent/<name>.png.',
    { name: str('file name without extension (letters, digits, _ and -)'), image }, capture),
  local(reads, 'mealkit_docs_search', 'Search the MealKit manual (how things are done, file formats, settings, command lines) and the engine\'s code index (API.txt: every public declaration with its header and line). Use it before writing game code or a file format you haven\'t seen, instead of guessing names.',
    { 'query!': str('words to look for, e.g. "respawn event" or "applyImpulse"'), in: { type: 'string', enum: ['manual', 'api'], description: 'only there (default: both)' }, limit: int('places of each to answer with (default 8, most 50)') }, docsSearch),
  local(reads, 'mealkit_docs_read', 'Read a page of the manual or of the code index, whole, one section of it, or from a line on. Without page: the list of all pages.',
    { page: str('from mealkit_docs_search, e.g. mealkit://manual/manual/ui or api/net'), section: str('only the section with this heading'), from: int('first line, from 1') }, docsRead),
  local(reads, 'mealkit_qa_reports', 'Bug reports, crash reports and replays of the project\'s game (MkQA). No editor needed.', {},
    () => runTool('MkQA', ['--list', ...qaProject()])),
  local(runs, 'mealkit_qa_report', 'One bug report, crash report or replay of mealkit_qa_reports: its values, a crash with its call stack, the end of the log, and the screenshot. Its files are unpacked under <project>/build/agent/qa/.',
    { 'report!': str('name from mealkit_qa_reports, or the path of a report .zip or a recording .rec'), log: int('lines of the log (default 40, most 500, 0 for none)'), image }, qaReport),
  local(runs, 'mealkit_qa_open', 'Open a report or replay in MkEditor for the user: it plays the recording up to the tick of the report and pauses there. Needs a desktop session. When it is open, mealkit_world_state, mealkit_step and mealkit_capture look at it.',
    { 'report!': str('name from mealkit_qa_reports, or the path of a report .zip or a recording .rec') },
    (a) => (needsNewQa(), runTool('MkQA', ['--open', a.report, ...qaProject()]))),
  local(runs, 'mealkit_qa_make_scenario', 'Make a test of a report or replay: tests/<kind>_<name>.scenario with its recording and one check per top-level state value at its last tick. WRITES these two new files. Keep the checks that show the bug and put the right values there (mealkit_asset_edit), so that it fails until the bug is fixed.',
    { 'report!': str('name from mealkit_qa_reports, or the path of a report .zip or a recording .rec') },
    (a) => uncancellable(() => runTool('MkQA', ['--make-scenario', a.report, ...qaProject()]))),
  local(runs, 'mealkit_scenario_fields', 'The state fields a scenario test can check, with their values after a tick, from the game itself (needs its headless Release build, which may be older than the source). Use it to write the "tick <n> <field> <op> <value>" lines of a tests/<name>.scenario, which mealkit_asset_edit makes and mealkit_qa_tests runs; mealkit_docs_search "scenario tests" has the format. Up to 200 fields.',
    { file: str('a scenario, tests/<name>.scenario: its scene, seed and recording are used'), scene: str('instead: scene relative to assets/ (the solo bot plays)'), seed: int('seed of the world'),
      tick: { type: ['integer', 'string'], description: 'tick, or seconds as "2.5s" (default 1)' }, search: str('only fields whose name or value has these words') }, scenarioFields),
  local(runs, 'mealkit_qa_tests', 'Run the project\'s scenario tests (MkQA; needs the game\'s Release build, which may be older than the source: mealkit_build). Never updates expected values. Also the multiplayer test over a bad network, and random input. Without arguments: every scenario.',
    { test: some('string', 'only tests with one of these in their name; "mp_test" is the multiplayer test, "random" the random ones'), tags: some('string', 'only scenarios with one of these tags, "-slow" leaves out'), suite: str('a suite of qa/settings.txt'),
      mp_test: yes('also run the multiplayer test (slower): a host and clients have to come to the same state'),
      clients: some('integer', 'mp_test with these numbers of clients, 1 to 7 (default 3). Every combination of the four lists is run'), lag: some('number', 'mp_test with these lags in ms, e.g. [0, 120]'),
      jitter: some('number', 'mp_test with these jitters in ms'), loss: some('number', 'mp_test with these packet losses in %, e.g. [0, 3]'),
      random: int('also this many runs with random input: finds crashes and ticks that don\'t come out the same twice'), players: int('players of a random run (default 1)'), seed: int('seed of the first random run'), scene: str('scene of the random runs'),
      ticks: int('length of mp_test (default 900) and of the random runs (default 1800)'), repeat: int('run each this often and compare the runs'), retry: int('more tries for a failed test: one that then passes is flaky') }, qaTests),
  local(reads, 'mealkit_check_project', 'Check every file of the project at once (scenes, screens, effects, sounds, tables, tests, recordings), each with the tool it belongs to (MkQA). Lists the errors and warnings. Use it after changing files. No editor needed.',
    { all: { type: 'boolean', description: 'also name the files that are fine' } }, checkProject),
  local(reads, 'mealkit_check_scenes', 'Check that .scene files read and write back the same (MkRender). No editor needed.',
    { file: str('one file relative to assets/ (default: every scene)') },
    (a) => checkFiles('MkRender', '--check-scene', 'scenes', (n) => n.endsWith('.scene'), a.file)),
  local(reads, 'mealkit_check_terrain', 'Check the project\'s heightmaps (.png) and scatter files (MkRender).',
    { file: str('one file relative to assets/ (default: everything in terrain/)') },
    (a) => checkFiles('MkRender', '--check-terrain', 'terrain', (n) => n.endsWith('.scatter') || n.endsWith('.png'), a.file)),
  local(reads, 'mealkit_check_effects', 'Check that the project\'s .fx effect files read like the engine reads them (MkFx). No editor needed.',
    { file: str('one file relative to assets/ (default: every effect)') },
    (a) => checkFiles('MkFx', '--check', 'effects', (n) => n.endsWith('.fx'), a.file)),
  local(reads, 'mealkit_effects', 'The project\'s effects and their values (assets/effects/*.fx). mealkit_asset_edit changes them.', {},
    async () => effects()),
  local(runs, 'mealkit_effect_preview', 'Screenshot of one effect playing in MkFx, also saved under <project>/build/agent/. Needs a desktop session.',
    { 'effect!': str('effect name (see mealkit_effects)'), frames: int('frames before the shot (default 30, max 600)'), image }, effectPreview),
  local(runs, 'mealkit_render', 'Render a scene from a camera (or every line of a shots file) with MkRender and see it: the first 6 pictures are in the answer, all are PNGs under <project>/build/agent/render/. Needs a desktop session; no editor needed.',
    { scene: str('scene relative to assets/, e.g. scenes/graybox.scene'), x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' },
      yaw: { type: 'number', description: 'radians' }, pitch: { type: 'number', description: 'radians' },
      lighting: str('pbr, toon or unlit'), name: str('PNG name'),
      shots_file: str('instead of scene: file of "name scene x y z yaw pitch [lighting]" lines, relative to the project'), image }, render),
  local(changes, 'mealkit_bake_probes', 'Bake a scene\'s reflection probes with MkRender. WRITES assets/probes/*.mkprobe in the project: only when the user asks. Needs a desktop session.',
    { 'scene!': str('scene relative to assets/') }, (a) => bakeProbes(a.scene)),
  local(reads, 'mealkit_assets', 'The project\'s text files that mealkit_asset_edit can change: scenes, prefabs, screens, effects, sounds (assets/sounds.events) and tables, with paths relative to assets/, and the scenario tests, as tests/<name>.scenario.',
    { kind: { type: 'string', enum: Object.keys(assetKinds), description: 'only these' } }, async (a) => listAssets(a.kind)),
  local(reads, 'mealkit_asset_read', `Read one of the files of mealkit_assets, as it is saved (up to ${mostLines} lines at a time). The first line of the answer is not part of the file: it has the base that mealkit_asset_edit takes.`,
    { 'file!': str('path relative to assets/, e.g. scenes/arena.scene, or tests/<name>.scenario'), from: int('first line, from 1'), lines: int('how many lines') }, async (a) => readAsset(a)),
  local(changes, 'mealkit_asset_edit', 'Change a scene, prefab, screen, effect, sounds.events, table or scenario test of the project, or make a new one. The tool the file belongs to (MkRender, MkUI, MkFx, MkAudio, MkEditor, MkQA) checks the new text first; a mistake it brings in stops the change and is listed with its line. Without write: true this is a PREVIEW: it answers with the difference and warnings and writes nothing. WRITES the project file with write: true; show the user the preview before, unless they asked for the change. mealkit_asset_undo takes it back.',
    { 'file!': str('path relative to assets/, or tests/<name>.scenario'),
      edits: { type: 'array', description: 'parts to replace, in order, each on the result of the one before',
        items: { type: 'object', required: ['old', 'new'], properties: { old: str('text that is in the file exactly once, whole lines are safest'), new: str('what comes in its place'), all: { type: 'boolean', description: 'replace every place old is at' } } } },
      text: str('instead of edits: the whole file. For one that is there already give base too'), base: str('base from mealkit_asset_read: if the file was changed since, nothing happens'),
      write: { type: 'boolean', description: 'write it. Left out: only the preview' } }, editAsset),
  local(changes, 'mealkit_asset_undo', 'Take back the last change mealkit_asset_edit wrote to a file (again: the one before, up to 20). Not when the file was changed by someone else since. A file the change made is removed.',
    { 'file!': str('path relative to assets/, or tests/<name>.scenario'), preview: { type: 'boolean', description: 'only show what would change' } }, undoAsset),
  local(reads, 'mealkit_translation_status', 'The game\'s text in other languages (assets/strings/<language>.txt): per language how many lines are new, changed, drafts to review or reviewed, and mistakes in them (placeholders, tags, characters no font has). No editor needed.',
    { languages: str('comma-separated codes, or "all" for en, ko, ja, zh-Hans, zh-Hant, es, fr, de, pt-BR (default: those with a file)') }, translationStatus),
  local(reads, 'mealkit_translation_todo', 'The game text lines of one language that want a first draft: new lines, drafts whose source changed, and reviewed lines whose source changed. With the source text and the comment above it. Translate them and give them to mealkit_translation_write.',
    { 'language!': str('e.g. ja, zh-Hans, pt-BR'), limit: int('most lines to answer with (default 100, most 500)') }, translationTodo),
  local(changes, 'mealkit_translation_write', 'Write translations of game text as DRAFTS a person reviews. Keep {placeholders} and <1>tags</1> as in the source. A line a person wrote or reviewed is never overwritten: the text is kept beside it as a suggestion. Lines with a mistake are refused, with the reason. Without write: true this is a PREVIEW. WRITES assets/strings/<language>.txt and art/translations/<language>.txt with write: true, then lists text that no longer fits its screen (MkUI). undo: true takes the newest write back.',
    { 'language!': str('e.g. ja, zh-Hans, pt-BR'), lines: { type: 'object', description: '{"key": "translated text"}', additionalProperties: { type: 'string' } },
      write: { type: 'boolean', description: 'write it. Left out: only the preview' }, undo: { type: 'boolean', description: 'take the newest write of this language back' } }, translationWrite),
  local(reads, 'mealkit_asset_uses', 'Every place in the project that names an asset (model, picture, sound, effect, screen, scene, any file under assets/, or a folder): file, line and what it says there. Scenes, prefabs, tables, screens, effects, sound events, cutscenes, feedback, code and exported models are looked at. Use it before deleting or changing an asset.',
    { 'asset!': str('path relative to assets/, e.g. models/tree.glb, or a folder') }, (a) => runner.references(['--uses', assetName('asset', a.asset)])),
  local(changes, 'mealkit_asset_rename', 'Rename or move an asset, or a folder of them, and change every place in the project that names it, all or nothing. Without write: true this is a PREVIEW that lists the places and writes nothing. WRITES project files with write: true; show the user the preview before, unless they asked for the change. undo: true takes the newest rename back (up to 20), also a preview without write. Unsaved work in an open editor or tool is not seen: ask the user to save first.',
    { asset: str('path relative to assets/'), to: str('its new path relative to assets/, with the same extension'),
      anyway: { type: 'boolean', description: 'rename although places stay that can\'t be changed here (exported models, files of modules), listed in the preview' },
      undo: { type: 'boolean', description: 'instead of asset and to: take the newest rename back' },
      write: { type: 'boolean', description: 'do it. Left out: only the preview' } }, renameAsset),
  local(reads, 'mealkit_manager_list', 'Engines, projects and installed tools that MkManager knows.', {}, () => runTool('MkManager', ['--list'])),
  local({ ...reads, openWorldHint: true }, 'mealkit_releases', 'Engine releases in the release index (needs MEALKIT_RELEASE_INDEX). Installs nothing.', {},
    () => runTool('MkManager', ['--releases'])),
  tool(reads, 'mealkit_ui_screens', 'Open UI screens and their view models, from the running game (or the editor while playing).', 'GET', 'ui/screens'),
  tool(reads, 'mealkit_ui_values', 'Current view model values of one open UI screen.', 'GET', 'ui/values', { 'screen!': str('screen path from mealkit_ui_screens, e.g. ui/hud.ui') }),
  local(reads, 'mealkit_audio_state', 'What the sound of the running game (or editor) is doing: voices, buses, music, dialogue lines (with dialogue, speaker and how far the mouth is open), subtitles, the language of the voices, banks in memory (with progress while one loads in the background), and the last sounds it dropped with the reason (cooldown, voice limit, missing clip...). A voice has the clip it plays (synth:<id>: a sound made without a file), how much walls block it, and in scenes with rooms its room and whether it comes through a portal; under spatial, a portal with the same room as a and b does nothing, and roomBoxes, portals and listeners have places (y is up, yaw in radians) for a map. To follow the drops, pass the dropSeq of the last answer as since; a dropSeq smaller than that means the audio was started again: ask once without since. With notices it also tells what sounds and music did: started, ended and why, markers, beats, bars. Pass 0 first, which starts the recording, then the noticeSeq of the last answer; it stops 5 seconds after the last such call. With cpu it measures what the audio thread and the effects of each bus cost: cpu.load is 1 when it is just in time; call it again after a second for real numbers.', {
    cpu: { type: 'boolean', description: 'also measure CPU time' }, since: int('only drops with a higher seq than this'), notices: int('also notices with a higher seq than this; 0 to start') }, async ({ cpu, ...rest }) => {
    if (cpu === true)
      await call('POST', 'audio/profile', { on: 1 }).catch((e) => {
        throw e.message.startsWith('404') && !e.message.includes('"ok"') ? new Error('404: this game or editor has an older engine without audio/profile') : e;
      });
    return call('GET', 'audio/state', rest);
  }),
  local(runs, 'mealkit_audio_record', 'Record what the sound of the running game (or editor) does over time (voices, buses, music, dropped sounds; 30 times a second), to look at afterwards in MkAudio. start, play the part in question, then stop and save: save writes build/agent/audio/<name>.mkas and answers with its path. summary: how long it is now.',
    { 'action!': { type: 'string', enum: ['start', 'stop', 'save', 'summary'], description: 'what to do' }, maxSeconds: { type: 'number', description: 'with start: keep only the last seconds, 10 to 7200 (default 1800)' },
      sound: { type: 'boolean', description: 'with start: also the sound itself, the last 120 seconds' }, name: str('with save: file name') }, audioRecord),
  local(runs, 'mealkit_audio_play', 'Play a sound event of assets/sounds.events in the running game (or editor), at the listener. 404: no such event in the saved file, no such state, or, with line, an engine without dialogue lines.',
    { 'event!': str('event name'), param: str('the event\'s parameter, e.g. speed'), value: { type: ['number', 'string'], description: 'value of param: a number or one of its state names' },
      params: { type: 'object', additionalProperties: { type: ['number', 'string'] }, description: 'several parameters at once, e.g. {"surface": "wood", "speed": 3}' },
      line: { type: 'boolean', description: 'say it as a dialogue line: it waits for the line playing now. event may then also be the name of a dialogue; its line is picked by params, e.g. {"speaker": "guard", "health": 0.2}' } }, audioPlay),
  local(runs, 'mealkit_audio_preview', 'Hear an unsaved assets/sounds.events in the running game (or editor): the whole file as text. Nothing is written, and errors in it change nothing (400). It stays until end, until the file on disk changes, or until another tool previews (409). Then try events with mealkit_audio_play.',
    { text: str('the whole events file, not a part of it'), end: { type: 'boolean', description: 'go back to the file on disk' },
      muteEvents: names('events not heard'), soloEvents: names('only these events are heard'), muteBuses: names('buses not heard'), soloBuses: names('only these buses are heard') }, audioPreview),
  local(runs, 'mealkit_audio_mix', 'Turn a snapshot of assets/sounds.events on or off in the running game (or editor), or choose the output preset (headphones, TV, night). Nothing is written, and the game may set them again itself. mealkit_audio_state lists both under snapshots: output presets have "output":true. 404: none of that name in the saved file.',
    { snapshot: str('snapshot name'), on: { type: 'boolean', description: 'turn the snapshot on or off' }, intensity: { type: 'number', description: 'how much of the snapshot is heard, 0 to 1' },
      output: str('instead of snapshot: the output preset, "" for none') }, audioMix),
  local(runs, 'mealkit_audio_music', 'Play music of assets/sounds.events in the running game (or editor): a track or playlist, a section of the track that plays, the next track of the playlist, or stop. Nothing is written, and the game may choose something else itself. mealkit_audio_state shows track, section and what comes next under music. 404: no such track or section in the saved file.',
    { track: str('track or playlist name'), section: str('section of the track that plays'), at: { type: 'string', enum: ['immediate', 'beat', 'bar'], description: 'when; left out: a track where it says itself, else the next bar' },
      next: { type: 'boolean', description: 'the next track of the playlist' }, stop: { type: 'boolean', description: 'stop the music' } }, audioMusic),
  local(reads, 'mealkit_audio_recordings', 'Voice recordings the project still needs (MkAudio): files missing in a language, and placeholders made by text-to-speech. Languages are the folders of assets/voices/. No editor needed; writes nothing.',
    { project: str('project folder (default: the current project)'), language: str('only this language, e.g. en') }, audioRecordings),
  local(reads, 'mealkit_check_audio', 'Compare each sound event\'s rendered loudness with the project\'s golden files (MkAudio). Writes nothing to the project. With problems or strict it lists the mistakes in assets/sounds.events instead: missing clips, names the code plays that no event has, events nothing plays, and more.',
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

// Protocol versions: up to 2025-11-25 a client opens with initialize; since 2026-07-28 every request says its version in _meta and there is no
// opening. Both are answered, a request at a time
const openedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const versions = ['2026-07-28', ...openedVersions];
const metaKey = (name) => `io.modelcontextprotocol/${name}`;
const rpcError = (code, message, data) => Object.assign(new Error(message), { code, data });
const instructions = 'Tools for the user\'s MealKit game project. Look names and formats up with mealkit_docs_search before writing game code or project files. Change project files with mealkit_asset_edit where it can (a preview first, then write: true) and check the result: mealkit_render, mealkit_capture and mealkit_effect_preview answer with pictures, mealkit_qa_tests runs the tests. New or changed game text gets translation drafts with mealkit_translation_todo and mealkit_translation_write.';

async function callOf(params, { signal, notify } = {}) {
  const t = tools.find((x) => x.name === params?.name);
  const failed = (text) => ({ isError: true, content: [{ type: 'text', text }] });
  if (!t) return failed(`unknown tool ${params?.name}`);
  const args = params.arguments || {};
  const bad = badArguments(t, args);
  if (bad) return failed(bad);
  const token = params._meta?.progressToken;
  const progress = token !== undefined && notify ? progressOf((p) => notify('notifications/progress', { progressToken: token, ...p })) : null;
  try {
    const answer = await duringCall({ signal, progress: progress?.progress }, async () => (t.run ? t.run(args) : call(t.method, t.path, args)));
    return { content: Array.isArray(answer) ? answer : [{ type: 'text', text: answer }] };
  } catch (e) {
    return failed(String(e.message || e));
  } finally { progress?.end(); }
}

function readResource(uri) {
  const page = docs().find((p) => p.uri === uri);
  if (!page) throw rpcError(-32602, `Resource not found: ${uri}`, { uri });
  return { contents: [{ uri, mimeType: page.mimeType, text: page.text() }] };
}

// connection: { signal, notify(method, params) } of a request that can be cancelled and can tell how far it is
export async function handle(msg, connection) {
  const { id, method, params } = msg;
  const meta = params?._meta;
  const asked = meta?.[metaKey('protocolVersion')];
  const serverInfo = { name: 'mealkit', version: version() };
  const capabilities = { tools: {}, resources: {} };
  if (asked !== undefined && id !== undefined) {
    if (!versions.includes(asked)) throw rpcError(-32022, 'Unsupported protocol version', { supported: versions, requested: asked });
    if (typeof meta[metaKey('clientCapabilities')] !== 'object') throw rpcError(-32602, `_meta: ${metaKey('clientCapabilities')} is missing`);
  }
  // Since 2026-07-28 a result says that it is whole and who made it, and a list how long it stays good
  const result = (r, keep) => (asked === undefined ? r : {
    resultType: 'complete', ...r, ...(keep === undefined ? {} : { ttlMs: keep, cacheScope: 'private' }), _meta: { [metaKey('serverInfo')]: serverInfo },
  });
  switch (method) {
    case 'initialize':
      return { protocolVersion: openedVersions.includes(params?.protocolVersion) ? params.protocolVersion : openedVersions[0], capabilities, serverInfo, instructions };
    case 'server/discover': return result({ supportedVersions: versions, capabilities, instructions }, 300000);
    case 'ping': return result({});
    case 'tools/list':
      return result({ tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) }, 300000);
    case 'tools/call': return result(await callOf(params, connection));
    case 'resources/list': return result({ resources: docs().map(({ uri, title, description, mimeType }) => ({ uri, name: uri.slice('mealkit://'.length), title, description, mimeType })) }, 0);
    case 'resources/templates/list': return result({ resourceTemplates: [] }, 300000);
    case 'resources/read': return result(readResource(params?.uri), 0);
    default:
      if (id === undefined) return undefined; // notification
      throw rpcError(-32601, `method not found: ${method}`);
  }
}

// Started as a program, not imported by the tests. Compared as real paths: the module's URL is percent-encoded (spaces, Korean), has
// another shape on Windows and has symbolic links resolved
function isMain() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isMain()) {
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const running = new Map(); // id of a request that isn't answered yet -> its AbortController
  // Nobody reads the answers anymore, or the client ends this program: what was started for them ends too
  let leaving = false;
  const leave = () => {
    if (leaving) return;
    leaving = true;
    const wait = running.size ? patience + 500 : 0;
    for (const c of running.values()) c.abort();
    const end = setInterval(() => { if (!running.size) process.exit(0); }, 20);
    setTimeout(() => { clearInterval(end); process.exit(0); }, wait);
  };
  process.stdout.on('error', leave);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, leave);

  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg?.method === 'notifications/cancelled') return running.get(msg.params?.requestId)?.abort();
    if (typeof msg?.method !== 'string') return;
    const cancel = new AbortController();
    if (msg.id !== undefined) running.set(msg.id, cancel);
    const over = () => leaving || cancel.signal.aborted; // a cancelled request gets no answer
    try {
      const result = await handle(msg, { signal: cancel.signal, notify: (method, params) => { if (!over()) send({ method, params }); } });
      if (msg.id !== undefined && result !== undefined && !over()) send({ id: msg.id, result });
    } catch (e) {
      if (msg.id !== undefined && !over()) send({ id: msg.id, error: { code: Number.isInteger(e.code) ? e.code : -32603, message: String(e.message), ...(e.data ? { data: e.data } : {}) } });
    } finally { running.delete(msg.id); }
  });
}
