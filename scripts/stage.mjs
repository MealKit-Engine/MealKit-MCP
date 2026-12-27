#!/usr/bin/env node
// Copies what a download needs into an empty folder: node scripts/stage.mjs <folder>
// The engine's tools/package_tool.ps1 -Folder <folder> then makes the zip MkManager installs (MealKit-Releases does both).
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const files = ['mealkit-tool.txt', 'server.mjs', 'README.md', 'LICENSE'];
const from = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const to = process.argv[2] && resolve(process.argv[2]);
if (!to || (existsSync(to) && readdirSync(to).length)) {
  console.error(to ? `${to} is not empty` : 'usage: node scripts/stage.mjs <empty folder>');
  process.exit(1);
}
mkdirSync(to, { recursive: true });
for (const f of files) copyFileSync(join(from, f), join(to, f));
console.log(to);
