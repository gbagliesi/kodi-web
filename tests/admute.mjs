// «Silenzia la pubblicità»: the playlist parser (SCTE-35 DATERANGE, CUE-OUT/IN) and, in the
// browser, a live channel of a marking broadcaster going quiet during a break, with the notice,
// «Riattiva l'audio», and nothing at all when the option is off or the channel doesn't mark ads.
// Run: node tests/admute.mjs   (needs playwright and ffmpeg)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.location = { href: 'https://example.org/' };
const { parsePlaylist, segType, hasMarkers, watch } = await import(path.join(ROOT, 'js/admute.js'));
const iso = (t) => t == null ? null : new Date(t).toISOString();

// ---- parser (playlists copied from Nove/HGTV on 30/11/2026, shortened)
assert.equal(segType('0xFC302E00000000000000FFF00506FFBCE327B000180216435545492A19273B7FFF0000FE0F1000003400000000B7B034C0'), 0x34);
assert.equal(segType('0xFC302700000000000000FFF00506FFBD3C79500011020F435545490BC8B76E7FBF000023000165069E4A'), 0x23);
{
  const p = parsePlaylist(`#EXTM3U
#EXT-X-TARGETDURATION:12
#EXT-X-DATERANGE:ID="1-22-A",START-DATE="2026-11-30T13:57:36.800Z",SCTE35-CMD=0xFC302C00000000000000FFF00506FFBB36BE4000160214435545490BC8B76E7FFF000205BB100000220001EF53F2CF
#EXT-X-DATERANGE:ID="2-34-B",START-DATE="2026-11-30T13:59:45.800Z",PLANNED-DURATION=220.0,SCTE35-OUT=0xFC302E00000000000000FFF00506FFBBE7E5D000180216435545492A2D10477FFF00012E1FC00000340000000000
#EXT-X-DATERANGE:ID="2-34-B",START-DATE="2026-11-30T13:59:45.800Z",END-DATE="2026-11-30T14:03:20.000Z",DURATION=214.2,SCTE35-IN=0xFC30
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:03:18Z
#EXTINF:7.2,
a.mp4
#EXTINF:7.2,
b.mp4`);
  assert.deepEqual(p.breaks.map(b => [b.id, iso(b.start), iso(b.end)]), [['2-34-B', '2026-11-30T13:59:45.800Z', '2026-11-30T14:03:20.000Z']]);
  assert.equal(iso(p.edge), '2026-11-30T14:03:32.400Z');
  assert.equal(p.target, 12);
}
{
  const p = parsePlaylist(`#EXTM3U
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:00:00.000Z
#EXTINF:10,
s1.ts
#EXT-X-CUE-OUT:DURATION=30
#EXTINF:10,
s2.ts
#EXTINF:10,
s3.ts
#EXTINF:10,
s4.ts
#EXT-X-CUE-IN
#EXTINF:10,
s5.ts`);
  assert.deepEqual(p.breaks.map(b => [iso(b.start), iso(b.end)]), [['2026-11-30T14:00:10.000Z', '2026-11-30T14:00:40.000Z']]);
}
{
  const p = parsePlaylist(`#EXTM3U
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:00:20.000Z
#EXT-X-CUE-OUT-CONT:ElapsedTime=20,Duration=60
#EXTINF:10,
s3.ts`);
  assert.deepEqual(p.breaks.map(b => [iso(b.start), iso(b.end)]), [['2026-11-30T14:00:00.000Z', '2026-11-30T14:01:00.000Z']]);
}
// Sky TG24 (30/11/2026): CUE-OUT with ID, then CUE-SPAN on every segment, CUE-IN with ID
{
  const p = parsePlaylist(`#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:28:50.750Z
#EXTINF:2,
s863.ts
#EXT-X-CUE-OUT:DURATION=330,ID=1938627463,CUE="/DAlAAAAAAAAAP/wFAVzjRuHf+/+9bYkkP4BxS+gAAAAAAAAphsSYA=="
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:28:52.750Z
#EXTINF:8,
s864.ts
#EXT-X-CUE-SPAN:TIMEFROMSIGNAL=PT8.00S,ID=1938627463
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:29:00.750Z
#EXTINF:10,
s865.ts`);
  assert.deepEqual(p.breaks.map(b => [b.id, iso(b.start), iso(b.end), b.final]), [['cue-1938627463', '2026-11-30T14:28:52.750Z', '2026-11-30T14:34:22.750Z', true]]);
}
{
  // tuned in during the break: only CUE-SPAN lines, the end is the live edge for now
  const p = parsePlaylist(`#EXTM3U
#EXT-X-MEDIA-SEQUENCE:179606885
#EXT-X-CUE-SPAN:TIMEFROMSIGNAL=PT208.00S,ID=1938627463
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:32:20.750Z
#EXTINF:10,
s885.ts
#EXT-X-CUE-SPAN:TIMEFROMSIGNAL=PT218.00S,ID=1938627463
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:32:30.750Z
#EXTINF:10,
s886.ts`);
  assert.deepEqual(p.breaks.map(b => [b.id, iso(b.start), iso(b.end), b.final]), [['cue-1938627463', '2026-11-30T14:28:52.750Z', '2026-11-30T14:32:40.750Z', false]]);
  // and the CUE-IN closes it
  const q = parsePlaylist(`#EXTM3U
#EXT-X-CUE-SPAN:TIMEFROMSIGNAL=PT308.00S,ID=1938627463
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:34:00.750Z
#EXTINF:10,
s894.ts
#EXT-X-CUE-IN:ID=1938627463
#EXT-X-PROGRAM-DATE-TIME:2026-11-30T14:34:21.950Z
#EXTINF:10,
s897.ts`);
  assert.deepEqual(q.breaks.map(b => [iso(b.start), iso(b.end), b.final]), [['2026-11-30T14:28:52.750Z', '2026-11-30T14:34:21.950Z', true]]);
}
// a programme segment (type 0x10) and an absurd duration are not ad breaks
assert.equal(parsePlaylist(`#EXT-X-DATERANGE:ID="x",START-DATE="2026-11-30T14:00:00Z",PLANNED-DURATION=60,SCTE35-OUT=0xFC302E00000000000000FFF00506FFBCE327B000180216435545492A19273B7FFF0000FE0F1000001000000000\n`).breaks.length, 0);
assert.equal(parsePlaylist(`#EXT-X-DATERANGE:ID="y",START-DATE="2026-11-30T14:00:00Z",PLANNED-DURATION=3600,SCTE35-OUT=0xFC30\n`).breaks.length, 0);
assert.ok(hasMarkers('https://streaming.aurora.enhanced.live/live/x/NOVE/CMAF/index.m3u8'));
assert.ok(hasMarkers('https://p.workers.dev/proxy?url=' + encodeURIComponent('https://hlslive-web-gcdn-skycdn-it.akamaized.net/TACT/12221/web/master.m3u8?hdnts=x')));
assert.ok(!hasMarkers('https://hlslive-web-gcdn-skycdn-it.akamaized.net/TACT/11223/tv8web/master.m3u8'));
assert.ok(!hasMarkers('https://live02-seg.msf.cdn.mediaset.net/live/ch-c5/c5-clr.isml/index.m3u8'));
console.log('ok parser');

// ---- in the browser

// ---- native player with no start date and no usable live window (Android WebView, Fire TV):
// the clock is estimated from the playlist edge minus 3 segments at the start, then currentTime
{
  const now = Date.now();
  const segs = [];
  // 6 s segments, edge = now; a break from now-20s to now+24s
  let t = now - 60000;
  const pl = ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
    `#EXT-X-DATERANGE:ID="b1",START-DATE="${new Date(now - 20000).toISOString()}",PLANNED-DURATION=44,SCTE35-OUT=0xFC30`,
    `#EXT-X-PROGRAM-DATE-TIME:${new Date(t).toISOString()}`];
  for (let i = 0; i < 10; i++) pl.push('#EXTINF:6,', `s${i}.ts`);
  const listeners = {};
  const sk = (a, b) => ({ length: a == null ? 0 : 1, start: () => a, end: () => b });
  for (const [label, seekable] of [['empty', sk()], ['[0,0]', sk(0, 0)], ['infinite', sk(0, Infinity)]]) {
    const v = { muted: false, paused: false, currentTime: 5, readyState: 4, seekable, addEventListener: (e, f) => { listeners[e] = f; }, removeEventListener() {} };
    const states = [];
    const w = watch({ video: v, url: 'https://x.example/live.m3u8', getHls: () => null, onState: (on) => states.push(on), poll: false });
    w.ingest(pl.join('\n'));
    const at = w.playing();
    assert.ok(Math.abs(at - (now - 18000)) < 1500, label + ': estimated 3 segments behind the edge');
    await new Promise(r => setTimeout(r, 650));
    assert.equal(v.muted, true, label + ': muted during the break');
    assert.equal(w.status().clock, 'estimate');
    v.currentTime += 50; // 50 s later in the stream: past the break (ends at now+24s)
    await new Promise(r => setTimeout(r, 650));
    assert.equal(v.muted, false, label + ': sound back after the break');
    w.stop();
  }
  // Fire TV native player: the volume goes to 0 too, and comes back
  {
    const v = { muted: false, paused: false, volume: 0.7, currentTime: 5, readyState: 4, seekable: sk(), addEventListener() {}, removeEventListener() {} };
    const w = watch({ video: v, url: 'https://x.example/live.m3u8', getHls: () => null, onState() {}, poll: false, volume: true });
    w.ingest(pl.join('\n'));
    await new Promise(r => setTimeout(r, 650));
    assert.deepEqual([v.muted, v.volume], [true, 0], 'volume to 0 during the break');
    v.currentTime += 50;
    await new Promise(r => setTimeout(r, 650));
    assert.deepEqual([v.muted, v.volume], [false, 0.7], 'volume back after the break');
    w.stop();
  }
  // a real live window still wins
  const v = { muted: false, paused: false, currentTime: 100, readyState: 4, seekable: sk(70, 130), addEventListener() {}, removeEventListener() {} };
  const w = watch({ video: v, url: 'https://x.example/live.m3u8', getHls: () => null, onState() {}, poll: false });
  w.ingest(pl.join('\n'));
  assert.ok(Math.abs(w.playing() - (now - 30000)) < 1500);
  assert.equal(w.status().clock, 'live window');
  w.stop();
  console.log('ok native clock without start date');
}

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { console.log('ffmpeg non installato: test del browser saltato'); process.exit(0); }
const PORT = 8809;
const BASE = `http://127.0.0.1:${PORT}/`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'salotto-ads-'));
const A = path.join(DIR, 'a.webm');
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=f=440', '-t', '30', '-c:v', 'libvpx', '-c:a', 'libvorbis', '-shortest', A]);

async function waitFor(fn, ms = 10000, what = '') {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('timeout ' + what);
    await new Promise(r => setTimeout(r, 120));
  }
}

// The channel: the <video> gets the webm, the page's fetch gets a playlist whose live edge is
// "now" and with a break from 2 minutes ago to 2 minutes from now (or none, with breakOn = false).
let breakOn = true, playlistHits = 0;
function playlist() {
  const now = Date.now();
  const segs = [0, 1, 2].map(i => `#EXTINF:6,\nseg${i}.ts`).join('\n');
  return '#EXTM3U\n#EXT-X-TARGETDURATION:6\n' +
    (breakOn ? `#EXT-X-DATERANGE:ID="ad-1",START-DATE="${new Date(now - 120000).toISOString()}",PLANNED-DURATION=240.0,SCTE35-OUT=0xFC302E00000000000000FFF00506FFBCE327B000180216435545492A19273B7FFF0000FE0F1000003400000000B7B034C0\n` : '') +
    `#EXT-X-PROGRAM-DATE-TIME:${new Date(now - 18000).toISOString()}\n` + segs + '\n';
}
const CH = 'https://streaming.aurora.enhanced.live/live/test/NOVE/stream'; // no .m3u8: the test video is a webm
const OTHER = 'https://live02-seg.msf.cdn.mediaset.net/live/ch-c5/stream';
const SKY = 'https://hlslive-web-gcdn-skycdn-it.akamaized.net/TACT/12221/web/stream';
// Sky TG24 joined during a break: only CUE-SPAN lines, the end of the break is not known yet
function skyPlaylist() {
  const now = Date.now();
  return '#EXTM3U\n#EXT-X-TARGETDURATION:10\n' + [2, 1, 0].map(i =>
    `#EXT-X-CUE-SPAN:TIMEFROMSIGNAL=PT${60 - i * 10}.00S,ID=42\n#EXT-X-PROGRAM-DATE-TIME:${new Date(now - 30000 - i * 10000).toISOString()}\n#EXTINF:10,\ns${i}.ts`).join('\n') + '\n';
}

const server = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--port', String(PORT), '--host', '127.0.0.1'], { stdio: 'ignore' });
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const errors = [];
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route(/^https:\/\/(raw\.githubusercontent\.com|iptv-org\.github\.io|de1\.api\.radio-browser\.info|archive\.org)\//, r => r.fulfill({ status: 404, body: '' }));
  for (const u of [CH, OTHER, SKY]) {
    await context.route(u, r => {
      if (r.request().resourceType() === 'media') return r.fulfill({ status: 200, contentType: 'video/webm', body: fs.readFileSync(A) });
      playlistHits++;
      return r.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', headers: { 'access-control-allow-origin': '*' }, body: u === SKY ? skyPlaylist() : playlist() });
    });
  }
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE);
  await page.waitForSelector('.hero');
  // like Safari (and hls.js): : the picture's wall-clock time comes from the stream (a minute behind "now")
  await page.evaluate(() => { const v = document.getElementById('video'); v.getStartDate = () => new Date(Date.now() - 60000 - v.currentTime * 1000); });
  const play = (url, label) => page.evaluate(([u, l]) => import('/js/player.js').then(p => p.play({ label: l, type: 'video', live: true }, { url: u, mime: 'video/webm' })), [url, label]);
  const muted = () => page.evaluate(() => document.getElementById('video').muted);
  const playing = () => waitFor(() => page.evaluate(() => document.getElementById('video').currentTime > 0.3), 10000, 'playing');

  // option off (the default): nothing is fetched, nothing changes
  await play(CH, 'Nove'); await playing();
  await page.waitForTimeout(1500);
  assert.equal(playlistHits, 0, 'off: no playlist reads');
  assert.equal(await muted(), false);
  assert.ok(await page.isHidden('#pl-ad'));
  await page.evaluate(() => import('/js/player.js').then(p => p.close()));

  // the option in the settings
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.check('#muteads');
  await page.click('text=Salva');
  assert.equal(await page.evaluate(() => import('/js/storage.js').then(s => s.getAdMute())), true);

  // a channel that doesn't mark its ads: left alone, not even read
  await play(OTHER, 'Canale 5'); await playing();
  await page.waitForTimeout(1500);
  assert.equal(playlistHits, 0, 'unmarked channel: no reads');
  assert.equal(await muted(), false);

  // inside a break: muted, with the notice
  await play(CH, 'Nove'); await playing();
  await waitFor(() => page.isVisible('#pl-ad'), 8000, 'ad notice');
  assert.equal(await muted(), true);
  assert.match(await page.textContent('#pl-ad-text'), /Pubblicità · audio silenziato/);
  assert.ok(playlistHits >= 1);
  // «Riattiva l'audio»: sound back for this break, notice gone and not coming back
  await page.click('#pl-ad-on');
  assert.equal(await muted(), false);
  assert.ok(await page.isHidden('#pl-ad'));
  await page.waitForTimeout(1500);
  assert.equal(await muted(), false);
  assert.ok(await page.isHidden('#pl-ad'));

  // a new break-free channel open: the break is over → sound stays
  await page.evaluate(() => import('/js/player.js').then(p => p.close()));
  breakOn = false;
  await play(CH, 'Nove'); await playing();
  await page.waitForTimeout(1500);
  assert.equal(await muted(), false);
  assert.ok(await page.isHidden('#pl-ad'));

  // Sky TG24 mid-break: muted, but no countdown (the end is not known, it would jump about)
  await page.evaluate(() => import('/js/player.js').then(p => p.close()));
  await play(SKY, 'Sky TG24'); await playing();
  await waitFor(() => page.isVisible('#pl-ad'), 8000, 'sky notice');
  assert.equal(await muted(), true);
  await page.waitForTimeout(1200);
  assert.equal((await page.textContent('#pl-ad-text')).trim(), '\u{1F507} Pubblicità · audio silenziato', 'no countdown');

  // hls.js (computers, Android) hands over the playlists it loads anyway: a channel not in the list
  // that marks a break is muted without reading anything, and remembered for the other devices
  await page.evaluate(() => import('/js/player.js').then(p => p.close()));
  breakOn = true;
  await play(OTHER, 'Canale 5'); await playing();
  const hits = playlistHits;
  const fed = await page.evaluate(async ([pl, other]) => {
    const admute = await import('/js/admute.js');
    const v = document.getElementById('video');
    let found = 0, on = false;
    const w = admute.watch({ video: v, url: other, getHls: () => ({ playingDate: new Date(Date.now() - 60000) }), poll: false,
      onState: (x) => { on = x; }, onFound: () => { found++; admute.remember(other, 'Canale 5'); } });
    w.ingest(pl);
    await new Promise(r => setTimeout(r, 1200));
    const res = { muted: v.muted, on, found, known: admute.hasMarkers(other), list: Object.values(admute.found()).map(e => e.label) };
    w.stop();
    return { ...res, after: v.muted };
  }, [playlist(), OTHER]);
  assert.deepEqual(fed, { muted: true, on: true, found: 1, known: true, list: ['Canale 5'], after: false });
  assert.equal(playlistHits, hits, 'nothing fetched: the playlist came from the player');
  // from now on the native player (iPad, Safari) watches it too, reading the playlist itself
  await page.evaluate(() => import('/js/player.js').then(p => p.close()));
  await play(OTHER, 'Canale 5'); await playing();
  await waitFor(() => page.isVisible('#pl-ad'), 8000, 'found channel watched');
  assert.ok(playlistHits > hits, 'read by itself now');

  // a break, then closing the player: the sound is given back
  await page.evaluate(() => import('/js/player.js').then(p => p.close()));
  breakOn = true;
  await play(CH, 'Nove'); await playing();
  await waitFor(() => page.isVisible('#pl-ad'), 8000, 'ad notice 2');
  assert.equal(await muted(), true);
  await page.evaluate(() => import('/js/player.js').then(p => p.close()));
  assert.equal(await muted(), false, 'sound back after closing');
  assert.ok(await page.isHidden('#pl-ad'));

  assert.deepEqual(errors, []);
  console.log('admute: tutto ok');
} finally {
  await browser.close();
  server.kill();
}
