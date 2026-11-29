// Phone remote end to end: a screen (desktop browser) and a phone talk through the relay of
// cloudflare/worker.js. The relay's Durable Object (RemoteRoom) runs here in Node, wired to the
// browsers' WebSockets with Playwright's routeWebSocket; external services are mocked.
// Run: NODE_PATH=$(npm root -g) node tests/remote.mjs   (SHOTS=dir saves screenshots)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8796;
const BASE = `http://127.0.0.1:${PORT}/`;
const RELAY = 'https://relay.example';
const SHOTS = process.env.SHOTS || '';

const M3U = `#EXTM3U
#EXTINF:-1 tvg-id="Rai1.it" group-title="Generalisti",Rai 1
https://example.org/live/rai1.m3u8
#EXTINF:-1 tvg-id="La7.it" group-title="Generalisti",La7
https://example.org/live/la7.m3u8
#EXTINF:-1 tvg-id="" group-title="News",Notizie 24
https://example.org/live/news.m3u8
`;
const xt = (min) => {
  const d = new Date(Date.now() + min * 60000), p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}00 +0000`;
};
const EPG = `<?xml version="1.0"?><tv>
<programme start="${xt(-30)}" stop="${xt(30)}" channel="Rai1.it"><title>Telegiornale di prova</title><desc>Notizie del giorno</desc></programme>
<programme start="${xt(30)}" stop="${xt(90)}" channel="Rai1.it"><title>Film della sera</title></programme>
<programme start="${xt(-40)}" stop="${xt(20)}" channel="La7.it"><title>Notiziario La7</title></programme>
</tv>`;
function buildGuide() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salotto-epg-'));
  fs.writeFileSync(path.join(dir, 'it.xml'), EPG);
  execFileSync(process.execPath, [path.join(ROOT, 'tools/build-epg.mjs'), path.join(dir, 'it.json'), path.join(dir, 'it.xml')], { env: { ...process.env, EPG_MIN_CHANNELS: '1' } });
  return fs.readFileSync(path.join(dir, 'it.json'), 'utf8');
}
const GUIDE = buildGuide();

const { default: worker, RemoteRoom, SyncStore } = await import(path.join(ROOT, 'cloudflare/worker.js'));
const { DatabaseSync } = await import('node:sqlite');

// ---------------------------------------------------------------- the relay, as on Cloudflare
function fakeCtx() {
  const socks = [];
  return {
    socks,
    acceptWebSocket(ws, tags) { ws.tags = tags; socks.push(ws); },
    getWebSockets(tag) { return socks.filter(s => !s.closed && (!tag || s.tags.includes(tag))); },
    getTags(ws) { return ws.tags; },
  };
}
const rooms = new Map();
const REMOTE = {
  idFromName: (n) => n,
  get: (id) => { if (!rooms.has(id)) rooms.set(id, new RemoteRoom(fakeCtx())); return rooms.get(id); },
};
// the sync store (screens of a group announce themselves there), on node:sqlite
function sqlCtx() {
  const db = new DatabaseSync(':memory:');
  const sql = { exec(q, ...b) { const st = db.prepare(q); const rows = /^\s*SELECT/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows.map(r => ({ ...r })) }; } };
  return { storage: { sql } };
}
const stores = new Map();
const SYNC = { idFromName: (n) => n, get: (id) => { if (!stores.has(id)) stores.set(id, new SyncStore(sqlCtx())); return stores.get(id); } };
const env = { TOKEN: 'tok', REMOTE, SYNC };

/** A browser WebSocket (Playwright route) connected to the Worker. */
async function bridge(route) {
  const url = route.url().replace(/^ws/, 'http');
  let server = null;
  const realPair = globalThis.WebSocketPair, RealResponse = globalThis.Response;
  globalThis.WebSocketPair = function () {
    server = { closed: false, send: (m) => { if (!server.closed) route.send(m); }, close: (code) => { server.closed = true; try { route.close({ code }); } catch { /* gone */ } } };
    return { 0: {}, 1: server };
  };
  globalThis.Response = class extends RealResponse {
    constructor(body, init = {}) { if (init.status === 101) { super(null, { status: 200 }); this.upgraded = true; } else super(body, init); }
  };
  let res;
  try { res = await worker.fetch(new Request(url, { headers: { Upgrade: 'websocket' } }), env); } finally { globalThis.WebSocketPair = realPair; globalThis.Response = RealResponse; }
  if (!res.upgraded) { route.close({ code: 1008, reason: await res.text() }); return; }
  const room = REMOTE.get(new URL(url).searchParams.get('room'));
  route.onMessage((m) => { if (m === 'ping') route.send('pong'); else room.webSocketMessage(server, m); });
  route.onClose((code) => { if (server.closed) return; server.closed = true; room.webSocketClose(server, code); });
}

async function workerUnit() {
  const W = 'https://salotto-proxy.example.workers.dev';
  const call = (q, e) => worker.fetch(new Request(W + q), e);
  assert.equal((await call('/remote/health', {})).status, 501, 'no Durable Object binding: 501');
  assert.equal(await (await call('/remote/health', env)).text(), 'ok');
  assert.equal((await call('/remote/ws?room=abcdefghijklmnopqrstuv&role=tv', env)).status, 401, 'token required');
  assert.equal((await call('/remote/ws?token=tok&room=short&role=tv', env)).status, 400, 'room id checked');
  // relay: the TV's messages go to the remotes and back, never to the sender's own side
  const room = new RemoteRoom(fakeCtx());
  const sock = (tag) => { const s = { got: [], closed: false, send: (m) => s.got.push(m), close() { s.closed = true; } }; room.ctx.acceptWebSocket(s, [tag]); return s; };
  const tv = sock('tv'), r1 = sock('remote'), r2 = sock('remote');
  room.webSocketMessage(r1, '{"t":"cmd","c":"zap"}');
  room.webSocketMessage(tv, '{"t":"state"}');
  assert.deepEqual(tv.got, ['{"t":"cmd","c":"zap"}']);
  assert.deepEqual(r1.got, ['{"t":"state"}']);
  assert.deepEqual(r2.got, ['{"t":"state"}']);
  room.webSocketClose(r2, 1006);
  assert.equal(r2.closed, true);
  assert.deepEqual(JSON.parse(tv.got.at(-1)), { t: 'peers', tv: 1, remotes: 1 });
  console.log('✓ worker: remote relay (health, token, room id, TV ↔ phones)');
}

async function mock(context) {
  await context.route(BASE + 'epg/it.json', r => r.fulfill({ status: 200, contentType: 'application/json', body: GUIDE }));
  await context.route(RELAY + '/remote/health', r => r.fulfill({ status: 200, body: 'ok', headers: { 'access-control-allow-origin': '*' } }));
  // add-on downloads, direct or through the proxy
  await context.route(/^https:\/\/(raw\.githubusercontent\.com|iptv-org\.github\.io)\//, r => r.fulfill({ status: 200, contentType: 'audio/x-mpegurl', body: M3U, headers: { 'access-control-allow-origin': '*' } }));
  await context.route(RELAY + '/proxy**', (r) => {
    const target = new URL(r.request().url()).searchParams.get('url') || '';
    if (/raw\.githubusercontent\.com|iptv-org\.github\.io/.test(target)) return r.fulfill({ status: 200, contentType: 'audio/x-mpegurl', body: M3U, headers: { 'access-control-allow-origin': '*' } });
    if (target === '' && /\/proxy\/health/.test(r.request().url())) return r.fulfill({ status: 200, body: 'ok', headers: { 'access-control-allow-origin': '*' } });
    return r.fulfill({ status: 404, body: '', headers: { 'access-control-allow-origin': '*' } });
  });
  await context.route(/^https:\/\/(example\.org|de1\.api\.radio-browser\.info|archive\.org|www\.gstatic\.com)\//, r => r.fulfill({ status: 404, body: '' }));
  await context.route('https://cdn.jsdelivr.net/**', r => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'window.Hls={isSupported:()=>true,Events:{ERROR:"e"},ErrorTypes:{},prototype:{}};window.Hls=Object.assign(function(){return{on(){},loadSource(u){window.__hlsSrc=u},attachMedia(){},destroy(){},stopLoad(){},startLoad(){}}},window.Hls);' }));
  await context.routeWebSocket(/\/remote\/ws/, bridge);
  await context.route(RELAY + '/sync**', async (r) => {
    const q = r.request();
    if (q.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'Content-Type' } });
    const res = await worker.fetch(new Request(q.url(), { method: q.method(), body: q.postData() || undefined, headers: { 'Content-Type': 'application/json' } }), env);
    r.fulfill({ status: res.status, contentType: 'application/json', body: await res.text(), headers: { 'access-control-allow-origin': '*' } });
  });
  await context.route(RELAY + '/remote/status**', async (r) => {
    const res = await worker.fetch(new Request(r.request().url()), env);
    r.fulfill({ status: res.status, contentType: 'application/json', body: await res.text(), headers: { 'access-control-allow-origin': '*' } });
  });
}

async function waitFor(fn, ms = 8000, what = '') {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('timeout ' + what);
    await new Promise(r => setTimeout(r, 100));
  }
}

async function uiTests() {
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--port', String(PORT), '--host', '127.0.0.1'], { stdio: 'ignore' });
  const browser = await chromium.launch();
  const errors = [];
  try {
    await waitFor(() => fetch(BASE).then(r => r.ok).catch(() => false), 8000, 'server');
    // ---- the screen
    const tvCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    await mock(tvCtx);
    await tvCtx.addInitScript(([relay]) => {
      if (!localStorage.getItem('salotto:settings')) localStorage.setItem('salotto:settings', JSON.stringify({ proxyUrl: relay, proxyToken: 'tok' }));
    }, [RELAY]);
    const tv = await tvCtx.newPage();
    tv.on('pageerror', e => errors.push('tv: ' + e.message));
    await tv.goto(BASE + '#/settings');
    await tv.click('text=Collega il cellulare');
    await tv.waitForSelector('.qr-box svg');
    const link = await tv.inputValue('.remote-link');
    const pair = new URLSearchParams(new URL(link).hash.slice(1));
    assert.equal(pair.get('w'), RELAY);
    assert.equal(pair.get('t'), 'tok');
    assert.match(pair.get('r'), /^[A-Za-z0-9_-]{24}$/);
    assert.ok(link.startsWith(BASE + 'remote/#'), link);
    await waitFor(() => tv.textContent('#remote-status').then(t => /in attesa/.test(t)), 8000, 'tv connected');
    if (SHOTS) await tv.screenshot({ path: path.join(SHOTS, 'remote-pair.png') });
    console.log('✓ pairing page: QR code and link with room, Worker and token');

    // ---- the phone
    const phoneCtx = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block' });
    await mock(phoneCtx);
    const ph = await phoneCtx.newPage();
    ph.on('pageerror', e => errors.push('phone: ' + e.message));
    await ph.goto(link);
    await waitFor(() => ph.getAttribute('#r-dot', 'class').then(c => /\bon\b/.test(c)), 8000, 'phone online');
    await waitFor(() => tv.textContent('#remote-status').then(t => /1 cellulare/.test(t)), 8000, 'tv sees phone');
    assert.match(await ph.textContent('#r-name'), /Linux|Mac|PC|Salotto/);
    assert.match(await ph.textContent('#r-title'), /Nessun video/);
    // installable on Android as its own app, separate from Salotto: own folder, id and scope
    const man = await ph.evaluate(async () => { const l = document.querySelector('link[rel=manifest]'); return l && (await fetch(l.href)).json(); });
    assert.equal(man.start_url, './');
    assert.equal(man.scope, './');
    assert.equal(man.id, '/kodi-web/remote/');
    const main = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
    assert.equal(main.id, '/kodi-web/');
    assert.notEqual(main.id, man.id);
    // old links (remote.html#…) still open the remote
    const old = await phoneCtx.newPage();
    await old.goto(link.replace('remote/#', 'remote.html#'));
    await old.waitForURL(/\/remote\/#r=/);
    await old.close();
    assert.equal(man.display, 'standalone');
        console.log('✓ phone connects; the screen shows it is paired');

    // channels with now/next, tap opens the channel on the screen
    await ph.click('.r-tabbtn[data-tab=channels]');
    await ph.waitForSelector('.r-ch-name:has-text("Rai 1")');
    await waitFor(() => ph.textContent('#r-chlist').then(t => t.includes('Telegiornale di prova')), 8000, 'now on air in list');
    if (SHOTS) await ph.screenshot({ path: path.join(SHOTS, 'remote-channels.png') });
    await ph.click('.r-ch-main:has-text("Rai 1")');
    await waitFor(() => tv.evaluate(() => window.salotto.player.isOpen()), 8000, 'player open');
    await waitFor(() => tv.textContent('#pl-title').then(t => t.includes('Rai 1')));
    await waitFor(() => ph.textContent('#r-title').then(t => t === 'Rai 1'), 8000, 'phone shows channel');
    await waitFor(() => ph.textContent('#r-prog').then(t => t.includes('Telegiornale di prova')));
    // the screen loads the guide too, even if the channel was opened straight from the phone
    await waitFor(() => tv.textContent('#pl-prog').then(t => t.includes('Telegiornale di prova')), 8000, 'programme on the screen');
    console.log('✓ channel list on the phone opens the channel on the screen, now playing shown');

    // channel up
    await ph.dispatchEvent('.r-rocker [data-cmd=zap][data-d="1"]', 'pointerdown');
    await ph.dispatchEvent('.r-rocker [data-cmd=zap][data-d="1"]', 'pointerup');
    await waitFor(() => tv.textContent('#pl-title').then(t => t.includes('La7')), 8000, 'zapped');
    await waitFor(() => ph.textContent('#r-title').then(t => t === 'La7'));
    // number pad
    await ph.click('#r-keypad-btn');
    await ph.click('.r-kp button:has-text("1")');
    await ph.click('.r-kp button:has-text("OK")');
    await waitFor(() => tv.textContent('#pl-title').then(t => t.includes('Rai 1')), 8000, 'number');
    console.log('✓ CH ▲ and channel number from the phone');

    // volume and mute
    await ph.dispatchEvent('#r-volrock [data-d="-5"]', 'pointerdown');
    await ph.dispatchEvent('#r-volrock [data-d="-5"]', 'pointerup');
    await waitFor(() => tv.evaluate(() => Math.abs(document.getElementById('video').volume - 0.95) < 0.001), 5000, 'volume');
    await waitFor(() => ph.textContent('#r-vollbl').then(t => t === '95%'));
    await ph.click('#r-mute');
    await waitFor(() => tv.evaluate(() => document.getElementById('video').muted), 5000, 'muted');
    await waitFor(() => ph.textContent('#r-vollbl').then(t => t === 'MUTO'));
    await ph.click('#r-mute');
    await waitFor(() => tv.evaluate(() => !document.getElementById('video').muted));
    console.log('✓ volume and mute');

    // arrows like a TV remote: controls hidden → ▲▼ change channel; OK shows the controls,
    // then ▲▼ move among them without changing channel; Back hides them again
    // the screen's window in the background: focus() does nothing and the document has no focus
    const background = (on) => tv.evaluate((on) => {
      const h = window.salotto.focusHooks;
      if (on) { window.__nf = window.__nf || h.focus; document.activeElement?.blur(); h.focus = function () {}; h.hasFocus = () => false; }
      else { h.focus = window.__nf; h.hasFocus = () => document.hasFocus(); }
    }, on);
    const press = async (sel) => { await ph.dispatchEvent(sel, 'pointerdown'); await ph.dispatchEvent(sel, 'pointerup'); };
    const titleNow = () => tv.textContent('#pl-title');
    await tv.evaluate(() => { document.activeElement?.blur(); document.getElementById('player-ui').classList.add('idle'); });
    const before = await titleNow();
    await press('.r-dpad .up');
    await waitFor(() => titleNow().then(t => t !== before), 5000, 'd-pad zaps when the controls are hidden');
    await waitFor(() => tv.evaluate(() => !document.getElementById('pl-msg').textContent.startsWith('Sintonizzo')), 5000);
    // controls shown by the mouse (not by the phone): the first OK must not press ⏯
    await tv.evaluate(() => {
      const v = document.getElementById('video'); window.__pp = 0;
      v.play = () => { window.__pp++; return Promise.resolve(); }; v.pause = () => { window.__pp++; };
      document.getElementById('pl-play').focus();
    });
    await tv.mouse.move(600, 300); await tv.mouse.move(640, 320);
    await ph.click('.r-dpad .ok');
    await waitFor(() => tv.evaluate(() => !document.getElementById('player-ui').classList.contains('idle') && document.activeElement?.id === 'pl-play'), 5000, 'OK shows controls');
    assert.equal(await tv.evaluate(() => window.__pp), 0, 'first OK only opens the menu');
    await ph.click('.r-dpad .ok');
    await waitFor(() => tv.evaluate(() => window.__pp === 1), 5000, 'second OK presses ⏯');
    const shown = await titleNow();
    await press('.r-dpad .down');
    await press('.r-dpad .up');
    await new Promise(r => setTimeout(r, 900));
    assert.equal(await titleNow(), shown, 'with the controls shown the arrows do not change channel');
    assert.equal(await tv.evaluate(() => document.getElementById('player').contains(document.activeElement)), true);
    await ph.click('[data-key=Back]');
    await waitFor(() => tv.evaluate(() => document.getElementById('player-ui').classList.contains('idle')), 5000, 'Back hides controls');
    assert.equal(await tv.evaluate(() => window.salotto.player.isOpen()), true);
    console.log('✓ phone arrows: zap with controls hidden, navigate the controls after OK, Back hides them');

    // full screen: entered at once or after a tap on the screen, left from the phone
    await ph.click('#r-fs');
    await waitFor(() => tv.evaluate(() => !!document.fullscreenElement || !document.getElementById('fs-hint').hidden), 5000, 'fs asked');
    if (!await tv.evaluate(() => !!document.fullscreenElement)) await tv.mouse.click(5, 400);
    await waitFor(() => tv.evaluate(() => document.fullscreenElement === document.documentElement), 5000, 'fullscreen');
    await waitFor(() => ph.textContent('#r-fs small').then(t => t === 'Esci'));
    await ph.click('#r-fs');
    await waitFor(() => tv.evaluate(() => !document.fullscreenElement), 5000, 'fullscreen off');
    await waitFor(() => ph.textContent('#r-fs small').then(t => t === 'Intero'));
    console.log('✓ full screen on and off from the phone');

    // A/V sync box follows the player; channel list / info on the screen
    assert.equal(await ph.isVisible('#r-av'), true);
    await ph.click('[data-cmd=info]');
    await waitFor(() => tv.isVisible('#pl-epg'), 5000, 'info on screen');
    if (SHOTS) await ph.screenshot({ path: path.join(SHOTS, 'remote-pad.png') });

    // the screen's window in the background: focus() does nothing there. With the info or the
    // channel list open, the phone's ▲▼ still move inside them and never change channel
    await ph.click('[data-key=Back]');
    await waitFor(() => tv.evaluate(() => document.getElementById('pl-epg').hidden), 5000);
    await background(true);
    await ph.click('[data-cmd=info]');
    await waitFor(() => tv.isVisible('#pl-epg'), 5000, 'info on screen');
    const inBox = () => tv.evaluate(() => !!document.querySelector('#pl-epg .rsel'));
    await waitFor(inBox, 5000, 'info highlighted');
    const inInfo = await titleNow();
    await press('.r-dpad .down');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await inBox(), true, 'down stays inside the info');
    await new Promise(r => setTimeout(r, 600));
    assert.equal(await titleNow(), inInfo, 'info open: ▼ does not change channel');
    await ph.click('[data-key=Back]');
    await waitFor(() => tv.evaluate(() => document.getElementById('pl-epg').hidden), 5000, 'Back closes the info');
    await ph.click('[data-cmd=panel]');
    await waitFor(() => tv.isVisible('#pl-channels'), 5000, 'list on screen');
    await waitFor(() => tv.evaluate(() => document.querySelector('.rsel')?.classList.contains('current')), 5000, 'list starts on the current channel');
    const last = await tv.evaluate(() => document.querySelector('.rsel') === document.querySelector('#pl-chitems').lastElementChild);
    await press(last ? '.r-dpad .up' : '.r-dpad .down');
    await waitFor(() => tv.evaluate(() => { const r = document.querySelector('.rsel'); return r && r.classList.contains('ch-row') && !r.classList.contains('current'); }), 5000, 'arrow moves in the list');
    await new Promise(r => setTimeout(r, 600));
    assert.equal(await titleNow(), inInfo, 'list open: the arrow does not change channel');
    const picked = await tv.evaluate(() => document.querySelector('.rsel .ch-name').textContent);
    await ph.click('.r-dpad .ok');
    await waitFor(() => titleNow().then(t => t.includes(picked)), 5000, 'OK opens the highlighted channel');
    await background(false);
    await waitFor(() => tv.evaluate(() => !document.getElementById('pl-msg').textContent.startsWith('Sintonizzo')), 5000);
    console.log('✓ window in the background: ▲▼ move in the info and the channel list, OK opens the channel');

    // guide tab
    await ph.click('.r-tabbtn[data-tab=guide]');
    await ph.waitForSelector('.r-g-title:has-text("Telegiornale di prova")');
    await ph.click('.r-chip:has-text("Dopo")');
    await ph.waitForSelector('.r-g-title:has-text("Film della sera")');
    await ph.click('.r-g:has-text("Film della sera")');
    await ph.waitForSelector('.r-sheet-box h2:has-text("Film della sera")');
    if (SHOTS) await ph.screenshot({ path: path.join(SHOTS, 'remote-guide.png') });
    await ph.click('#r-sheet-close');
    await ph.click('.r-chip:has-text("Adesso")');
    await ph.click('.r-wide:has-text("Mostra la guida")');
    await waitFor(() => tv.evaluate(() => location.hash.startsWith('#/guide')), 5000, 'guide on screen');
    console.log('✓ guide on the phone (now / later, details) and on the screen');

    // arrows + OK + Back drive the screen's menus
    await ph.click('.r-tabbtn[data-tab=remote]');
    await waitFor(() => tv.evaluate(() => !window.salotto.player.isOpen()));
    await ph.click('[data-go=""]');
    await waitFor(() => tv.evaluate(() => location.hash === '#/'), 5000, 'home');
    await ph.dispatchEvent('.r-dpad .down', 'pointerdown');
    await ph.dispatchEvent('.r-dpad .down', 'pointerup');
    await waitFor(() => tv.evaluate(() => document.body.classList.contains('kbd-nav') && document.activeElement && document.activeElement !== document.body), 5000, 'focus moved');
    for (let i = 0; i < 2 && await tv.evaluate(() => /Home/.test(document.activeElement.textContent)); i++) {
      await ph.dispatchEvent('.r-dpad .down', 'pointerdown');
      await ph.dispatchEvent('.r-dpad .down', 'pointerup');
      await new Promise(r => setTimeout(r, 300));
    }
    const focused = await tv.evaluate(() => document.activeElement.textContent.trim());
    await ph.click('.r-dpad .ok');
    await waitFor(() => tv.evaluate(() => location.hash !== '#/' || !document.getElementById('modal').hidden), 5000, 'OK pressed ' + focused);
    await ph.click('[data-key=Back]');
    await waitFor(() => tv.evaluate(() => (location.hash === '#/' || location.hash === '') && document.getElementById('modal').hidden), 5000, 'back');
    console.log('✓ arrows, OK and Back move around the screen (' + focused + ')');

    // the same with the window in the background and no video: the highlight moves, OK opens
    await background(true);
    const vf = () => tv.evaluate(() => { const v = document.querySelector('.vfocus'); return v ? v.textContent.trim().slice(0, 40) : ''; });
    await press('.r-dpad .down');
    await waitFor(() => vf().then(Boolean), 5000, 'background: highlight shown');
    const vf1 = await vf();
    await press('.r-dpad .down');
    await waitFor(() => vf().then(t => t && t !== vf1), 5000, 'background: highlight moves');
    const at = await tv.evaluate(() => location.hash);
    await ph.click('.r-dpad .ok');
    await waitFor(() => tv.evaluate((at) => location.hash !== at || !document.getElementById('modal').hidden, at), 5000, 'background: OK opens ' + await vf());
    await ph.click('[data-key=Back]');
    await waitFor(() => tv.evaluate(() => (location.hash === '#/' || location.hash === '') && document.getElementById('modal').hidden), 5000, 'background: back');
    // TV guide on the screen: the arrows move among the programmes
    await ph.click('[data-go=guide]');
    await waitFor(() => tv.evaluate(() => location.hash.startsWith('#/guide') && !!document.querySelector('.gcell')), 8000, 'guide');
    await new Promise(r => setTimeout(r, 300));
    await press('.r-dpad .down');
    await waitFor(() => tv.evaluate(() => !!document.querySelector('.gcell.vfocus, .gch.vfocus, .vfocus')), 5000, 'background: highlight in the guide');
    const g1 = await vf();
    await press('.r-dpad .up');
    await waitFor(() => vf().then(t => t && t !== g1), 5000, 'background: highlight moves in the guide from ' + g1);
    const g2 = await vf();
    await background(false);
    await ph.click('[data-go=""]');
    await waitFor(() => tv.evaluate(() => location.hash === '#/'), 5000, 'home');
    console.log('✓ window in the background, no video: arrows and OK on Home and in the TV guide (' + vf1 + ' → … ; ' + g1 + ' → ' + g2 + ')');

    // stop from the phone
    await ph.click('.r-tabbtn[data-tab=channels]');
    await ph.click('.r-ch-main:has-text("La7")');
    await waitFor(() => tv.evaluate(() => window.salotto.player.isOpen()), 8000, 'reopen');
    await ph.click('.r-tabbtn[data-tab=remote]');
    await ph.click('[data-cmd=stop]');
    await waitFor(() => tv.evaluate(() => !window.salotto.player.isOpen()), 5000, 'stopped');
    await waitFor(() => ph.textContent('#r-title').then(t => /Nessun video/.test(t)));
    console.log('✓ stop');

    // list of screens: the current one is on, a second (switched off) one added by link
    await ph.click('.r-tabbtn[data-tab=screens]');
    await ph.waitForSelector('#r-scrlist .r-scr.current :text("acceso")');
    const other = link.replace(/r=[^&]+/, 'r=AAAAAAAAAAAAAAAAAAAAAAAA').replace(/n=[^&]+/, 'n=Camera');
    await ph.fill('#r-addlink', other);
    await ph.click('#r-addbtn');
    await waitFor(() => ph.textContent('#r-name').then(t => t === 'Camera'), 5000, 'switched to new screen');
    await ph.click('.r-tabbtn[data-tab=screens]');
    await ph.waitForSelector('#r-scrlist .r-scr.current :text("spento")');
    await ph.waitForSelector('#r-scrlist .r-scr:not(.current) :text("acceso")');
    // rename (only on this phone) and reorder
    await ph.click('#r-scrlist .r-scr.current [aria-label="Rinomina o rimuovi"]');
    await ph.fill('.r-name-input', 'Camera da letto');
    await ph.click('text=Salva il nome');
    await waitFor(() => ph.textContent('#r-name').then(t => t === 'Camera da letto'), 5000, 'renamed');
    await ph.click('#r-scrlist .r-scr.current [aria-label="Sposta su"]');
    const order = await ph.$$eval('#r-scrlist .r-ch-name', a => a.map(x => x.textContent));
    assert.equal(order[0], 'Camera da letto');
    const saved = await ph.evaluate(() => JSON.parse(localStorage.getItem('salotto-remote:screens')).map(s => s.label || s.name));
    assert.equal(saved[0], 'Camera da letto');
    if (SHOTS) await ph.screenshot({ path: path.join(SHOTS, 'remote-screens.png') });
    await ph.click('#r-scrlist .r-scr:not(.current) .r-ch-main');
    await waitFor(() => ph.getAttribute('#r-dot', 'class').then(c => /\bon\b/.test(c)), 8000, 'back on first screen');
    assert.equal(await ph.isVisible('#tab-remote'), true);
    assert.match(await ph.textContent('#r-version'), /Versione v\d+\.\d+\.\d+/);
    assert.equal(await ph.locator('#tab-screens #r-update').count(), 1);
    console.log('✓ screens tab: on/off status, add by link, rename, reorder, switch');

    // the phone remembers the screen without the address
    const ph2 = await phoneCtx.newPage();
    await ph2.goto(BASE + 'remote/');
    await waitFor(() => ph2.getAttribute('#r-dot', 'class').then(c => /\bon\b/.test(c)), 8000, 'remembered');
    assert.match(ph2.url(), /#r=/);
    await ph2.close();
    // unpair: a new room, the old link stops working
    tv.on('dialog', d => d.accept());
    await tv.goto(BASE + '#/remote');
    await tv.waitForSelector('.qr-box svg');
    await tv.click('text=Scollega tutti i cellulari');
    await tv.click('#modal .btn.danger');
    await waitFor(() => tv.inputValue('.remote-link').then(v => v !== link), 5000, 'new link');
    await waitFor(() => ph.getAttribute('#r-dot', 'class').then(c => /\bwait\b/.test(c)), 8000, 'old pairing offline');
    console.log('✓ phone remembers the screen; «Scollega» makes a new code');

    // own entry in the side menu; switched off it stays off until «Accendi»
    await tv.goto(BASE + '#/');
    await tv.click('#menu .menu-item[aria-label="Telecomando"]');
    await tv.waitForSelector('.qr-box svg');
    await tv.click('text=Spegni il telecomando');
    await tv.waitForSelector('text=Accendi il telecomando');
    await waitFor(() => ph.getAttribute('#r-dot', 'class').then(c => !/\bon\b/.test(c)), 8000, 'screen off');
    await tv.reload();
    await tv.waitForSelector('text=Accendi il telecomando');
    await tv.click('text=Accendi il telecomando');
    await tv.waitForSelector('.qr-box svg');
    console.log('✓ «Telecomando» in the side menu; off stays off until «Accendi»');

    // unpaired phone
    const fresh = await browser.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
    await mock(fresh);
    const ph3 = await fresh.newPage();
    await ph3.goto(BASE + 'remote/');
    assert.equal(await ph3.isVisible('#r-unpaired'), true);
    // iPhone: no manifest (the Home-screen app keeps the address); add a screen by pasting its link
    assert.equal(await ph3.evaluate(() => !!document.querySelector('link[rel=manifest]')), false);
    assert.match(await ph3.textContent('#r-installhint'), /Aggiungi alla schermata Home/);
    const cur = await tv.inputValue('.remote-link');
    await ph3.fill('#r-addlink0', cur);
    await ph3.click('#r-addbtn0');
    await waitFor(() => ph3.getAttribute('#r-dot', 'class').then(c => /\bon\b/.test(c)), 8000, 'iphone paired by link');
    await fresh.close();

    // QR reader: the camera (a canvas stream showing the screen's QR code) pairs the phone;
    // a photo of some other QR code is refused. Chromium on Linux has no BarcodeDetector: jsQR reads it.
    const camCtx = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block' });
    await mock(camCtx);
    await camCtx.addInitScript(([text, base]) => {
      navigator.mediaDevices.getUserMedia = async () => {
        const { default: qrcode } = await import(base + 'js/vendor/qrcode.js');
        const q = qrcode(0, 'M'); q.addData(text); q.make();
        const n = q.getModuleCount(), cell = 6, pad = 24, size = n * cell + pad * 2;
        const c = document.createElement('canvas'); c.width = 640; c.height = 480;
        const g = c.getContext('2d');
        const draw = () => {
          g.fillStyle = '#888'; g.fillRect(0, 0, 640, 480);
          const x0 = (640 - size) / 2, y0 = (480 - size) / 2;
          g.fillStyle = '#fff'; g.fillRect(x0, y0, size, size); g.fillStyle = '#000';
          for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) g.fillRect(x0 + pad + k * cell, y0 + pad + r * cell, cell, cell);
        };
        draw(); setInterval(draw, 100);
        window.__camOn = true;
        const st = c.captureStream(10);
        for (const t of st.getTracks()) { const stop = t.stop.bind(t); t.stop = () => { window.__camOn = false; stop(); }; }
        return st;
      };
    }, [cur, BASE]);
    const ph4 = await camCtx.newPage();
    ph4.on('pageerror', e => errors.push('phone4: ' + e.message));
    await ph4.goto(BASE + 'remote/');
    assert.equal(await ph4.evaluate(() => 'BarcodeDetector' in window), false);
    // a photo of a QR code that is not Salotto's
    await ph4.click('#r-scanbtn0');
    await ph4.waitForSelector('.r-qr-video');
    const png = await ph4.evaluate(async (base) => {
      const { default: qrcode } = await import(base + 'js/vendor/qrcode.js');
      const q = qrcode(0, 'M'); q.addData('https://example.org/altro'); q.make();
      return q.createDataURL(8, 32);
    }, BASE);
    await ph4.setInputFiles('#r-sheet input[type=file]', { name: 'qr.gif', mimeType: 'image/gif', buffer: Buffer.from(png.split(',')[1], 'base64') });
    // the camera may pair first: either the refusal note or the pairing is fine, both mean the reader works
    await waitFor(() => ph4.getAttribute('#r-dot', 'class').then(c => /\bon\b/.test(c)), 10000, 'phone paired by the camera QR');
    assert.equal(await ph4.isVisible('#r-sheet'), false);
    assert.equal(await ph4.evaluate(() => window.__camOn), false, 'camera released');
    assert.equal(await ph4.evaluate(() => !!window.jsQR), true);
    await camCtx.close();

    // photo only (no camera): a QR that is not Salotto's is refused with a note
    const photoCtx = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block' });
    await mock(photoCtx);
    await photoCtx.addInitScript(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' })); });
    const ph5 = await photoCtx.newPage();
    ph5.on('pageerror', e => errors.push('phone5: ' + e.message));
    await ph5.goto(BASE + 'remote/');
    await ph5.click('#r-scanbtn0');
    await waitFor(() => ph5.textContent('#r-sheet').then(t => /permesso/.test(t)), 4000, 'camera refused note');
    await ph5.setInputFiles('#r-sheet input[type=file]', { name: 'qr.gif', mimeType: 'image/gif', buffer: Buffer.from(png.split(',')[1], 'base64') });
    await waitFor(() => ph5.textContent('#r-sheet').then(t => /non è quello di Salotto/.test(t)), 8000, 'foreign QR refused');
    assert.equal(await ph5.isVisible('#r-unpaired'), true);
    await photoCtx.close();
    console.log('✓ QR reader: camera pairs the phone (jsQR fallback), camera released, foreign QR refused, photo works without camera');
    assert.deepEqual(errors, []);
    console.log('✓ installable: manifest on Android, «Add to Home Screen» + paste link on iPhone');
    console.log('✓ no page errors');
  } finally {
    await browser.close();
    server.kill();
  }
}

// Two screens of the group «casa»: a phone paired with one finds the other by itself; removed by
// hand it stays away; a screen that switches its remote off (or whose entry an old Salotto deletes)
// stays on the phones that found it.
async function groupTests() {
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js'), '--port', String(PORT), '--host', '127.0.0.1'], { stdio: 'ignore' });
  const browser = await chromium.launch();
  const errors = [];
  const ROOM_A = 'aaaaaaaaaaaaaaaaaaaaaaaa', ROOM_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  try {
    await waitFor(() => fetch(BASE).then(r => r.ok).catch(() => false), 8000, 'server');
    const screenAt = async (room, name) => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
      await mock(ctx);
      await ctx.addInitScript(([relay, room, name]) => {
        if (!localStorage.getItem('salotto:settings')) localStorage.setItem('salotto:settings', JSON.stringify({ proxyUrl: relay, proxyToken: 'tok' }));
        if (!localStorage.getItem('salotto:remote')) localStorage.setItem('salotto:remote', JSON.stringify({ room, name, enabled: true }));
      }, [RELAY, room, name]);
      const p = await ctx.newPage();
      p.on('pageerror', e => errors.push(name + ': ' + e.message));
      await p.goto(BASE + '#/remote');
      await p.waitForSelector('.qr-box svg');
      return { ctx, p };
    };
    const A = await screenAt(ROOM_A, 'Salotto grande');
    const B = await screenAt(ROOM_B, 'Cucina');
    const inStore = () => Object.keys(Object.fromEntries((SYNC.get('sync:casa').sql.exec('SELECT id FROM entries WHERE v IS NOT NULL').toArray()).map(r => [r.id, 1])));
    await waitFor(() => inStore().includes('screen/' + ROOM_A) && inStore().includes('screen/' + ROOM_B), 15000, 'screens announced');
    const link = await A.p.inputValue('.remote-link');
    assert.equal(new URLSearchParams(new URL(link).hash.slice(1)).get('g'), 'casa');
    assert.match(await A.p.textContent('.remote-page'), /gruppo «casa»/);
    // each screen knows the other one too, so an older copy never deletes it
    await waitFor(() => B.p.evaluate((a) => !!JSON.parse(localStorage.getItem('salotto:screens') || '{}')[a], ROOM_A), 15000, 'B knows A');

    const phoneCtx = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block' });
    await mock(phoneCtx);
    const ph = await phoneCtx.newPage();
    ph.on('pageerror', e => errors.push('phone: ' + e.message));
    const list = () => ph.evaluate(() => JSON.parse(localStorage.getItem('salotto-remote:screens') || '[]'));
    await ph.goto(link);
    await waitFor(async () => (await list()).length === 2, 8000, 'other screen found');
    const b = (await list()).find(s => s.room === ROOM_B);
    assert.deepEqual({ ...b }, { room: ROOM_B, base: RELAY, token: 'tok', name: 'Cucina', g: 'casa', synced: true });
    await ph.click('.r-tabbtn[data-tab=screens]');
    await waitFor(() => ph.textContent('#r-scrlist').then(t => /Cucina/.test(t) && /dal gruppo «casa»/.test(t)), 8000, 'shown in list');
    if (SHOTS) await ph.screenshot({ path: path.join(SHOTS, 'remote-group.png') });
    // the found screen can be controlled
    await ph.click('.r-ch-main:has-text("Cucina")');
    await waitFor(() => ph.getAttribute('#r-dot', 'class').then(c => /\bon\b/.test(c)), 8000, 'B online');
    assert.equal(await ph.textContent('#r-name'), 'Cucina');
    console.log('✓ group: a phone paired with one screen finds and controls the others of the group');

    // an older pairing (no group in the link) learns it from the screen
    const old = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block' });
    await mock(old);
    const ph2 = await old.newPage();
    ph2.on('pageerror', e => errors.push('phone2: ' + e.message));
    await ph2.goto(link.replace(/&g=casa/, ''));
    await waitFor(() => ph2.evaluate(() => JSON.parse(localStorage.getItem('salotto-remote:screens') || '[]').length === 2), 10000, 'old pairing finds B');
    console.log('✓ group: a pairing from before 0.30 learns the group from the screen');

    // «Apri il telecomando» in the settings of A: the remote on that device finds B, not A itself
    await A.p.goto(BASE + '#/settings');
    const open = await A.p.getAttribute('#open-remote', 'href');
    assert.match(open, /remote\/#w=.*&g=casa&me=a+/);
    const self = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    await mock(self);
    const ph3 = await self.newPage();
    ph3.on('pageerror', e => errors.push('phone3: ' + e.message));
    await ph3.goto(open);
    await waitFor(() => ph3.textContent('#r-name').then(t => t === 'Cucina'), 8000, 'opened remote controls B');
    assert.deepEqual((await ph3.evaluate(() => JSON.parse(localStorage.getItem('salotto-remote:screens')))).map(s => s.room), [ROOM_B]);
    assert.doesNotMatch(ph3.url(), /me=/);
    await ph3.reload();
    await waitFor(() => ph3.getAttribute('#r-dot', 'class').then(c => /\bon\b/.test(c)), 8000, 'B online after reload');
    assert.equal(await ph3.isVisible('#r-back'), true, '«‹ Salotto» shown');
    assert.equal(await ph3.getAttribute('#r-back', 'href'), '../');
    await self.close();
    // opened from Salotto's «Telecomando» page: «‹ Salotto» closes the tab and goes back
    await A.p.goto(BASE + '#/remote');
    const [pop] = await Promise.all([A.ctx.waitForEvent('page'), A.p.click('#open-remote-here')]);
    pop.on('pageerror', e => errors.push('popup: ' + e.message));
    await pop.waitForSelector('#r-back');
    await waitFor(() => pop.textContent('#r-name').then(t => t === 'Cucina'), 8000, 'popup controls B');
    await Promise.all([pop.waitForEvent('close'), pop.click('#r-back')]);
    console.log('✓ settings: «Apri il telecomando» opens the remote with the screens of the group; «‹ Salotto» goes back');

    // removed by hand: does not come back with the next sync, only with its QR
    await ph.click('.r-tabbtn[data-tab=screens]');
    await ph.click('.r-scr:has-text("Cucina") .r-scr-btn[aria-label="Rinomina o rimuovi"]');
    ph.once('dialog', d => d.accept());
    await ph.click('#r-sheet button.danger');
    await waitFor(async () => (await list()).length === 1, 4000, 'removed');
    await ph.reload();
    await ph.click('.r-tabbtn[data-tab=screens]');
    await new Promise(r => setTimeout(r, 1500));
    assert.equal((await list()).length, 1, 'stays removed');
    console.log('✓ group: a screen removed by hand stays away');

    // B switches its remote off: it leaves the group, the phones that found it remember it
    await B.p.evaluate(() => { const s = window.salotto.store; s.save('remote', { ...s.load('remote'), enabled: false, off: true }); return window.salotto.sync.syncNow(); });
    await waitFor(() => !inStore().includes('screen/' + ROOM_B), 8000, 'B gone from store');
    await ph2.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => ph2.evaluate((b) => !Object.values(JSON.parse(localStorage.getItem('salotto-remote:synced') || '{}')).some(g => g.rooms[b]), ROOM_B), 8000, 'phone2 heard B left');
    assert.deepEqual((await ph2.evaluate(() => JSON.parse(localStorage.getItem('salotto-remote:screens')))).map(s => s.room).sort(), [ROOM_A, ROOM_B], 'B remembered');
    console.log('✓ group: a screen found once stays on the phone when it leaves the group');
    // «Apri il telecomando» with no other screen on: the page says which group it looks in
    const alone = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    await mock(alone);
    const ph4 = await alone.newPage();
    ph4.on('pageerror', e => errors.push('phone4: ' + e.message));
    await ph4.goto(open);
    await waitFor(() => ph4.textContent('#r-groupnote').then(t => /Nessuno schermo del gruppo «casa»/.test(t)), 8000, 'empty group note');
    assert.equal(await ph4.isVisible('#r-unpaired'), true);
    // B switches its remote on again: it shows up by itself
    await B.p.evaluate(() => { const s = window.salotto.store; s.save('remote', { ...s.load('remote'), enabled: true, off: false }); return window.salotto.sync.syncNow(); });
    await waitFor(() => ph4.textContent('#r-name').then(t => t === 'Cucina'), 25000, 'B appears by itself');
    assert.equal(await ph4.isVisible('#r-groupnote'), false);
    await alone.close();
    console.log('✓ group: empty group explained; a screen switched on later appears by itself');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.kill();
  }
}

await workerUnit();
await uiTests();
await groupTests();
console.log('remote: all good');
