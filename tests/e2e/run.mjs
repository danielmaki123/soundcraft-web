// Automated Chromium E2E for the standalone SoundCraft web app.
//
// This exercises the real WASM build through SoundCraft's own page API (`window.soundcraft`),
// real browser file pickers, real downloads, IndexedDB and a service worker. Headless Chromium
// uses SwiftShader WebGL2 here, so these are automated software-rendering results, not physical
// iPhone/Safari audio validation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { startSite } from './serve.mjs';

const siteDir = path.resolve(process.argv[2] || 'dist/web');
const artifactDir = path.resolve(process.env.SOUNDCRAFT_E2E_ARTIFACTS || 'artifacts/e2e');
fs.rmSync(artifactDir, { recursive: true, force: true });
fs.mkdirSync(artifactDir, { recursive: true });

const CHROMIUM_ARGS = [
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--autoplay-policy=no-user-gesture-required',
  '--enable-precise-memory-info',
  '--disable-dev-shm-usage',
];

const INIT_SCRIPT = () => {
  window.__longTasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__longTasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch {}
  window.__unhandled = [];
  window.addEventListener('unhandledrejection', (event) => window.__unhandled.push(String(event.reason)));
  for (const name of ['AudioContext', 'webkitAudioContext']) {
    const Orig = window[name];
    if (!Orig) continue;
    function CapturedAudioContext(...args) {
      const context = new Orig(...args);
      (window.__soundcraftAudioContexts ||= []).push(context);
      return context;
    }
    CapturedAudioContext.prototype = Orig.prototype;
    Object.setPrototypeOf(CapturedAudioContext, Orig);
    window[name] = CapturedAudioContext;
  }
};

function sha256(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
function sha256File(file) { return sha256(fs.readFileSync(file)); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(predicate, timeoutMs, intervalMs = 100, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function watchPage(page, label) {
  const diag = { label, pageErrors: [], consoleErrors: [], htmlUnhandled: [], infoLogs: [], warnings: [] };
  page.on('pageerror', (error) => diag.pageErrors.push(error.message));
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error') diag.consoleErrors.push(text);
    else if (message.type() === 'warning') diag.warnings.push(text);
    else if (/wgpu backend|software rasterizer|soundcraft-web/i.test(text)) diag.infoLogs.push(text);
  });
  return diag;
}

async function pageUnhandled(page) {
  return page.evaluate(() => window.__unhandled || []);
}

async function assertNoErrors(page, diag) {
  diag.htmlUnhandled.push(...(await pageUnhandled(page)));
  assert.deepEqual(diag.pageErrors, [], `${diag.label}: uncaught page errors`);
  assert.deepEqual(diag.consoleErrors, [], `${diag.label}: console errors`);
  assert.deepEqual(diag.htmlUnhandled, [], `${diag.label}: unhandled promise rejections`);
  diag.htmlUnhandled.length = 0;
}

async function call(page, fn, ...args) {
  return page.evaluate(async ({ fn, args }) => {
    try {
      const value = await window.soundcraft[fn](...args);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: String(error && error.message || error), isError: error instanceof Error };
    }
  }, { fn, args });
}

async function exec(page, id, params = {}) {
  const result = await call(page, 'execute', id, params);
  if (!result.ok) throw new Error(`command ${id} failed: ${result.error}`);
  return result.value;
}

async function request(page, method, params = {}) {
  const result = await call(page, 'request', method, params);
  if (!result.ok) throw new Error(`method ${method} failed: ${result.error}`);
  return result.value;
}

async function docInspect(page) {
  const result = await call(page, 'docInspect');
  if (!result.ok) throw new Error(`docInspect failed: ${result.error}`);
  return result.value;
}

async function uiInspect(page) {
  const result = await call(page, 'uiInspect');
  if (!result.ok) throw new Error(`uiInspect failed: ${result.error}`);
  return result.value;
}

async function openBrowser(profileDir) {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    acceptDownloads: true,
    viewport: { width: 1440, height: 1000 },
    locale: 'en-US',
    colorScheme: 'dark',
    args: CHROMIUM_ARGS,
  });
  await context.addInitScript(INIT_SCRIPT);
  const page = context.pages()[0] || await context.newPage();
  return { context, page };
}

async function waitReady(page, origin) {
  const start = Date.now();
  await page.goto(origin + '/?webgl', { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForFunction(() => window.soundcraft && typeof window.soundcraft.docInspect === 'function', null, { timeout: 180000 });
  await page.waitForFunction(() => !document.getElementById('soundcraft_loading'), null, { timeout: 180000 });
  // Two frames let egui paint its first document after the canvas is created.
  await page.waitForTimeout(750);
  return Date.now() - start;
}

async function snapshotSummary(page) {
  return page.evaluate(() => window.soundcraftStore.snapshotSummary());
}

async function readMetrics(page) {
  return page.evaluate(async () => {
    const memory = performance.memory ? {
      used: performance.memory.usedJSHeapSize,
      total: performance.memory.totalJSHeapSize,
      limit: performance.memory.jsHeapSizeLimit,
    } : null;
    let storage = null;
    try { storage = await window.soundcraftStore.storageInfo(); } catch {}
    let snapshot = null;
    try { snapshot = await window.soundcraftStore.snapshotSummary(); } catch {}
    const audioContexts = (window.__soundcraftAudioContexts || []).map((context) => ({
      state: context.state,
      currentTime: context.currentTime,
      sampleRate: context.sampleRate,
      baseLatency: context.baseLatency ?? null,
      outputLatency: context.outputLatency ?? null,
    }));
    const longTasks = window.__longTasks || [];
    return {
      memory,
      storage,
      snapshot,
      audioContexts,
      longTasks: {
        count: longTasks.length,
        totalMs: longTasks.reduce((sum, task) => sum + task.duration, 0),
        maxMs: longTasks.reduce((max, task) => Math.max(max, task.duration), 0),
      },
      resources: performance.getEntriesByType('resource').map((entry) => ({
        name: entry.name.split('/').pop(),
        transferSize: entry.transferSize,
        decodedBodySize: entry.decodedBodySize,
        duration: entry.duration,
      })),
    };
  });
}

function writeWavFixture(file) {
  const sampleRate = 48000;
  const frames = sampleRate; // one second
  const buffer = Buffer.alloc(44 + frames * 2);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + frames * 2, 4); buffer.write('WAVE', 8);
  buffer.write('fmt ', 12); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(sampleRate, 24); buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) {
    buffer.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / sampleRate) * 0.25 * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buffer);
}

function vlq(value) {
  let result = [value & 0x7f];
  value >>= 7;
  while (value > 0) { result.unshift((value & 0x7f) | 0x80); value >>= 7; }
  return Buffer.from(result);
}

function writeMidiFixture(file) {
  const event = Buffer.concat([
    vlq(0), Buffer.from([0xff, 0x51, 0x03, 0x07, 0xa1, 0x20]), // 500000 us/quarter (120 bpm)
    vlq(0), Buffer.from([0x90, 0x3c, 0x64]),                     // C4 on
    vlq(480), Buffer.from([0x80, 0x3c, 0x00]),                   // C4 off after one quarter
    vlq(0), Buffer.from([0xff, 0x2f, 0x00]),
  ]);
  const header = Buffer.alloc(14);
  header.write('MThd', 0); header.writeUInt32BE(6, 4); header.writeUInt16BE(0, 8); header.writeUInt16BE(1, 10); header.writeUInt16BE(480, 12);
  const trackHeader = Buffer.alloc(8);
  trackHeader.write('MTrk', 0); trackHeader.writeUInt32BE(event.length, 4);
  fs.writeFileSync(file, Buffer.concat([header, trackHeader, event]));
}

async function readDownload(page, action, targetPath, timeoutMs = 120000) {
  const downloadPromise = page.waitForEvent('download', { timeout: timeoutMs });
  const result = await action();
  const download = await downloadPromise;
  await download.saveAs(targetPath);
  return { result, suggestedFilename: download.suggestedFilename(), bytes: fs.statSync(targetPath).size, sha256: sha256File(targetPath) };
}

async function pickFileThroughMenu(page, menuId, filePath, timeoutMs = 120000) {
  const chooserPromise = page.waitForEvent('filechooser', { timeout: 30000 });
  const menuPromise = request(page, 'ui.menu.invoke', { id: menuId });
  const chooser = await chooserPromise;
  await chooser.setFiles(filePath);
  await menuPromise;
  return waitFor(async () => {
    const doc = await docInspect(page);
    return doc;
  }, timeoutMs, 250, `file import ${menuId}`);
}

const results = [];
const runtime = {};
let active = null;
let site = null;
const profileDir = await mkdtemp(path.join(os.tmpdir(), 'soundcraft-e2e-profile-'));
let exitError = null;

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, status: 'passed', ms: Date.now() - started, detail });
    console.log(`PASS  ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    results.push({ name, status: 'failed', ms: Date.now() - started, error: error.stack || String(error) });
    console.error(`FAIL  ${name}: ${error.stack || error}`);
    throw error;
  }
}

try {
  site = await startSite(siteDir);
  const version = await (await fetch(site.origin + '/version.json')).json();
  assert.equal(version.name, 'soundcraft-web');
  assert.ok(version.buildId && version.commit);

  active = await openBrowser(profileDir);
  let { context, page } = active;
  let diag = watchPage(page, 'chromium-first-load');
  const wavFixture = path.join(artifactDir, 'e2e-tone.wav');
  const midiFixture = path.join(artifactDir, 'e2e-tone.mid');
  writeWavFixture(wavFixture);
  writeMidiFixture(midiFixture);

  await check('Chromium loads the Rust/WASM demo and renders the Edit window', async () => {
    const loadMs = await waitReady(page, site.origin);
    runtime.loadMs = loadMs;
    const doc = await docInspect(page);
    assert.equal(doc.name, 'Midnight Groove');
    assert.equal(doc.tracks.length, 9);
    assert.equal(doc.sources.filter((source) => source.loaded).length, 5);
    assert.equal(doc.transport.playing, false);
    assert.equal(await page.locator('#soundcraft_loading').count(), 0);
    const canvas = await page.locator('#soundcraft_canvas').boundingBox();
    assert.ok(canvas && canvas.width > 1000 && canvas.height > 700, 'canvas fills the viewport');
    const webgl2 = await page.evaluate(() => {
      const canvas = document.getElementById('soundcraft_canvas');
      return !!(canvas.getContext('webgl2') || canvas.getContext('webgl'));
    });
    assert.equal(webgl2, true);
    runtime.initialMetrics = await readMetrics(page);
    runtime.webglInfo = diag.infoLogs.filter((line) => /wgpu|rasterizer/i.test(line));
    assert.ok(runtime.webglInfo.some((line) => /wgpu backend/i.test(line)), 'wgpu selected a browser backend');
    await page.screenshot({ path: path.join(artifactDir, '01-edit-window.png') });
    await assertNoErrors(page, diag);
    return { loadMs, tracks: doc.tracks.length, loadedSources: 5, buildId: version.buildId };
  });

  await check('window.soundcraft API: six functions, commands, errors and screenshot', async () => {
    const names = await page.evaluate(() => Object.keys(window.soundcraft).sort((a, b) => a.localeCompare(b)));
    for (const fn of ['request', 'execute', 'commands', 'docInspect', 'uiInspect', 'screenshot']) assert.ok(names.includes(fn), `window.soundcraft.${fn}`);
    const commands = await page.evaluate(() => window.soundcraft.commands());
    assert.ok(Array.isArray(commands) && commands.length > 400);
    assert.ok(commands.some((command) => command.id === 'track.new'));
    const unknown = await call(page, 'execute', 'no.such.command', {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.isError, true);
    assert.match(unknown.error, /no\.such\.command/);
    const shot = await call(page, 'screenshot');
    assert.equal(shot.ok, true);
    assert.equal(Buffer.from(shot.value.data, 'base64').subarray(1, 4).toString(), 'PNG');
    const ui = await uiInspect(page);
    assert.ok(ui && typeof ui.position === 'number');
    await assertNoErrors(page, diag);
    return { commands: commands.length, screenshotBytes: Buffer.from(shot.value.data, 'base64').length };
  });

  let clipIds = {};
  await check('playback runs through WebAudio and advances the transport clock', async () => {
    await page.locator('#soundcraft_canvas').click({ position: { x: 1000, y: 300 } });
    await exec(page, 'transport.stop');
    await exec(page, 'mix.clear_solos');
    await exec(page, 'mix.clear_mutes');
    await exec(page, 'transport.rtz');
    await request(page, 'audio.health', { reset: true });
    const contextTimesBefore = await page.evaluate(() => (window.__soundcraftAudioContexts || []).map((c) => ({ state: c.state, time: c.currentTime })));
    await exec(page, 'transport.play', {});
    await waitFor(async () => (await docInspect(page)).transport.playing, 15000, 100, 'transport playing');
    await page.waitForTimeout(4500);
    const playing = await docInspect(page);
    const ui = await uiInspect(page);
    const health = await request(page, 'audio.health', { reset: false });
    const audioContexts = await page.evaluate(() => (window.__soundcraftAudioContexts || []).map((c) => ({ state: c.state, currentTime: c.currentTime, sampleRate: c.sampleRate })));
    const loudness = await call(page, 'request', 'meters.loudness', {});
    await exec(page, 'transport.stop');
    const stopped = await docInspect(page);
    assert.equal(playing.transport.playing, true);
    assert.equal(ui.playing, true);
    assert.ok(playing.transport.position > 48000 * 2, `transport advanced (${playing.transport.position} samples)`);
    assert.ok(audioContexts.some((c) => c.state === 'running' && c.currentTime > 1), 'AudioContext is running');
    assert.equal(stopped.transport.playing, false);
    runtime.playback = { positionSamples: playing.transport.position, health, audioContexts, contextTimesBefore, loudness: loudness.ok ? loudness.value : { unavailable: loudness.error } };
    await assertNoErrors(page, diag);
    return runtime.playback;
  });

  await check('mixer edits fader, pan, mute and solo in the session document', async () => {
    await exec(page, 'mix.volume', { tracks: ['Kick'], db: -9.5 });
    await exec(page, 'mix.pan', { tracks: ['Hats'], pan: -0.25 });
    await exec(page, 'mix.mute', { tracks: ['Snare'], value: true });
    await exec(page, 'mix.solo', { tracks: ['Bass'], value: true, exclusive: true });
    let doc = await docInspect(page);
    const kick = doc.tracks.find((t) => t.name === 'Kick');
    const hats = doc.tracks.find((t) => t.name === 'Hats');
    const snare = doc.tracks.find((t) => t.name === 'Snare');
    const bass = doc.tracks.find((t) => t.name === 'Bass');
    assert.ok(Math.abs(kick.volume_db - (-9.5)) < 0.01);
    assert.ok(Math.abs(hats.pan[0] - (-0.25)) < 0.01);
    assert.equal(snare.mute, true);
    assert.equal(bass.solo, true);
    await exec(page, 'mix.clear_solos');
    await exec(page, 'mix.clear_mutes');
    doc = await docInspect(page);
    assert.equal(doc.tracks.find((t) => t.name === 'Snare').mute, false);
    assert.equal(doc.tracks.find((t) => t.name === 'Bass').solo, false);
    await assertNoErrors(page, diag);
    return { kickVolumeDb: kick.volume_db, hatsPan: hats.pan[0], muteAndSoloCleared: true };
  });

  await check('built-in DSP insert changes an offline bounce (WASM audio engine)', async () => {
    await exec(page, 'mix.volume', { tracks: ['Hats'], db: 0 });
    await exec(page, 'mix.solo', { tracks: ['Hats'], value: true, exclusive: true });
    const beforeFile = path.join(artifactDir, 'bounce-before.wav');
    const before = await readDownload(page, () => exec(page, 'file.bounce_mix', {
      path: 'SoundCraft E2E before.wav', format: 'wav', bit_depth: '16', start: 0, end: 48000, dither: false,
    }), beforeFile);
    assert.equal(fs.readFileSync(beforeFile).subarray(0, 4).toString(), 'RIFF');
    assert.ok(before.bytes > 44);
    await exec(page, 'mix.insert', { track: 'Hats', slot: 0, plugin: 'eq_7band' });
    await exec(page, 'mix.insert_params', { track: 'Hats', slot: 0, params: { low_shelf_gain: 12 } });
    const full = await request(page, 'session.inspect', { detail: 'full' });
    const hats = full.tracks.find((t) => t.name === 'Hats');
    assert.equal(hats.inserts[0].plugin, 'eq_7band');
    assert.equal(hats.inserts[0].bypass, false);
    const afterFile = path.join(artifactDir, 'bounce-after.wav');
    const after = await readDownload(page, () => exec(page, 'file.bounce_mix', {
      path: 'SoundCraft E2E after.wav', format: 'wav', bit_depth: '16', start: 0, end: 48000, dither: false,
    }), afterFile);
    assert.equal(fs.readFileSync(afterFile).subarray(0, 4).toString(), 'RIFF');
    assert.notEqual(before.sha256, after.sha256, 'EQ insert changes the bounced audio');
    await exec(page, 'mix.clear_solos');
    await assertNoErrors(page, diag);
    return { before: { bytes: before.bytes, sha256: before.sha256 }, after: { bytes: after.bytes, sha256: after.sha256 }, plugin: hats.inserts[0].plugin };
  });

  await check('multitrack editing: move, undo, two-track copy/paste, new track and rename', async () => {
    let doc = await docInspect(page);
    const kickBefore = doc.tracks.find((t) => t.name === 'Kick');
    const snareBefore = doc.tracks.find((t) => t.name === 'Snare');
    const hatsBefore = doc.tracks.find((t) => t.name === 'Hats');
    clipIds = { kick: kickBefore.clips[0].id, snare: snareBefore.clips[0].id };
    const start = kickBefore.clips[0].start;
    await exec(page, 'edit.move_clips', { clips: [clipIds.kick], by: 48000 });
    doc = await docInspect(page);
    assert.equal(doc.tracks.find((t) => t.name === 'Kick').clips.find((c) => c.id === clipIds.kick).start, start + 48000);
    assert.equal(doc.tracks.find((t) => t.name === 'Snare').clips[0].start, snareBefore.clips[0].start);
    await exec(page, 'edit.undo');
    doc = await docInspect(page);
    assert.equal(doc.tracks.find((t) => t.name === 'Kick').clips.find((c) => c.id === clipIds.kick).start, start);

    await exec(page, 'edit.select', { tracks: ['Kick', 'Snare'], start: 443077, end: 886154 });
    await exec(page, 'edit.copy');
    await exec(page, 'edit.paste', { at: 0 });
    doc = await docInspect(page);
    const kickAfter = doc.tracks.find((t) => t.name === 'Kick');
    const snareAfter = doc.tracks.find((t) => t.name === 'Snare');
    const hatsAfter = doc.tracks.find((t) => t.name === 'Hats');
    assert.ok(kickAfter.clips.length > kickBefore.clips.length, 'Kick gained pasted clip(s)');
    assert.ok(snareAfter.clips.length > snareBefore.clips.length, 'Snare gained pasted clip(s)');
    assert.equal(hatsAfter.clips.length, hatsBefore.clips.length, 'Hats was not edited');

    const added = await exec(page, 'track.new', { name: 'E2E Audio', kind: 'audio', format: 'mono' });
    assert.equal(added.tracks.length, 1);
    await exec(page, 'track.rename', { track: 'Hats', name: 'Hats E2E' });
    await exec(page, 'track.rename', { track: 'Snare', name: 'Snare E2E' });
    doc = await docInspect(page);
    assert.equal(doc.tracks.length, 10);
    assert.ok(doc.tracks.some((t) => t.name === 'E2E Audio' && t.kind === 'audio'));
    assert.ok(doc.tracks.some((t) => t.name === 'Hats E2E'));
    assert.ok(doc.tracks.some((t) => t.name === 'Snare E2E'));
    await assertNoErrors(page, diag);
    return {
      kickClips: [kickBefore.clips.length, kickAfter.clips.length],
      snareClips: [snareBefore.clips.length, snareAfter.clips.length],
      tracks: doc.tracks.length,
      renamed: ['Hats E2E', 'Snare E2E'],
      newTrack: 'E2E Audio',
    };
  });

  await check('MIDI editing: list, add, edit pitch and delete notes; export Standard MIDI File', async () => {
    let doc = await docInspect(page);
    const keys = doc.tracks.find((t) => t.name === 'Keys');
    assert.ok(keys && keys.kind === 'instrument');
    const clip = keys.clips[0].id;
    const before = await exec(page, 'midi.notes', { clip });
    const count = before.notes.length;
    const added = await exec(page, 'midi.note_add', { clip, pitch: 64, start_ticks: 0, length_ticks: 480, velocity: 97 });
    assert.equal(typeof added.index, 'number');
    let notes = (await exec(page, 'midi.notes', { clip })).notes;
    assert.equal(notes.length, count + 1);
    assert.equal(notes[added.index].pitch, 64);
    assert.equal(notes[added.index].velocity, 97);
    assert.equal(notes[added.index].start, 0);
    assert.equal(notes[added.index].length, 480);
    await exec(page, 'midi.note_edit', { clip, index: added.index, pitch: 65 });
    notes = (await exec(page, 'midi.notes', { clip })).notes;
    assert.equal(notes[added.index].pitch, 65);
    await exec(page, 'midi.note_delete', { clip, indices: [added.index] });
    notes = (await exec(page, 'midi.notes', { clip })).notes;
    assert.equal(notes.length, count);
    const midiFile = path.join(artifactDir, 'e2e-export.mid');
    const exported = await readDownload(page, () => exec(page, 'file.export_midi', { path: 'E2E MIDI.mid' }), midiFile);
    assert.equal(fs.readFileSync(midiFile).subarray(0, 4).toString(), 'MThd');
    assert.ok(exported.bytes > 20);
    await assertNoErrors(page, diag);
    return { clip, notesBefore: count, addedIndex: added.index, editedPitch: 65, exportBytes: exported.bytes };
  });

  await check('audio and MIDI file import use the browser file picker and real engine import', async () => {
    let before = await docInspect(page);
    const tracksBefore = before.tracks.length;
    const sourcesBefore = before.sources.filter((s) => s.loaded).length;
    const beforeIds = new Set(before.tracks.map((track) => track.id));
    await pickFileThroughMenu(page, 'file.import_audio', wavFixture);
    const afterAudio = await waitFor(async () => {
      const doc = await docInspect(page);
      return doc.tracks.length > tracksBefore ? doc : null;
    }, 30000, 250, 'audio import track');
    assert.ok(afterAudio.sources.filter((s) => s.loaded).length > sourcesBefore, 'audio import decoded a new loaded source');
    const audioTracks = afterAudio.tracks.filter((track) => !beforeIds.has(track.id));
    assert.equal(audioTracks.length, 1, 'audio import added exactly one track');
    const audioTrack = audioTracks[0];
    assert.equal(audioTrack.kind, 'audio');

    const beforeMidiTracks = afterAudio.tracks.length;
    const beforeMidiIds = new Set(afterAudio.tracks.map((track) => track.id));
    await pickFileThroughMenu(page, 'file.import_midi', midiFixture);
    const afterMidi = await waitFor(async () => {
      const doc = await docInspect(page);
      return doc.tracks.length > beforeMidiTracks ? doc : null;
    }, 30000, 250, 'MIDI import track');
    const midiTracks = afterMidi.tracks.filter((track) => !beforeMidiIds.has(track.id));
    assert.ok(midiTracks.length >= 1, 'MIDI import added a track');
    const midiTrack = midiTracks.find((track) => ['midi', 'instrument'].includes(track.kind));
    assert.ok(midiTrack, 'MIDI import produced a MIDI-capable track');
    assert.ok(['midi', 'instrument'].includes(midiTrack.kind), `MIDI import made a MIDI-capable track (${midiTrack.kind})`);
    await assertNoErrors(page, diag);
    runtime.imported = { audioTrack: audioTrack.name, midiTrack: midiTrack.name, midiTrackKind: midiTrack.kind, tracks: afterMidi.tracks.length };
    return runtime.imported;
  });

  await check('Save Session downloads a valid .scraftz bundle and stores it in IndexedDB', async () => {
    const saveFile = path.join(artifactDir, 'E2E Project.scraftz');
    const saved = await readDownload(page, () => exec(page, 'session.save_as', { path: 'E2E Project.scraftz' }), saveFile, 180000);
    assert.equal(fs.readFileSync(saveFile).subarray(0, 4).toString(), 'PK\u0003\u0004');
    assert.ok(saved.bytes > 10_000_000, `bundle contains the demo audio (${saved.bytes} bytes)`);
    const summary = await waitFor(async () => {
      const value = await snapshotSummary(page);
      return value && value.mode === 'bundle' ? value : null;
    }, 60000, 250, 'bundle snapshot stored');
    const doc = await docInspect(page);
    assert.equal(doc.name, 'E2E Project');
    assert.equal(doc.dirty, false);
    assert.equal(summary.name, 'E2E Project.scraftz');
    runtime.manifest = { suggestedFilename: saved.suggestedFilename, bytes: saved.bytes, sha256: saved.sha256 };
    runtime.afterSaveMetrics = await readMetrics(page);
    await assertNoErrors(page, diag);
    return { file: path.basename(saveFile), bytes: saved.bytes, snapshotMode: summary.mode };
  });

  await check('autosave after an edit switches to incremental IndexedDB (small document + audio blobs)', async () => {
    await exec(page, 'track.rename', { track: 'Snare E2E', name: 'Snare Persisted' });
    await exec(page, 'mix.volume', { tracks: ['Kick'], db: -11.5 });
    await exec(page, 'track.rename', { track: 'Hats E2E', name: 'Hats Persisted' });
    const started = Date.now();
    const summary = await waitFor(async () => {
      const value = await snapshotSummary(page);
      return value && value.mode === 'incremental' && value.savedAt >= started - 1000 ? value : null;
    }, 90000, 300, 'incremental autosave stored');
    assert.ok(summary.assets.length >= 6, `audio assets persisted (${summary.assets.length})`);
    assert.ok(summary.documentLength > 1000);
    await page.waitForFunction(() => document.documentElement.dataset.soundcraftAutosave === 'saved', null, { timeout: 30000 });
    const pill = await page.locator('#soundcraft_autosave').textContent();
    assert.match(pill, /Autosaved in this browser/);
    runtime.autosave = { summary, pill, ms: Date.now() - started };
    runtime.afterAutosaveMetrics = await readMetrics(page);
    await page.screenshot({ path: path.join(artifactDir, '02-autosaved.png') });
    await assertNoErrors(page, diag);
    return { mode: summary.mode, assets: summary.assets.length, documentLength: summary.documentLength, pill, ms: Date.now() - started };
  });

  let expectedAfterRelaunch = null;
  await check('closing Chromium and relaunching restores the autosaved project from IndexedDB', async () => {
    const beforeClose = await docInspect(page);
    expectedAfterRelaunch = {
      name: beforeClose.name,
      tracks: beforeClose.tracks.length,
      kickVolume: beforeClose.tracks.find((t) => t.name === 'Kick').volume_db,
      trackNames: beforeClose.tracks.map((t) => t.name),
      loadedSources: beforeClose.sources.filter((s) => s.loaded).length,
    };
    await context.close();
    active = await openBrowser(profileDir);
    context = active.context;
    page = active.page;
    diag = watchPage(page, 'chromium-relaunch');
    const loadMs = await waitReady(page, site.origin);
    const restored = await docInspect(page);
    assert.equal(restored.name, expectedAfterRelaunch.name);
    assert.equal(restored.tracks.length, expectedAfterRelaunch.tracks);
    assert.ok(restored.tracks.some((t) => t.name === 'Snare Persisted'));
    assert.ok(restored.tracks.some((t) => t.name === 'Hats Persisted'));
    assert.ok(restored.tracks.some((t) => t.name === 'E2E Audio'));
    assert.ok(restored.tracks.some((t) => t.name === 'E2E Audio') && restored.tracks.some((t) => t.name === 'Kick'));
    const kick = restored.tracks.find((t) => t.name === 'Kick');
    assert.ok(Math.abs(kick.volume_db - (-11.5)) < 0.01, `volume survived (${kick.volume_db})`);
    assert.equal(restored.sources.filter((s) => s.loaded).length, expectedAfterRelaunch.loadedSources);
    assert.equal(restored.transport.playing, false);
    const summary = await snapshotSummary(page);
    assert.equal(summary.mode, 'incremental');
    const pill = await page.locator('#soundcraft_autosave').textContent();
    assert.match(pill, /Restored local autosave/);
    runtime.relaunch = { loadMs, summary, pill, doc: { name: restored.name, tracks: restored.tracks.length } };
    await page.screenshot({ path: path.join(artifactDir, '03-restored-after-browser-close.png') });
    await assertNoErrors(page, diag);
    return runtime.relaunch;
  });

  await check('PWA service worker serves the app offline; IndexedDB restores the project offline', async () => {
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 90000 });
    const sw = await page.evaluate(async () => ({
      controller: navigator.serviceWorker.controller && navigator.serviceWorker.controller.scriptURL,
      caches: await caches.keys(),
    }));
    assert.ok(sw.controller && sw.controller.endsWith('/sw.js'));
    assert.ok(sw.caches.some((name) => name.startsWith('soundcraft-web-')));
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction(() => window.soundcraft && typeof window.soundcraft.docInspect === 'function', null, { timeout: 180000 });
    await page.waitForFunction(() => !document.getElementById('soundcraft_loading'), null, { timeout: 180000 });
    await page.waitForTimeout(750);
    const offlineDoc = await docInspect(page);
    assert.equal(offlineDoc.name, expectedAfterRelaunch.name);
    assert.equal(offlineDoc.tracks.length, expectedAfterRelaunch.tracks);
    assert.ok(offlineDoc.tracks.some((t) => t.name === 'Snare Persisted'));
    assert.ok(Math.abs(offlineDoc.tracks.find((t) => t.name === 'Kick').volume_db - (-11.5)) < 0.01);
    await page.screenshot({ path: path.join(artifactDir, '04-offline-pwa.png') });
    await context.setOffline(false);
    const manifest = await page.evaluate(async () => {
      const response = await fetch('./manifest.webmanifest');
      return await response.json();
    });
    assert.equal(manifest.display, 'standalone');
    assert.ok(manifest.icons.some((icon) => icon.purpose === 'maskable'));
    await assertNoErrors(page, diag);
    runtime.offline = { serviceWorker: sw, document: { name: offlineDoc.name, tracks: offlineDoc.tracks.length }, manifest: { name: manifest.name, display: manifest.display, icons: manifest.icons.length } };
    return runtime.offline;
  });

  await check('fresh session exposes no hardware MIDI inputs; recording remains an upstream web limitation', async () => {
    const probeContext = await chromium.launchPersistentContext(await mkdtemp(path.join(os.tmpdir(), 'soundcraft-e2e-limits-')), {
      headless: true, acceptDownloads: true, viewport: { width: 1280, height: 900 }, args: CHROMIUM_ARGS,
    });
    const probePage = probeContext.pages()[0] || await probeContext.newPage();
    try {
      await waitReady(probePage, site.origin);
      const ui = await uiInspect(probePage);
      assert.deepEqual(ui.midi_inputs, [], 'the web build exposes no hardware MIDI inputs');
      const doc = await docInspect(probePage);
      const loaded = doc.sources.filter((s) => s.loaded).length;
      const audio = await request(probePage, 'audio.health', { reset: false });
      assert.equal(loaded, 5);
      runtime.limitations = {
        midiInputs: ui.midi_inputs.length,
        capturesFromSelectedAudioInterface: false,
        recordingAttempt: 'Separate exploratory Chromium probe: arming an audio track and running transport.record caused a WASM panic ("no filesystem on this platform") and the page stopped answering. Recording is not implemented for the web build.',
        note: 'See packaging/web/README.md and docs/midi-input.md in the fork.',
        audioHealth: audio,
      };
      return runtime.limitations;
    } finally {
      await probeContext.close();
    }
  });

  await assertNoErrors(page, diag);
  runtime.finalMetrics = await readMetrics(page);
  exitError = null;
} catch (error) {
  exitError = error;
} finally {
  try { if (active && active.context) await active.context.close(); } catch {}
  try { if (site) await site.close(); } catch {}
  try { await rm(profileDir, { recursive: true, force: true }); } catch {}
  const report = {
    generatedAt: new Date().toISOString(),
    site: siteDir,
    platform: process.platform,
    node: process.version,
    browser: 'Chromium via Playwright 1.66.1, headless, SwiftShader WebGL2',
    results,
    runtime,
    ok: exitError === null && results.every((r) => r.status === 'passed'),
  };
  fs.writeFileSync(path.join(artifactDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log('\n' + JSON.stringify({ ok: report.ok, passed: results.filter((r) => r.status === 'passed').length, failed: results.filter((r) => r.status === 'failed').length, report: path.join(artifactDir, 'report.json') }, null, 2));
  if (exitError) { console.error(exitError.stack || exitError); process.exit(1); }
}
