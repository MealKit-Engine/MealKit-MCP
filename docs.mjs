// The manual (MealKit-Docs, or its copy in docs/ of the package) and the engine's API.txt files: pages to list, read and search.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const text = (path) => { try { return readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n'); } catch { return ''; } };
const folders = (dir) => { try { return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => d.name).sort(); } catch { return []; } };

// The pages of a manual folder, "manual/ui" for manual/ui.md. The folders are the ones its index names; what builds the site stays out
export const manualParts = ['about', 'getting_started', 'manual', 'cookbook', 'reference', 'engine_dev'];
export function manualFiles(root) {
  const out = [];
  const walk = (folder) => {
    let entries = [];
    try { entries = readdirSync(join(root, folder), { withFileTypes: true }); } catch { /* not there */ }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory()) walk(`${folder}/${e.name}`);
      else if (e.name.endsWith('.md')) out.push(`${folder}/${e.name}`);
    }
  };
  manualParts.forEach(walk);
  if (existsSync(join(root, 'glossary.md'))) out.push('glossary.md');
  return out;
}

// Every page: { uri, title, description, text() }. manual: the folder of the manual or null; engine: the engine's or null; project: the game's
export function docPages({ manual, engine, project }) {
  const pages = [];
  if (manual) {
    const version = text(join(manual, 'ENGINE_VERSION')).trim();
    for (const file of manualFiles(manual)) {
      const path = join(manual, file);
      pages.push({ kind: 'manual', uri: `mealkit://manual/${file.slice(0, -3)}`, title: /^# (.+)$/m.exec(text(path))?.[1].trim() || file, description: `MealKit manual${version ? `, engine ${version}` : ''}`, mimeType: 'text/markdown', text: () => text(path) });
    }
  }
  const places = [];
  if (engine) {
    for (const name of folders(join(engine, 'engine', 'core'))) places.push([name, join(engine, 'engine', 'core', name)]);
    for (const name of folders(join(engine, 'modules'))) places.push([name, join(engine, 'modules', name)]);
    places.push(['editor', join(engine, 'editor')]);
  }
  if (project) for (const name of folders(join(project, 'modules'))) places.push([name, join(project, 'modules', name)]);
  const seen = new Set();
  for (const [name, folder] of places) {
    const path = join(folder, 'API.txt');
    if (seen.has(name) || !existsSync(path)) continue;
    seen.add(name);
    const head = text(path).split('\n', 2);
    pages.push({ kind: 'api', uri: `mealkit://api/${encodeURIComponent(name)}`, title: head[0].replace(/^#\s*/, ''), description: (head[1] || '').replace(/^#\s*/, ''), mimeType: 'text/plain', text: () => text(path) });
  }
  return pages;
}

// "mealkit://manual/manual/ui", "manual/ui", "ui" or "api/net"
export function findPage(pages, name) {
  const wanted = String(name).replace(/^mealkit:\/\//, '').replace(/\.md$/, '');
  const short = (p) => p.uri.slice('mealkit://'.length);
  return pages.find((p) => short(p) === wanted) || pages.find((p) => short(p) === `manual/${wanted}`) || pages.find((p) => short(p).endsWith(`/${wanted}`));
}

// [{ level, title, from, to }] of a page, lines from 0; code blocks have no headings. The first one is what comes before any heading
export function sections(lines) {
  const out = [{ level: 0, title: '', from: 0, to: lines.length }];
  let fence = '';
  lines.forEach((line, i) => {
    const mark = /^\s*(`{3,}|~{3,}|:{3,})/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = '';
    }
    const head = !fence && !mark && /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!head) return;
    out.at(-1).to = i;
    out.push({ level: head[1].length, title: head[2], from: i, to: lines.length });
  });
  return out.filter((s) => s.to > s.from);
}

const cut = (line, term, most = 220) => {
  const plain = line.trim();
  if (plain.length <= most) return plain;
  const at = Math.max(0, Math.min(plain.toLowerCase().indexOf(term) - 60, plain.length - most));
  return `${at ? '...' : ''}${plain.slice(at, at + most)}${at + most < plain.length ? '...' : ''}`;
};

// The best places for the words of query, as text. where: "manual", "api" or both
export function searchDocs(pages, query, where, limit) {
  const words = [...new Set(String(query).toLowerCase().split(/[\s,;()"'`]+/).filter((w) => w.length > 1))];
  if (!words.length) throw new Error('query: give one or more words');
  const phrase = words.join(' ');
  const hits = { manual: [], api: [] };
  // Words found count most, then names and headings, then how often
  const score = (name, body) => {
    const n = name.toLowerCase(), b = body.toLowerCase();
    const found = words.filter((w) => n.includes(w) || b.includes(w)).length;
    if (!found) return null;
    let value = words.filter((w) => n.includes(w)).length * 12 + (words.length > 1 && (n.includes(phrase) || b.includes(phrase)) ? 15 : 0);
    for (const w of words) value += Math.min(b.split(w).length - 1, 6);
    return { found, value };
  };
  for (const page of pages) {
    if (where && page.kind !== where) continue;
    const lines = page.text().split('\n');
    if (page.kind === 'api') {
      lines.forEach((line, i) => {
        if (line.startsWith('#') || !line.trim()) return;
        const [declaration, note = ''] = line.split('  // ');
        const s = score(declaration.replace(/^\+?\s*\S+\s/, ''), `${line.slice(0, declaration.length)} ${note}`);
        if (s) hits.api.push({ ...s, page, at: i, line: line.trim() });
      });
      continue;
    }
    for (const part of sections(lines)) {
      const body = lines.slice(part.from, part.to);
      const s = score(`${page.title} ${part.title}`, body.join('\n'));
      if (!s) continue;
      const best = body.map((l, i) => ({ l, i, n: words.filter((w) => l.toLowerCase().includes(w)).length })).filter((x) => x.n && !/^#/.test(x.l)).sort((a, b) => b.n - a.n || a.i - b.i)[0];
      const word = best && words.find((w) => best.l.toLowerCase().includes(w));
      hits.manual.push({ ...s, page, at: part.from, title: part.title || page.title, line: best ? cut(best.l, word) : '' });
    }
  }
  const out = [];
  for (const kind of ['manual', 'api']) {
    const all = hits[kind];
    const most = all.reduce((m, h) => Math.max(m, h.found), 0);
    const kept = all.filter((h) => h.found === most).sort((a, b) => b.value - a.value);
    if (!kept.length) continue;
    out.push(`${kind === 'manual' ? 'Manual' : 'Code (API.txt)'}: ${kept.length} place(s)${most < words.length ? `, none with all words (best: ${most} of ${words.length})` : ''}${kept.length > limit ? `, the best ${limit}` : ''}`);
    for (const h of kept.slice(0, limit)) out.push(kind === 'manual' ? `${h.page.uri}, line ${h.at + 1}: ${h.title}${h.line ? `\n    ${h.line}` : ''}` : `${h.page.uri}: ${h.line}`);
  }
  return { found: out.length > 0, text: out.join('\n') };
}

const mostCharacters = 40000;
// A page, one section of it (with the ones below it) or lines from a number on, up to mostCharacters
export function readPage(page, { section, from = 1 }) {
  const lines = page.text().split('\n');
  if (lines.at(-1) === '') lines.pop();
  let start = from - 1, end = lines.length;
  if (section !== undefined) {
    const all = sections(lines);
    const wanted = String(section).replace(/^#+\s*/, '').trim().toLowerCase();
    const at = [all.findIndex((s) => s.title.toLowerCase() === wanted), all.findIndex((s) => wanted && s.title.toLowerCase().includes(wanted))].find((i) => i >= 0);
    if (at === undefined) throw new Error(`no section "${section}" in ${page.uri}. It has:\n${all.filter((s) => s.title).map((s) => `${'  '.repeat(s.level - 1)}${s.title}`).join('\n')}`);
    const next = all.slice(at + 1).find((s) => s.level <= all[at].level);
    end = next ? next.from : lines.length;
    start = Math.max(start, all[at].from);
  }
  if (start >= end) throw new Error(`from: ${page.uri} has ${lines.length} lines`);
  let stop = start, size = 0;
  while (stop < end && (stop === start || size + lines[stop].length < mostCharacters)) size += lines[stop++].length + 1;
  const more = stop < end ? ` (go on with from ${stop + 1})` : '';
  return `${page.uri}, lines ${start + 1} to ${stop} of ${lines.length}${more}\n${lines.slice(start, stop).join('\n')}`;
}
