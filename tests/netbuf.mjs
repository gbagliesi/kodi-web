// Connection-aware buffers (js/netbuf.js): levels from bandwidth and stalls, and the real hls.js
// on a link slower than the stream: the stall is noticed, the buffers grow while playing, the
// playback waits for a few seconds of buffer before going on, and ⏸ during that wait really pauses.
// Run: node tests/netbuf.mjs   (needs playwright, hls.js@1.5.17 and ffmpeg)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}/`;

let HLS_JS;
try { HLS_JS = require.resolve('hls.js/dist/hls.min.js'); } catch { console.log('hls.js non installato (npm i -g hls.js@1.5.17): test saltato'); process.exit(0); }
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { console.log('ffmpeg non installato: test saltato'); process.exit(0); }

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'salotto-netbuf-'));
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000',
  '-t', '60', '-c:v', 'libx264', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
  '-hls_segment_filename', path.join(DIR, 'av%d.ts'), path.join(DIR, 'av.m3u8')]);

const waitFor = async (fn, ms = 10000, what = '') => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timeout ' + what); await new Promise(r => setTimeout(r, 150)); } };

const server = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--port', String(PORT), '--host', '127.0.0.1'], { stdio: 'ignore' });
const browser = await chromium.launch();
const errors = [];
try {
  await waitFor(() => fetch(BASE + 'proxy/health').then(r => r.ok).catch(() => false));
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  let slow = false;
  await ctx.route('https://media.test/**', async (r) => {
    const f = path.join(DIR, new URL(r.request().url()).pathname.slice(1));
    if (!fs.existsSync(f)) return r.fulfill({ status: 404, body: '' }).catch(() => {});
    const n = +(f.match(/av(\d+)\.ts$/)?.[1] ?? -1);
    // after the first pieces the link carries 2 s of video in 3.5 s
    if (slow && n >= 3) await new Promise(res => setTimeout(res, 3500));
    let body;
    try { body = fs.readFileSync(f); } catch { return r.abort().catch(() => {}); } // test over
    return r.fulfill({ status: 200, contentType: f.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl', body, headers: { 'access-control-allow-origin': '*' } }).catch(() => {});
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(BASE + 'manifest.webmanifest');
  await page.addScriptTag({ content: fs.readFileSync(HLS_JS, 'utf8') });

  // 1) levels: bandwidth and stalls
  const lv = await page.evaluate(async () => {
    const nb = await import('/js/netbuf.js');
    return [nb.levelFor(20e6, 0), nb.levelFor(5e6, 0), nb.levelFor(2e6, 0), nb.levelFor(5e5, 0), nb.levelFor(0, 0), nb.levelFor(20e6, 1), nb.levelFor(20e6, 3), nb.levelFor(2e6, 5)];
  });
  assert.deepEqual(lv, [0, 1, 2, 3, 1, 1, 2, 3]);
  const cfg = await page.evaluate(async () => {
    const nb = await import('/js/netbuf.js');
    localStorage.setItem('salotto-netbuf', JSON.stringify({ bw: 20e6, at: Date.now(), stalls: [] }));
    location.hash = 'x'; // same page; the module keeps its state: reset it through the API
    nb.noteBandwidth(20e6);
    const fast = nb.hlsConfig(true);
    for (let i = 0; i < 3; i++) nb.noteStall();
    const slow = nb.hlsConfig(true);
    return { fast, slow, desc: nb.describe() };
  });
  assert.equal(cfg.fast.lowLatencyMode, true, 'fast link, live: low latency kept');
  assert.equal(cfg.fast.liveSyncDurationCount, 3);
  assert.ok(!cfg.fast.fragLoadPolicy, 'fast link: default timeouts');
  assert.equal(cfg.slow.lowLatencyMode, false, 'after stalls: no low latency');
  assert.ok(cfg.slow.maxBufferLength > cfg.fast.maxBufferLength && cfg.slow.liveSyncDurationCount > 3);
  assert.ok(cfg.slow.fragLoadPolicy.default.maxTimeToFirstByteMs > 10000);
  assert.match(cfg.desc, /3 interruzioni/);
  console.log('✓ levels: fast link keeps low latency, stalls give bigger buffers, further from the live edge, patient timeouts');

  // 2) real hls.js on a link slower than the stream
  await page.evaluate(() => localStorage.setItem('salotto-netbuf', JSON.stringify({ bw: 20e6, at: Date.now(), stalls: [] })));
  await page.reload();
  await page.addScriptTag({ content: fs.readFileSync(HLS_JS, 'utf8') });
  slow = true;
  await page.evaluate(async () => {
    const nb = await import('/js/netbuf.js');
    window.nb = nb;
    const v = document.createElement('video');
    v.muted = true; document.body.append(v);
    window.msgs = [];
    window.v = v;
    nb.guard(v, { onMsg: t => t && window.msgs.push(t), hlsActive: () => true });
    const h = new window.Hls({ enableWorker: false, ...nb.hlsConfig(false) });
    window.h = h;
    window.startBuf = h.config.maxBufferLength;
    nb.hookHls(h);
    h.loadSource('https://media.test/av.m3u8');
    h.attachMedia(v);
    v.play().catch(() => {});
  });
  assert.equal(await page.evaluate(() => window.startBuf), 30, 'fast link: starts with the usual buffer');
  await waitFor(() => page.evaluate(() => JSON.parse(localStorage.getItem('salotto-netbuf')).stalls.length > 0), 30000, 'stall noticed');
  await waitFor(() => page.evaluate(() => window.h.config.maxBufferLength > 30), 5000, 'buffer grown');
  await waitFor(() => page.evaluate(() => window.nb.isHolding(window.v) || window.msgs.length), 30000, 'waiting for the buffer');
  assert.match(await page.evaluate(() => window.msgs[0] || ''), /riempio il buffer/);
  // ⏸ while waiting: stays paused, and the page hears the pause
  const paused = await page.evaluate(async () => {
    await new Promise(r => { const t = setInterval(() => { if (window.nb.isHolding(window.v)) { clearInterval(t); r(); } }, 50); });
    let heard = false;
    window.v.addEventListener('pause', () => { heard = true; }, { once: true });
    window.v.pause();
    await new Promise(r => setTimeout(r, 20000));
    return { heard, paused: window.v.paused, holding: window.nb.isHolding(window.v) };
  });
  assert.deepEqual(paused, { heard: true, paused: true, holding: false }, '⏸ during the wait really pauses');
  // play again: after the next stall it waits, then goes on by itself
  await page.evaluate(() => window.v.play());
  await waitFor(() => page.evaluate(() => window.nb.isHolding(window.v)), 40000, 'second wait');
  await waitFor(() => page.evaluate(() => !window.nb.isHolding(window.v) && !window.v.paused), 40000, 'goes on by itself');
  console.log('✓ hls.js on a slow link: stall seen, buffer grows while playing, waits for seconds of buffer and goes on; ⏸ in the wait pauses');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.kill();
  fs.rmSync(DIR, { recursive: true, force: true });
}
