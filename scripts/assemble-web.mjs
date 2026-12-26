#!/usr/bin/env node
// Assemble the static SoundCraft web/PWA site after `trunk build --release`.
// Copies un-hashed browser integration files, stamps the service worker cache version and writes
// a version document that deployment smoke tests can use to identify the running commit.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist', 'web');
const webOverlay = path.join(root, 'apps', 'soundcraft-web', 'web');
const indexFile = path.join(dist, 'index.html');

function fail(message) {
  console.error(`assemble-web: ${message}`);
  process.exit(1);
}

if (!existsSync(indexFile)) fail('dist/web/index.html is missing; run trunk build --release in apps/soundcraft-web first');
const index = readFileSync(indexFile, 'utf8');
if (!index.includes('soundcraft_canvas')) fail('built index.html is not the SoundCraft web app');
if (!/soundcraft-web-[a-f0-9]+_bg\.wasm/.test(index)) fail('built index.html does not reference the hashed WASM bundle');
if (!index.includes('browser-store.js')) fail('index.html does not load browser-store.js');

cpSync(webOverlay, dist, { recursive: true });
rmSync(path.join(dist, '.trunk-lock'), { force: true });

const wasmFiles = readdirSync(dist).filter((name) => name.endsWith('_bg.wasm'));
if (wasmFiles.length !== 1) fail(`expected one WASM bundle in dist/web, found ${wasmFiles.length}`);
const wasm = wasmFiles[0];
const wasmBytes = readFileSync(path.join(dist, wasm));
const buildId = process.env.SOUNDCRAFT_BUILD_ID
  || process.env.GITHUB_SHA?.slice(0, 12)
  || createHash('sha256').update(index).update(wasm).update(wasmBytes).digest('hex').slice(0, 12);
const commit = process.env.GITHUB_SHA || process.env.SOUNDCRAFT_COMMIT || 'local';
const repository = process.env.GITHUB_REPOSITORY || 'danielmaki123/soundcraft-web';
const builtAt = new Date().toISOString();

const swFile = path.join(dist, 'sw.js');
let sw = readFileSync(swFile, 'utf8');
if (!sw.includes('__SOUNDCRAFT_BUILD__')) fail('sw.js has no build placeholder');
sw = sw.replaceAll('__SOUNDCRAFT_BUILD__', buildId);
writeFileSync(swFile, sw);

writeFileSync(path.join(dist, 'version.json'), JSON.stringify({
  name: 'soundcraft-web',
  buildId,
  commit,
  builtAt,
  repository: `https://github.com/${repository}`,
  upstream: 'https://github.com/storytold/soundcraft',
}, null, 2) + '\n');

for (const required of [
  'index.html', 'sw.js', 'manifest.webmanifest', 'browser-store.js', 'vercel.json', 'version.json',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
]) {
  if (!existsSync(path.join(dist, required))) fail(`missing assembled file: ${required}`);
}
if (readFileSync(swFile, 'utf8').includes('__SOUNDCRAFT_BUILD__')) fail('service worker was not stamped');

console.log(JSON.stringify({
  ok: true,
  dist,
  buildId,
  commit,
  wasm,
  wasmBytes: wasmBytes.length,
  files: readdirSync(dist).length,
}, null, 2));
