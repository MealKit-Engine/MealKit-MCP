#!/usr/bin/env node
// Copies what a download needs into an empty folder: node scripts/stage.mjs <folder> [<MealKit-Docs folder>]
// The manual goes into its docs/, for mealkit_docs_search: from the folder given, else from ../MealKit-Docs when it is there.
// The engine's tools/package_tool.ps1 -Folder <folder> then makes the zip MkManager installs (MealKit-Releases does both).
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manualFiles } from '../docs.mjs';

const files = ['mealkit-tool.txt', 'server.mjs', 'process.mjs', 'picture.mjs', 'docs.mjs', 'README.md', 'LICENSE'];
const from = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const to = process.argv[2] && resolve(process.argv[2]);
if (!to || (existsSync(to) && readdirSync(to).length)) {
  console.error(to ? `${to} is not empty` : 'usage: node scripts/stage.mjs <empty folder> [<MealKit-Docs folder>]');
  process.exit(1);
}
const docs = process.argv[3] ? resolve(process.argv[3]) : join(from, '..', 'MealKit-Docs');
const pages = manualFiles(docs);
if (process.argv[3] && !pages.length) {
  console.error(`no manual in ${docs}`);
  process.exit(1);
}

mkdirSync(to, { recursive: true });
for (const f of files) copyFileSync(join(from, f), join(to, f));
if (pages.length) for (const f of [...pages, 'ENGINE_VERSION', 'LICENSE.md']) {
  mkdirSync(dirname(join(to, 'docs', f)), { recursive: true });
  copyFileSync(join(docs, f), join(to, 'docs', f));
}
console.log(to);
