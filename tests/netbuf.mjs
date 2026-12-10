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

  // 1b) Fire TV player: qualities from the master playlist, lowered after stalls, raised after calm
  const q = await page.evaluate(async () => {
    const nb = await import('/js/netbuf.js');
    localStorage.removeItem('salotto-netbuf-cap2');
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,AVERAGE-BANDWIDTH=700000,RESOLUTION=640x360\nlow/index.m3u8\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"\nhttps://cdn.test/hd.m3u8?t=1\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\n\nmid.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nbackup/mid.m3u8\n';
    const vs = nb.parseVariants(master, 'https://media.test/live/master.m3u8');
    const out = { urls: vs.map(v => v.url), labels: vs.map(nb.variantLabel), none: nb.parseVariants('#EXTM3U\n#EXTINF:4,\na.ts\n', 'https://x/').length };
    out.noCap = nb.chooseVariant(vs, 0).height;
    out.l1 = nb.lowerCap(vs, vs[0]).height; out.cap1 = nb.qualityCap();
    out.l2 = nb.lowerCap(vs, nb.chooseVariant(vs, nb.qualityCap())).height;
    out.l3 = nb.lowerCap(vs, vs[2]);
    // calm for 20 minutes, no stalls: one step back up at the next channel
    localStorage.setItem('salotto-netbuf', JSON.stringify({ bw: 0, at: 0, stalls: [] }));
    const c = JSON.parse(localStorage.getItem('salotto-netbuf-cap2')); c.at -= 21 * 60e3; localStorage.setItem('salotto-netbuf-cap2', JSON.stringify(c));
    return out;
  });
  assert.deepEqual(q.urls, ['https://cdn.test/hd.m3u8?t=1', 'https://media.test/live/mid.m3u8', 'https://media.test/live/low/index.m3u8']);
  assert.deepEqual(q.labels, ['1920×1080', '1280×720', '640×360']);
  assert.equal(q.none, 0, 'a media playlist has no qualities to choose');
  assert.equal(q.noCap, 1080);
  assert.deepEqual([q.l1, q.cap1, q.l2, q.l3], [720, 2500000, 360, null], 'each stall one step down, none below the lowest');
  await page.reload();
  const up = await page.evaluate(async () => {
    const nb = await import('/js/netbuf.js');
    const vs = nb.parseVariants('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nl.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000\nm.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\nh.m3u8\n', 'https://x/');
    nb.startCap(vs); const a = nb.qualityCap();
    const c = JSON.parse(localStorage.getItem('salotto-netbuf-cap2')); c.at -= 21 * 60e3; localStorage.setItem('salotto-netbuf-cap2', JSON.stringify(c));
    return [a, (await import('/js/netbuf.js?again')).qualityCap() >= 0];
  });
  assert.equal(up[0], 2500000, 'after a calm spell: one step back up');
  console.log('✓ Fire TV player: qualities read from the master playlist, one step down per stall, one up after 20 calm minutes');

  // 1b') the proxy's capped master: the audio track stays, higher qualities go, addresses direct
  const { capMaster } = await import(path.join(ROOT, 'cloudflare/worker.js'));
  const m = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="it",DEFAULT=YES,URI="audio/it.m3u8"\n' +
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,URI="iframe.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aac"\nhd.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=960x540,AUDIO="aac"\nsd.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=720x408,AUDIO="aac"\nhttps://other.test/low.m3u8\n';
  const capped = capMaster(m, 'https://media.test/live/master.m3u8', 1800000);
  assert.match(capped, /URI="https:\/\/media\.test\/live\/audio\/it\.m3u8"/, 'separate audio kept, address absolute');
  assert.ok(!/hd\.m3u8|1920x1080|I-FRAME/.test(capped), 'higher quality and trick-play gone');
  assert.match(capped, /\nhttps:\/\/media\.test\/live\/sd\.m3u8\n/);
  assert.match(capped, /https:\/\/other\.test\/low\.m3u8/);
  assert.match(capMaster(m, 'https://media.test/live/master.m3u8', 1000), /low\.m3u8/, 'nothing fits: the lowest stays');
  assert.equal(capMaster('#EXTM3U\n#EXTINF:4,\na.ts\n', 'https://x/', 1e6), null);
  const viaServer = await (await fetch(BASE + 'proxy/live.m3u8?maxbw=1800000&url=' + encodeURIComponent(BASE + 'manifest.webmanifest'))).status;
  assert.ok(viaServer < 500, 'local proxy accepts maxbw');
  console.log('✓ capped master playlist: only the allowed qualities, separate audio kept, segments direct');

  // 1c) a player that freezes without saying so (Fire TV WebView: no 'waiting', no buffer info)
  const frozen = await page.evaluate(async () => {
    const nb = await import('/js/netbuf.js');
    class Fake extends EventTarget {
      constructor() { super(); this.paused = false; this.seeking = false; this.ended = false; this.currentTime = 0; this.readyState = 4; this.buffered = { length: 0 }; }
      pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); } }
      play() { this.paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve(); }
    }
    const v = new Fake();
    let stalls = 0, lower = true;
    const msgs = [];
    nb.guard(v, { onMsg: t => t && msgs.push(t), onStall: () => { stalls++; return lower; } });
    v.dispatchEvent(new Event('playing'));
    // frozen in the first seconds after the start: the player settling, not a stall
    await new Promise(r => setTimeout(r, 4000));
    const settling = stalls;
    let tick = setInterval(() => { v.currentTime += 0.25; }, 250);
    await new Promise(r => setTimeout(r, 5000));
    clearInterval(tick);                       // frozen
    await new Promise(r => setTimeout(r, 4000));
    const first = { stalls, paused: v.paused };
    lower = false;                             // lowest quality already
    v.currentTime += 1;
    await new Promise(r => setTimeout(r, 4000));
    return { settling, first, stalls, holding: nb.isHolding(v), msgs: msgs.length };
  });
  assert.equal(frozen.settling, 0, 'no stall counted while the player starts');
  assert.deepEqual(frozen.first, { stalls: 1, paused: false }, 'freeze seen once; the player lowered the quality');
  assert.equal(frozen.stalls, 2);
  assert.equal(frozen.holding, false, 'buffer unknown (Fire TV): never paused, it lost the sound on the Stick');
  assert.equal(frozen.msgs, 0);
  console.log('✓ a freeze without «waiting» counts as a stall (not while starting): lower quality, no pause when the buffer is unknown');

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
