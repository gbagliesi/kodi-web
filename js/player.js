// Full-screen media player: native HTML5 playback, HLS via native support
// (Safari / every iPad browser) or hls.js (desktop Chrome, Firefox, Android).
import { focused } from './focus.js';
import { getResume, setResume, getSettings, getAdMute, isFavourite, toggleFavourite, getAvSync, setAvSync } from './storage.js';
import { getProxy, proxify } from './addons.js';
import * as cast from './cast.js';
import * as epg from './epg.js';
import * as avsync from './avsync.js';
import * as subs from './subtitles.js';
import * as zoom from './zoom.js';
import * as admute from './admute.js';
import * as netbuf from './netbuf.js';

const UA = navigator.userAgent;
const APPLE = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
  (/Safari\//.test(UA) && !/Chrome|Chromium|CriOS|FxiOS|Edg|Android/.test(UA));
const hasMse = () => !!(window.MediaSource || window.ManagedMediaSource);

const HLS_CDN = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js';

const $ = (id) => document.getElementById(id);
const el = {
  root: $('player'), video: $('video'), ui: $('player-ui'), title: $('pl-title'),
  close: $('pl-close'), fav: $('pl-fav'), play: $('pl-play'), rew: $('pl-rew'), fwd: $('pl-fwd'),
  seek: $('pl-seek'), cur: $('pl-cur'), dur: $('pl-dur'), vol: $('pl-vol'), fs: $('pl-fs'), pip: $('pl-pip'),
  msg: $('pl-msg'), unmute: $('pl-unmute'), art: $('audio-art'), artImg: $('audio-art-img'),
  cast: $('pl-cast'), route: $('pl-route'), stats: $('pl-stats'), chUp: $('pl-chup'), chDown: $('pl-chdown'), chList: $('pl-chlist'), osd: $('pl-osd'), osdNum: $('pl-osd-num'),
  osdName: $('pl-osd-name'), osdProg: $('pl-osd-prog'), prog: $('pl-prog'), info: $('pl-info'), epg: $('pl-epg'), epgCh: $('pl-epg-ch'), epgBody: $('pl-epg-body'), epgClose: $('pl-epgclose'), sync: $('pl-sync'), syncBadge: $('pl-syncbadge'), syncBox: $('pl-syncbox'), syncVal: $('pl-syncval'), syncNote: $('pl-syncnote'),
  syncEarlier: $('pl-syncearlier'), syncLater: $('pl-synclater'), syncReset: $('pl-syncreset'), syncClose: $('pl-syncclose'),
  detach: $('pl-detach'), ad: $('pl-ad'), adText: $('pl-ad-text'), adOn: $('pl-ad-on'),
  panel: $('pl-channels'), chNum: $('pl-chnum'), chItems: $('pl-chitems'), chClose: $('pl-chclose'),
};

let hls = null;
let current = null;       // { item, stream, key, favEntry }
let idleTimer = 0;
let seeking = false;
let lastSave = 0;
let onCloseCb = null;
let triedProxy = false;
let triedHls = false;
// TV app: 0 = native HLS direct, 1 = native HLS through the proxy, 2 = hls.js (native failed)
let nativeStage = 0, nativeErr = 0;
const TV_APP = /SalottoTV/.test(navigator.userAgent);
let casting = false;      // a Google Cast session is playing the current item
let localAttached = false; // the local <video> has the stream loaded
let airplayAvailable = false;
let channels = null;      // { list: [{ item, open() }], index } when zapping between live channels
let avMs = 0;             // audio/video sync of the current channel, ms (> 0 = sound later)
let avNative = false;     // hls.js failed with the sync on: back to the native player, no sync
let subsNative = false;   // hls.js (needed on Safari to hear the sound for generated subtitles) failed

export const isOpen = () => !el.root.hidden;
/** Is the video on screen coming through the proxy? (the route badge: Proxy / Diretto) */
export const viaProxy = () => isOpen() && !el.route.hidden && el.route.classList.contains('proxy');

function fmt(t) {
  if (!isFinite(t) || t < 0) return '0:00';
  t = Math.floor(t);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}

function isLive() { return !isFinite(el.video.duration) || (current && current.item.live); }

// Live rewind: how far back the stream lets us go. It is the broadcaster's window (the
// segments still listed in the HLS playlist), reported by the browser as the seekable range.
const MIN_WINDOW = 20; // seconds: shorter windows are not worth a seek bar
function liveWindow() {
  const s = el.video.seekable;
  if (!s || !s.length) return null;
  const start = s.start(0), end = s.end(s.length - 1);
  return isFinite(start) && isFinite(end) && end - start >= MIN_WINDOW ? { start, end } : null;
}

export function goLive() {
  const w = liveWindow();
  if (!w) return;
  const edge = hls && isFinite(hls.liveSyncPosition) && hls.liveSyncPosition > 0 ? hls.liveSyncPosition : w.end - 3;
  el.video.currentTime = edge;
  if (el.video.paused) el.video.play().catch(() => {});
  wake();
}

/** Seek bar, ⟲10/30⟳ and the LIVE button: for live streams they follow the rewind window. */
function updateSeekUi() {
  const v = el.video;
  if (!current || casting) return;
  const live = isLive();
  const w = live ? liveWindow() : null;
  const canSeek = !live || !!w;
  if (el.seek.disabled === canSeek) el.seek.disabled = !canSeek;
  el.rew.disabled = el.fwd.disabled = !canSeek;
  el.rew.hidden = el.fwd.hidden = live && !w;
  if (!live) {
    el.dur.textContent = fmt(v.duration);
    el.dur.classList.remove('is-live', 'behind');
    el.dur.tabIndex = -1;
    if (!seeking && isFinite(v.duration) && v.duration > 0) el.seek.value = Math.round((v.currentTime / v.duration) * 1000);
    el.cur.textContent = fmt(v.currentTime);
    return;
  }
  if (!w) {
    el.dur.textContent = 'LIVE';
    el.dur.classList.add('is-live'); el.dur.classList.remove('behind');
    el.dur.tabIndex = -1;
    el.cur.textContent = '';
    return;
  }
  const behind = Math.max(0, w.end - v.currentTime);
  const atEdge = behind < 12;
  if (!seeking) el.seek.value = Math.round(((v.currentTime - w.start) / (w.end - w.start)) * 1000);
  el.cur.textContent = atEdge ? '' : '−' + fmt(behind);
  el.dur.textContent = atEdge ? 'LIVE' : 'LIVE ▶▶';
  el.dur.classList.toggle('is-live', atEdge);
  el.dur.classList.toggle('behind', !atEdge);
  el.dur.tabIndex = atEdge ? -1 : 0;
  el.seek.title = 'Puoi tornare indietro fino a ' + fmt(w.end - w.start);
}

function showMsg(text, ms = 0) {
  el.msg.textContent = text;
  el.msg.hidden = !text;
  if (ms) setTimeout(() => { if (el.msg.textContent === text) el.msg.hidden = true; }, ms);
}

function wake() {
  el.ui.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!el.video.paused && !current?.audio) el.ui.classList.add('idle'); }, 3500);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Hls) return resolve();
    const s = document.createElement('script');
    s.src = src; s.async = true;
    s.onload = () => resolve(); s.onerror = () => reject(new Error('Impossibile caricare il lettore HLS'));
    document.head.appendChild(s);
  });
}

function looksHls(url, mime) {
  return /mpegurl/i.test(mime || '') || /\.m3u8(\?|#|$)/i.test(url);
}

function buildUrl(stream) {
  if (stream.proxy || (stream.headers && Object.keys(stream.headers).length)) {
    if (!getProxy()) return stream.url; // best effort without proxy
    let u = proxify(stream.url);
    if (stream.headers) u += '&headers=' + encodeURIComponent(JSON.stringify(stream.headers));
    // the WebView's native HLS player decides by the file extension (error 4 on ".../proxy?url=")
    if (stream.m3u8Name) u = u.replace(/\/proxy\?/, '/proxy/live.m3u8?');
    return u;
  }
  return stream.url;
}

// "Diretto" / "Proxy" badge next to the title: how the stream reaches this device (or the TV)
let localRoute = '', routeLabel = '';
let playing = null, routeWhy = '';   // the stream as attached (address really used), and why it goes that way
const isProxied = (u) => { const p = getProxy(); return !!p && String(u).startsWith(p.split('?')[0]); };
function showRoute(proxied, where = '') {
  const label = (where ? where + ' · ' : '') + (proxied ? 'Proxy' : 'Diretto');
  el.route.textContent = label + ' ⓘ';
  routeLabel = label;
  el.route.classList.toggle('proxy', proxied);
  el.route.title = (proxied ? 'Lo stream passa dal tuo proxy (Cloudflare o server locale)' : 'Lo stream arriva direttamente dal sito del canale, senza proxy') + '. Tocca per i dettagli tecnici.';
  el.route.hidden = false;
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return String(u); } };
const RELINKER = /^https:\/\/mediapolis(vod)?\.rai\.it\/relinker\//i;

function nativeWanted() {
  const avShift = !!avMs && hasMse() && !avNative;
  const subsMse = subs.wantsMse() && hasMse() && !subsNative;
  return !!el.video.canPlayType('application/vnd.apple.mpegurl') && !avShift && !subsMse && (APPLE || !hasMse() || (TV_APP && nativeStage < 2));
}

async function attach(stream) {
  destroyHls();
  const v = el.video;
  const url = buildUrl(stream);
  playing = stream;
  if (!stream.resolvedFrom && !stream.resolveTried && !stream.proxy) routeWhy = '';
  localRoute = isProxied(url) ? 'proxy' : 'direct';
  if (!casting) showRoute(localRoute === 'proxy');
  // Apple devices play HLS natively (and without CORS limits); elsewhere hls.js
  // is more reliable than the browser's own support, when Media Source is available.
  // The Fire TV app tries the WebView's own HLS player first (Giuseppe's choice: lighter on the
  // Stick, about the same lip sync as hls.js), falling back to hls.js on error.
  // A channel with an audio/video sync needs hls.js (only Media Source can move the sound).
  // Generated subtitles on Safari: only hls.js lets the page hear the sound (see whisper.js).
  const subsMse = subs.wantsMse() && hasMse() && !subsNative;
  const native = nativeWanted();
  // hls.js needs the channel's site to allow it (CORS): ask once instead of waiting ~30 s for its
  // errors, and go through the proxy straight away when it doesn't
  // Rai's relinker (live «Ⓖ» channels, RaiPlay) allows no other site, the stream it leads to does:
  // in hls.js, ask the proxy where it leads and fetch the stream directly (from Italy, like Safari)
  if (!native && !stream.proxy && !stream.resolvedFrom && getProxy() && RELINKER.test(stream.url)) {
    const real = await resolveRedirect(stream.url);
    if (real && /\.m3u8(\?|$)/i.test(real) && await corsOk(real)) {
      routeWhy = 'il proxy ha solo chiesto a Rai dove si trova lo stream; il video arriva da ' + hostOf(real) + ' direttamente';
      return attach({ ...stream, url: real, resolvedFrom: stream.url });
    }
    routeWhy = real ? 'lo stream indicato da Rai (' + hostOf(real) + ') non si lascia leggere da qui: passa tutto dal proxy' : 'il proxy non ha saputo dire dove porta l\'indirizzo Rai: passa tutto dal proxy';
    stream = { ...stream, resolveTried: true };
  }
  if (subsMse && !native && !stream.proxy && getProxy() && looksHls(stream.url, stream.mime) && !(await corsOk(stream.url))) {
    // a redirector without CORS (Rai «Ⓖ» relinker): the proxy only says where it leads, and the
    // real stream (which allows it) is then fetched from here, from Italy, like the system player
    const real = !stream.resolvedFrom && !stream.resolveTried && !stream.headers ? await resolveRedirect(stream.url) : '';
    if (real && real !== stream.url && /\.m3u8(\?|$)/i.test(real) && await corsOk(real)) {
      return attach({ ...stream, url: real, resolvedFrom: stream.url });
    }
    return attach({ ...stream, proxy: true });
  }
  if (looksHls(stream.url, stream.mime) && !native) {
    await loadScript(HLS_CDN);
    if (!window.Hls || !window.Hls.isSupported()) {
      if (v.canPlayType('application/vnd.apple.mpegurl')) { v.src = url; return; }
      throw new Error('HLS non supportato da questo browser');
    }
    // buffers sized for this device's connection (netbuf.js), then followed while playing
    hls = new window.Hls({ enableWorker: true, ...netbuf.hlsConfig(!!current?.item.live), ...subs.hlsConfig() });
    netbuf.hookHls(hls);
    avsync.hookHls(hls, () => avMs / 1000);
    hls.on(window.Hls.Events.LEVEL_LOADED, (_, d) => { if (adWatch) adWatch.ingest(d?.networkDetails?.responseText); });
    subs.hookHls(hls);
    hls.on(window.Hls.Events.ERROR, (_, data) => {
      if (!data.fatal) return;
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && getProxy() && !triedProxy && !stream.proxy) {
        triedProxy = true;
        routeWhy = (stream.resolveTried && routeWhy) ? routeWhy : RELINKER.test(stream.url) ? 'l\'indirizzo Rai (' + hostOf(stream.url) + ') non si lascia leggere da altri siti: passa tutto dal proxy' : 'lo stream diretto (' + hostOf(stream.url) + ') non ha risposto: riprovato tramite proxy';
        showMsg('Riprovo tramite proxy…', 2500);
        attach({ ...stream, proxy: true }).then(() => v.play().catch(() => {}));
        return;
      }
      if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); return; }
      // hls.js was used only for the audio sync and fails here: the native player still works
      if (avMs && !avNative && v.canPlayType('application/vnd.apple.mpegurl') && (APPLE || TV_APP || !hasMse())) {
        avNative = true;
        showMsg('Su questo dispositivo la sincronia audio non funziona con questo canale: lo riproduco senza.', 5000);
        renderSync();
        attach(stream).then(() => v.play().catch(() => {}));
        return;
      }
      // same for the generated subtitles: play it anyway, without them
      if (subsMse && v.canPlayType('application/vnd.apple.mpegurl')) {
        subsNative = true;
        subs.mseFailed();
        attach(stream.resolvedFrom ? { ...stream, url: stream.resolvedFrom, resolvedFrom: undefined } : stream).then(() => v.play().catch(() => {}));
        return;
      }
      const cors = data.type === window.Hls.ErrorTypes.NETWORK_ERROR && !getProxy();
      showMsg(cors
        ? 'Questo stream non permette la riproduzione da un sito web in questo browser (CORS). Su iPad e Safari di solito funziona; altrove serve il proxy (Impostazioni).'
        : 'Errore di riproduzione (' + data.details + '). Lo stream potrebbe essere offline.');
    });
    hls.loadSource(url);
    hls.attachMedia(v);
  } else {
    // Fire TV's own HLS player stays on the top quality even when the link can't carry it:
    // give it one quality from the master playlist, lowered after each stall (netbuf.js)
    pinVariants = []; pinned = null; pinMaster = url;
    let src = url;
    if (TV_APP && native && looksHls(stream.url, stream.mime)) {
      const vs = await masterVariants(url);
      if (playing !== stream) return; // another channel meanwhile
      if (vs.length > 1) {
        pinVariants = vs;
        netbuf.startCap(vs);
        const top = netbuf.qualityCap() ? netbuf.chooseVariant(vs, netbuf.qualityCap()) : null;
        const capped = top && cappedSrc(url, top);
        if (capped) { pinned = top; src = capped; }
      }
    }
    v.src = src;
    // Safari after generated subtitles: the sound of a stream from another site may be lost
    if (subs.audioBound() && new URL(url, location.href).origin !== location.origin) {
      v.addEventListener('playing', () => setTimeout(() => showMsg('Se non senti l\'audio, ricarica la pagina: i sottotitoli generati hanno «preso» l\'audio del lettore e questo canale non lo permette.', 8000), 300), { once: true });
    }
  }
  for (const t of [...v.querySelectorAll('track')]) t.remove();
  if (stream.subtitles?.length) addSubtitleFiles(stream.subtitles, ++trackToken);
}

// The qualities of a master playlist ([] when it can't be read or has one only); short cache
let pinVariants = [], pinned = null, pinMaster = '';
const variantCache = new Map();
/**
 * The address that keeps the Fire TV player at or below one quality. Best: the master playlist
 * through the proxy with only the qualities allowed (separate audio tracks kept, the video still
 * comes direct). Without a proxy: the quality's own playlist, unless the sound is a separate
 * track (it would be lost, as on Rai News 24 in v0.33.1). null = can't.
 */
function cappedSrc(master, variant) {
  if (isProxied(master)) return master + '&maxbw=' + variant.bw;
  if (getProxy()) return proxify(master).replace(/\/proxy\?/, '/proxy/live.m3u8?') + '&maxbw=' + variant.bw;
  return pinVariants.altAudio ? null : variant.url;
}
async function masterVariants(url) {
  const hit = variantCache.get(url);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.list;
  const get = async (u) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    try {
      const r = await fetch(u, { signal: ctl.signal, cache: 'no-store' });
      const text = r.ok ? await r.text() : '';
      if (!text.startsWith('#EXTM3U')) return null;
      const list = netbuf.parseVariants(text, r.url || u);
      list.altAudio = /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI=/.test(text);
      return list;
    } catch { return null; } finally { clearTimeout(timer); }
  };
  let list = await get(url);
  if (!list && getProxy() && !isProxied(url)) list = await get(proxify(url));
  list = list || [];
  variantCache.set(url, { list, at: Date.now() });
  return list;
}
/**
 * How fast the link really is, for players that don't say (Fire TV): the time to download one
 * piece of the quality playing. At most every 2 minutes, after a stall.
 */
let speedAt = 0;
async function measureSpeed(variant) {
  if (!variant || Date.now() - speedAt < 120e3) return;
  speedAt = Date.now();
  try {
    const r = await fetch(variant.url, { cache: 'no-store' });
    const lines = (await r.text()).split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (!lines.length) return;
    const seg = new URL(lines[lines.length - 1], r.url || variant.url).href;
    const t0 = performance.now();
    const body = await (await fetch(seg, { cache: 'no-store' })).arrayBuffer();
    const secs = (performance.now() - t0) / 1000;
    if (body.byteLength > 50e3 && secs > 0) netbuf.noteBandwidth(body.byteLength * 8 / secs);
  } catch { /* no CORS or offline: no measure */ }
}
/** A stall on the Fire TV player: next lower quality, if there is one. True when switched. */
let lowerAt = 0;
function lowerQuality() {
  if (hls || casting || !pinVariants.length || !current) return false;
  measureSpeed(pinned || pinVariants[0]);
  // the link measured carries twice the best quality: the stalls are not the bandwidth's fault,
  // a lower quality would only make the picture worse
  const bw = netbuf.measuredBandwidth();
  if (bw > 2 * pinVariants[0].bw) { if (netbuf.qualityCap()) netbuf.clearCap(); return false; }
  // one change at a time: give the new quality half a minute before judging it
  if (Date.now() - lowerAt < 30e3) return true;
  lowerAt = Date.now();
  const from = pinned || pinVariants[0];
  const lower = pinVariants.find(x => x.bw < from.bw);
  const src = lower && cappedSrc(pinMaster, lower);
  if (!src) return false;
  netbuf.lowerCap(pinVariants, from);
  pinned = lower;
  el.video.src = src;
  el.video.play().catch(() => {});
  startAdMute();
  showMsg('Connessione lenta: passo a ' + netbuf.variantLabel(lower), 4000);
  return true;
}

// Subtitle files from the add-ons (WebVTT or SRT, e.g. RaiPlay's): read here and handed to the
// video as WebVTT from memory, so other sites' files need no CORS setup on the <video>
let trackToken = 0;
const vttCache = new Map();
async function addSubtitleFiles(list, token) {
  for (const s of list) {
    try {
      if (!vttCache.has(s.url)) vttCache.set(s.url, fetchSubtitle(s.url).catch((e) => { vttCache.delete(s.url); throw e; }));
      const blobUrl = await vttCache.get(s.url);
      if (token !== trackToken) return; // another video started meanwhile
      const tr = document.createElement('track');
      Object.assign(tr, { kind: 'subtitles', src: blobUrl, srclang: s.lang || 'it', label: s.label || s.lang || 'Sottotitoli' });
      el.video.appendChild(tr);
    } catch (e) { console.warn('sottotitoli', s.url, e); }
  }
}
async function fetchSubtitle(url) {
  let r;
  try { r = await fetch(url); } catch (e) { if (!getProxy()) throw e; r = await fetch(proxify(url)); }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return URL.createObjectURL(new Blob([toVtt(await r.text())], { type: 'text/vtt' }));
}
/** SRT → WebVTT (WebVTT is left as it is); only the tags WebVTT knows are kept. */
export function toVtt(text) {
  text = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/^WEBVTT/.test(text)) return text;
  const blocks = text.split(/\n{2,}/).map((b) => {
    const lines = b.split('\n').filter(Boolean);
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) return '';
    const time = lines[i].replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
    const body = lines.slice(i + 1).map(l => l.replace(/<\/?(?!\/?(i|b|u)>)[^>]*>/gi, '').replace(/\{\\[^}]*\}/g, '')).join('\n').trim();
    return body ? time + '\n' + body : '';
  }).filter(Boolean);
  return 'WEBVTT\n\n' + blocks.join('\n\n') + '\n';
}

const corsCache = new Map();
async function corsOk(url) {
  if (!corsCache.has(url)) {
    corsCache.set(url, (async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      try { const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' }); return r.ok; } catch { return false; } finally { clearTimeout(timer); }
    })());
  }
  return corsCache.get(url);
}

/** Where a redirector leads, asked to the proxy ('' when it can't tell). */
async function resolveRedirect(url) {
  if (!getProxy()) return '';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(proxify(url) + '&resolve=1', { signal: ctl.signal, cache: 'no-store' });
    const j = await r.json();
    return j && j.status >= 200 && j.status < 300 && typeof j.url === 'string' ? j.url : '';
  } catch { return ''; } finally { clearTimeout(timer); }
}

function destroyHls() {
  if (hls) { try { hls.destroy(); } catch { /* ignore */ } hls = null; }
}

function setupMediaSession(item) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.label,
      artist: item.subtitle || item.info?.artist || '',
      artwork: item.thumb ? [{ src: item.thumb, sizes: '512x512' }] : [],
    });
    navigator.mediaSession.setActionHandler('play', () => { pipDismissed = false; return el.video.play(); });
    navigator.mediaSession.setActionHandler('pause', () => el.video.pause());
    navigator.mediaSession.setActionHandler('seekbackward', () => skip(-10));
    navigator.mediaSession.setActionHandler('seekforward', () => skip(30));
    navigator.mediaSession.setActionHandler('nexttrack', channels ? () => zap(1) : null);
    navigator.mediaSession.setActionHandler('previoustrack', channels ? () => zap(-1) : null);
  } catch { /* unsupported actions */ }
  // Chrome: lets the browser open the floating window by itself when the user leaves the app
  try { navigator.mediaSession.setActionHandler('enterpictureinpicture', () => enterPip()); } catch { /* older Chrome */ }
}

export function skip(s) {
  const v = el.video;
  if (casting) { if (!current?.item.live) cast.seek(cast.remoteTime() + s); wake(); return; }
  if (isLive()) {
    const w = liveWindow();
    if (!w) return;
    v.currentTime = Math.max(w.start + 1, Math.min(w.end - 3, v.currentTime + s));
    updateSeekUi();
    wake();
    return;
  }
  v.currentTime = Math.max(0, Math.min((v.duration || 0) - 1, v.currentTime + s));
  wake();
}

export function togglePlay() {
  const v = el.video;
  if (casting) { cast.playOrPause(); wake(); return; }
  if (!localAttached && current) {
    localAttached = true;
    attach(current.stream).then(() => v.play()).catch(e => showMsg(e.message));
    wake();
    return;
  }
  // waiting for the buffer (slow connection) looks like playing: ⏸ really pauses
  if (netbuf.cancel(v)) { /* stays paused */ }
  else if (v.paused) v.play().catch(err => showMsg('Tocca ▶ per avviare (' + err.message + ')', 3000));
  else v.pause();
  wake();
}

function saveResume(force) {
  if (!current || isLive()) return;
  const now = Date.now();
  if (!force && now - lastSave < 5000) return;
  lastSave = now;
  setResume(current.key, el.video.currentTime, el.video.duration);
}

function updateFavBtn() {
  if (!current?.favEntry) { el.fav.hidden = true; return; }
  el.fav.hidden = false;
  const on = isFavourite(current.favEntry.key);
  el.fav.innerHTML = on ? '&#9733;' : '&#9734;';
  el.fav.style.color = on ? 'var(--accent-2)' : '';
}

/**
 * Open the player.
 * @param item   listing item (label, thumb, type, live...)
 * @param stream { url, mime?, headers?, subtitles?, proxy? }
 * @param opts   { favEntry?, onClose?, channels? }  channels = { list: [{ item, open }], index }
 *               lets the viewer switch live channel (CH +/−, swipe, arrows, number) without leaving.
 */
export async function play(item, stream, opts = {}) {
  // the guide may not be loaded yet (a channel opened from the phone, straight from Home)
  if (item?.live || opts.channels) epg.load();
  triedProxy = false;
  triedHls = false;
  nativeStage = 0; nativeErr = 0;
  channels = opts.channels && opts.channels.list.length > 1 ? opts.channels : null;
  if (channels && !channels.numbers) channels.numbers = numberChannels(channels.list);
  pendingIndex = -1;
  updateChannelUi();
  const audio = item.type === 'audio' || /^audio\//.test(stream.mime || '');
  stopAdMute();
  current = { item, stream, key: stream.url, audio, favEntry: opts.favEntry };
  if (yielded) { yielded = false; el.unmute.hidden = true; el.unmute.innerHTML = '&#128263; Tocca per l\'audio'; el.video.muted = false; }
  avMs = audio ? 0 : getAvSync(avKey());
  avNative = false; subsNative = false;
  clearTimeout(avTimer);
  updateSyncBtn();
  subs.newItem({ audio, casting, key: current.key });
  zoom.reset();
  el.route.hidden = true;
  onCloseCb = opts.onClose || null;
  el.root.hidden = false;
  autoFullscreen();
  el.root.classList.toggle('audio', audio);
  el.art.hidden = !audio;
  if (audio) el.artImg.src = item.thumb || 'icons/icon.svg';
  el.video.poster = !audio && (item.fanart || item.thumb) ? (item.fanart || item.thumb) : '';
  el.title.textContent = channels ? chNumber(item, channels.index) + '  ' + item.label : item.label;
  showProgramme();
  el.seek.value = 0; el.cur.textContent = '0:00'; el.dur.textContent = item.live ? 'LIVE' : '0:00';
  updateFavBtn();
  el.seek.disabled = el.rew.disabled = el.fwd.disabled = !!item.live;
  el.rew.hidden = el.fwd.hidden = !!item.live; // shown again if the stream has a rewind window
  el.dur.classList.toggle('is-live', !!item.live); el.dur.classList.remove('behind');
  el.seek.title = '';
  showMsg('Caricamento…');
  setupMediaSession(item);
  updatePipBtn();
  // TV remote zapping with the controls hidden: keep them hidden so ▲▼ keep changing channel
  if (!(opts.keepFocus && document.body.classList.contains('tv') && el.ui.classList.contains('idle'))) wake();
  localAttached = false;
  if (casting) {
    const resume = getSettings().autoResume && !item.live ? getResume(current.key) : 0;
    await sendToCast(resume);
    if (!opts.keepFocus || !el.root.contains(focused())) el.play.focus({ preventScroll: true });
    changed(true);
    return;
  }
  try {
    localAttached = true;
    await attach(stream);
    const resume = getSettings().autoResume && !item.live ? getResume(current.key) : 0;
    if (resume) {
      el.video.addEventListener('loadedmetadata', () => { el.video.currentTime = resume; showMsg('Ripresa da ' + fmt(resume), 2000); }, { once: true });
    }
    await el.video.play().catch((err) => { if (!casting && !mutedFallback(err)) showMsg('Tocca ▶ per avviare'); });
    startAdMute();
  } catch (e) {
    showMsg(e.message);
  }
  changed(true);
  if (!opts.keepFocus || !el.root.contains(focused())) el.play.focus({ preventScroll: true });
}

/** Remote "Back": channel list → controls (TV) → close the player. */
export function back(remote = false) {
  if (subs.boxOpen()) { subs.closeBox(); return; }
  if (!el.syncBox.hidden) { closeSync(); return; }
  if (!el.panel.hidden) { closePanel(); return; }
  if (!el.epg.hidden) { closeInfo(); return; }
  if ((remote || document.body.classList.contains('tv')) && !el.ui.classList.contains('idle')) { hideControls(); return; }
  close();
}

export function close() {
  if (!isOpen()) return;
  saveResume(true);
  stopAdMute();
  if (casting) cast.stopMedia();
  const v = el.video;
  exitPip();
  v.pause();
  destroyHls();
  v.removeAttribute('src');
  for (const t of [...v.querySelectorAll('track')]) t.remove();
  v.load();
  if ((wantsAutoFs() || remoteFs) && document.fullscreenElement === document.documentElement) {
    // automatic mode: the whole app stays full screen, so Chrome's "full screen" notice
    // appears once instead of at every video; just give the lists their orientation back
    autoFs = true;
    cancelRelease();
    try { screen.orientation?.unlock(); } catch { /* ignore */ }
  } else if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  }
  el.root.hidden = true;
  current = null;
  if (yielded) { yielded = false; el.unmute.hidden = true; el.unmute.innerHTML = '&#128263; Tocca per l\'audio'; v.muted = false; }
  channels = null;
  clearTimeout(zapTimer); clearTimeout(digitTimer); digits = ''; zapToken++;
  el.osd.hidden = true; el.panel.hidden = true; el.epg.hidden = true; el.syncBox.hidden = true;
  subs.newItem(null);
  zoom.reset();
  clearTimeout(avTimer);
  toggleStats(false);
  changed(true);
  const cb = onCloseCb; onCloseCb = null;
  if (cb) cb();
}

// Android/Chrome moves a video to the floating window by itself when the user leaves the app,
// but only if the video is full screen. So on Android videos open full screen (keeping the
// current orientation; the full screen button then turns to landscape). Needs the tap that
// opened the video, which is why it runs before anything is awaited.
let autoFs = false, fsPending = false;
const wantsAutoFs = () => /Android/i.test(navigator.userAgent) && !/SalottoTV/.test(navigator.userAgent) && getSettings().autoPip && isOpen() && current && !current.audio && !casting;
function autoFullscreen() {
  const doc = document.documentElement;
  if (!wantsAutoFs() || document.fullscreenElement || !doc.requestFullscreen) return false;
  if (navigator.userActivation && !navigator.userActivation.isActive) return false;
  if (fsPending) return true;
  autoFs = true;
  fsPending = true;
  // the whole page (not just the player) so it can stay full screen between videos
  doc.requestFullscreen({ navigationUI: 'hide' }).catch(() => { autoFs = false; }).finally(() => { fsPending = false; });
  return true;
}

const FS_ICON = el.fs.innerHTML;
const ROTATE_ICON = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M16.5 2.5A10 10 0 0 1 22 11h1.5A11.5 11.5 0 0 0 12 0l-.66.03 3.81 3.81 1.35-1.34zM10.23 1.75a1.5 1.5 0 0 0-2.12 0L1.75 8.11a1.5 1.5 0 0 0 0 2.12l12.02 12.02a1.5 1.5 0 0 0 2.12 0l6.36-6.36a1.5 1.5 0 0 0 0-2.12L10.23 1.75zm4.6 19.44L2.81 9.17l6.36-6.36 12.02 12.02-6.36 6.36zM7.5 21.5A10 10 0 0 1 2 13H.5A11.5 11.5 0 0 0 12 24l.66-.03-3.81-3.81-1.35 1.34z"/></svg>';
/** Phones in full screen: the button rotates (portrait ⇄ landscape) instead of leaving full screen. */
function updateFsBtn() {
  const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
  // also out of full screen (e.g. back from the floating window, which leaves it): the button
  // then enters full screen in landscape, so the rotate sign never disappears on a phone
  const rotate = isPhone() && typeof screen.orientation?.lock === 'function' && (fs || !!el.root.requestFullscreen);
  el.fs.innerHTML = rotate ? ROTATE_ICON : FS_ICON;
  el.fs.setAttribute('aria-label', rotate ? (autoFs || !fs ? 'Ruota in orizzontale' : 'Ruota in verticale') : 'Schermo intero');
  el.fs.title = el.fs.getAttribute('aria-label');
}

function toggleFullscreen() {
  const r = el.root;
  if (document.fullscreenElement && isPhone() && typeof screen.orientation?.lock === 'function') {
    // already full screen on a phone: switch between portrait (automatic mode) and landscape
    const want = autoFs ? 'landscape' : 'portrait';
    autoFs = want === 'portrait';
    updateFsBtn();
    // if the browser dropped full screen behind our back, the lock fails: enter full screen again
    const target = wantsAutoFs() ? document.documentElement : r;
    cancelRelease();
    const after = () => { if (want === 'portrait') releaseWhenUpright(); };
    screen.orientation.lock(want).then(after, () => target.requestFullscreen({ navigationUI: 'hide' }).then(() => screen.orientation.lock(want)).then(after).catch(() => {}));
    return;
  }
  if (!document.fullscreenElement && isPhone() && typeof screen.orientation?.lock === 'function' && r.requestFullscreen) {
    // phone out of full screen: full screen in landscape (the fullscreenchange handler locks it);
    // the whole page in automatic mode, so it stays full screen between videos
    cancelRelease();
    autoFs = false;
    const target = wantsAutoFs() ? document.documentElement : r;
    target.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    return;
  }
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  } else if (r.requestFullscreen) {
    r.requestFullscreen().catch(() => el.video.webkitEnterFullscreen && el.video.webkitEnterFullscreen());
  } else if (r.webkitRequestFullscreen) {
    r.webkitRequestFullscreen();
  } else if (el.video.webkitEnterFullscreen) {
    el.video.webkitEnterFullscreen(); // iPhone
  }
}

// Back to portrait from the button: the lock is only needed while the phone is still held
// sideways. Kept on, it froze the screen in portrait for the rest of the video (no auto-rotate,
// no Android rotate suggestion icon) until the player was closed. So it is released as soon as
// the phone is held upright (or after a moment if there is no motion sensor): from then on the
// system decides again, as in the automatic mode.
let releaseOrient = null;
function cancelRelease() { if (releaseOrient) releaseOrient(); }
function releaseWhenUpright() {
  cancelRelease();
  let since = 0, sensor = false;
  const done = () => {
    cancelRelease();
    if (!autoFs || !(document.fullscreenElement || document.webkitFullscreenElement)) return;
    try { screen.orientation.unlock(); } catch { /* ignore */ }
  };
  const onMotion = (e) => {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null || g.y == null) return;
    sensor = true;
    const upright = Math.abs(g.y) > 6 && Math.abs(g.y) > 2 * Math.abs(g.x);
    if (!upright) { since = 0; return; }
    if (!since) since = e.timeStamp || performance.now();
    if ((e.timeStamp || performance.now()) - since >= 300) done();
  };
  window.addEventListener('devicemotion', onMotion);
  const timer = setTimeout(() => { if (!sensor) done(); }, 2500);
  releaseOrient = () => { window.removeEventListener('devicemotion', onMotion); clearTimeout(timer); releaseOrient = null; };
}

// Phones: full screen video goes landscape, leaving full screen goes back to portrait.
// Screen Orientation lock works on Android (Chrome, Edge, Samsung Internet) while
// in full screen; on iPhone the system player rotates by itself.
const isPhone = () => matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 600;

function onFullscreenChange() {
  const fs = document.fullscreenElement || document.webkitFullscreenElement;
  if (!fs) { autoFs = false; remoteFs = false; cancelRelease(); }
  changed();
  updateFsBtn();
  const o = screen.orientation;
  if (!o) return;
  if (fs && !autoFs && current && !current.audio && isPhone() && typeof o.lock === 'function') {
    o.lock('landscape').catch(() => { /* not supported (e.g. iOS): ignore */ });
  } else if (!fs && typeof o.unlock === 'function') {
    try { o.unlock(); } catch { /* ignore */ }
  }
}
document.addEventListener('fullscreenchange', onFullscreenChange);
document.addEventListener('webkitfullscreenchange', onFullscreenChange);
updateFsBtn();

// Back from the floating window (or from another app): Android may have dropped full screen
// while the page was in the background, when an orientation change is ignored. A lock from
// before could then outlive it and keep the screen in portrait, with no rotate button (that
// shows only in full screen). So the orientation is set again from the state found on return.
function resyncOrientation() {
  if (document.visibilityState !== 'visible' || inPip() || !isPhone()) return;
  const o = screen.orientation;
  const fs = document.fullscreenElement || document.webkitFullscreenElement;
  if (!fs) { autoFs = false; remoteFs = false; }
  updateFsBtn();
  changed();
  if (!o) return;
  if (fs && !autoFs && current && !current.audio && typeof o.lock === 'function') {
    o.lock('landscape').catch(() => {});
  } else if (!releaseOrient && typeof o.unlock === 'function') {
    try { o.unlock(); } catch { /* ignore */ }
  }
}

/** Keyboard / remote handling while the player is open. Returns true if handled. */
export function handleKey(e) {
  if (!isOpen()) return false;
  if (focused() === el.chNum) {
    if (e.key === 'Escape') { closePanel(); return true; }
    if (e.key === 'Enter') { const n = parseInt(el.chNum.value, 10); if (n) { closePanel(); jumpTo(n); } return true; }
    return false; // typing in the channel number box
  }
  // the phone remote in the channel list, programme info or A/V box: the open box decides,
  // not the keyboard focus (a window in the background may not take focus())
  if (e.salottoRemote === true && remoteBoxKey(e.key)) return true;
  // the phone remote's arrows work like a TV remote's, whatever the screen
  if (document.body.classList.contains('tv') || e.salottoRemote === true) {
    // TV remote: with the controls hidden, ▲▼ change channel, ◀▶ skip, OK shows the controls;
    // with the controls shown, the arrows move between the buttons (top bar included).
    // The phone opens the menu only with its own OK: controls shown by a mouse move or a new
    // channel count as hidden, so its first OK never presses ⏯ by mistake.
    const idle = el.ui.classList.contains('idle') || (e.salottoRemote === true && !remoteMenu);
    const inPanel = inSidePanel(focused());
    if (e.salottoRemote === true && (inPanel || (!idle && (e.key === 'Enter' || e.key.startsWith('Arrow'))))) remoteMenu = true;
    if ((e.key === 'ContextMenu' || e.key === 'c') && channels) { togglePanel(); wake(); return true; }
    if (idle && !inPanel) {
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && channels) { zap(e.key === 'ArrowUp' ? 1 : -1); return true; }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { skip(e.key === 'ArrowLeft' ? -10 : 30); return true; }
      if (e.key === 'Enter') { wake(); el.play.focus({ preventScroll: true }); if (e.salottoRemote === true) remoteMenu = true; return true; }
    }
    // Position bar: ◀ goes back 10 s, ▶ jumps to the LIVE button on live TV (OK returns to the
    // live broadcast) or forward 30 s on a video; the bar's own 1/1000 steps are useless on a remote
    if (focused() === el.seek && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      wake();
      if (e.key === 'ArrowRight' && isLive()) el.dur.focus({ preventScroll: true });
      else skip(e.key === 'ArrowLeft' ? -10 : 30);
      return true;
    }
    if (e.key.startsWith('Arrow')) { wake(); return false; } // spatial navigation among the controls
  }
  wake();
  if (channels) {
    if (/^[0-9]$/.test(e.key)) { typeDigit(e.key); return true; }
    if (e.key === 'Enter' && digits) { commitDigits(); return true; }
    const a = focused();
    const inPanel = inSidePanel(a);
    switch (e.key) {
      case 'ArrowUp': case 'ArrowDown':
        if (inPanel || a === el.vol) return false;
        zap(e.key === 'ArrowUp' ? 1 : -1); return true;
      case 'PageUp': case 'ChannelUp': case 'MediaTrackNext': zap(1); return true;
      case 'PageDown': case 'ChannelDown': case 'MediaTrackPrevious': zap(-1); return true;
      case 'Escape': case 'Backspace': case 'BrowserBack':
        if (subs.boxOpen()) { subs.closeBox(); return true; }
        if (!el.syncBox.hidden) { closeSync(); return true; }
        if (!el.panel.hidden) { closePanel(); return true; }
        if (!el.epg.hidden) { closeInfo(); return true; }
        break;
      case 'c': togglePanel(); return true;
      default: break;
    }
  }
  switch (e.key) {
    case ' ': case 'MediaPlayPause': case 'k': togglePlay(); return true;
    case 'Escape': case 'Backspace': case 'BrowserBack':
      if (subs.boxOpen()) { subs.closeBox(); return true; }
      if (!el.syncBox.hidden) { closeSync(); return true; }
      if (!el.epg.hidden) { closeInfo(); return true; }
      close(); return true;
    case 'i': toggleInfo(); return true;
    case 's': subs.toggle(); showMsg('Sottotitoli ' + (subs.state().on ? 'attivi' : 'spenti'), 1500); return true;
    case 'f': toggleFullscreen(); return true;
    case 'z': zoom.toggle(); return true;
    case 'ArrowLeft': case 'ArrowRight': {
      const a = focused();
      if (a && a !== el.seek && el.root.contains(a) && a.matches('button, input')) return false;
      skip(e.key === 'ArrowLeft' ? -10 : 30);
      return true;
    }
    case 'MediaTrackPrevious': skip(-10); return true;
    case 'MediaTrackNext': skip(30); return true;
    default: return false;
  }
}

// ---------------------------------------------------------------- stream details (tap the Diretto/Proxy badge)
let statsTimer = 0;
const kbps = (b) => !b ? '—' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' Mbit/s' : Math.round(b / 1e3) + ' kbit/s';
function statsRows() {
  const v = el.video, rows = [];
  if (current) rows.push(['Canale', channels ? chNumber(current.item, channels.index) + ' · ' + current.item.label : current.item.label]);
  rows.push(['Percorso', routeLabel || '—']);
  if (casting) { rows.push(['Riproduzione', 'sulla TV (' + cast.deviceName() + ')']); return rows; }
  rows.push(['Motore', hls ? 'hls.js' + (nativeErr ? ' (HLS nativo non riuscito, errore ' + nativeErr + ')' : '') : (looksHls(current?.stream.url || '', current?.stream.mime) ? 'HLS nativo del browser' : 'lettore del browser')]);
  if (adWatch) {
    const a = adWatch.status();
    const clk = { 'hls.js': 'orologio di hls.js', 'start date': 'orologio dello stream', 'live window': 'finestra della diretta', estimate: 'stima dall\'avvio' }[a.clock] || 'orologio non disponibile';
    rows.push(['Pubblicità', (a.fed ? 'lista del player' : a.polling ? 'lista riletta ogni pochi secondi' : a.failures ? 'lista non leggibile' : 'in attesa') + ' · ' + clk + ' · interruzioni viste: ' + a.breaks]);
  } else if (getAdMute() && current?.item.live && !casting) rows.push(['Pubblicità', 'canale senza segnali noti']);
  { const st = subs.state(); if (st.active) rows.push(['Sottotitoli', st.active === 'gen' ? 'generati dal computer (Whisper)' : st.label]); }
  if (avMs) rows.push(['Sincronia audio', fmtAv(avMs) + (avsync.separateAudio(hls) ? '' : ' (non applicata)')]);
  rows.push(['Risoluzione', v.videoWidth ? v.videoWidth + '×' + v.videoHeight : (current?.audio ? 'solo audio' : '—')]);
  if (hls && hls.levels?.length) {
    const lv = hls.levels[hls.currentLevel] || hls.levels[hls.loadLevel];
    if (lv) {
      rows.push(['Bitrate', kbps(lv.bitrate) + (lv.frameRate ? ' · ' + Math.round(lv.frameRate) + ' fps' : '')]);
      if (lv.videoCodec || lv.audioCodec) rows.push(['Codec', [lv.videoCodec, lv.audioCodec].filter(Boolean).join(' + ')]);
    }
    rows.push(['Qualità', (hls.currentLevel + 1) + ' di ' + hls.levels.length + (hls.autoLevelEnabled ? ' (automatica)' : '')]);
    if (hls.bandwidthEstimate) rows.push(['Banda stimata', kbps(hls.bandwidthEstimate)]);
  } else if (!current?.audio) {
    rows.push(['Bitrate', hls ? '—' : pinned ? kbps(pinned.bw) + ' (indicato dalla playlist)' : 'non disponibile in questo browser']);
    if (!hls && pinVariants.length) {
      const i = pinVariants.indexOf(pinned);
      rows.push(['Qualità', pinned ? (i + 1) + ' di ' + pinVariants.length + ' · ' + netbuf.variantLabel(pinned) + ' (abbassata per la connessione)' : 'la migliore di ' + pinVariants.length + ' (' + netbuf.variantLabel(pinVariants[0]) + ')']);
    }
  }
  const b = v.buffered;
  let ahead = 0;
  for (let i = 0; i < (b?.length || 0); i++) if (b.start(i) <= v.currentTime + 0.5 && b.end(i) > v.currentTime) ahead = b.end(i) - v.currentTime;
  rows.push(['Buffer', !hls && !(b?.length) && !v.paused ? 'non indicato da questo lettore' : ahead.toFixed(1) + ' s']);
  rows.push(['Connessione', netbuf.describe()]);
  const w = isLive() ? liveWindow() : null;
  if (isLive()) rows.push(['Finestra diretta', w ? Math.round(w.end - w.start) + ' s' : 'nessuna']);
  const q = v.getVideoPlaybackQuality?.();
  if (q && q.totalVideoFrames) rows.push(['Fotogrammi persi', q.droppedVideoFrames + ' di ' + q.totalVideoFrames]);
  const used = playing?.url || current?.stream.url;
  if (used) rows.push(['Server', hostOf(used) + (playing?.resolvedFrom ? ' (da ' + hostOf(playing.resolvedFrom) + ')' : '')]);
  if (routeWhy) rows.push(['Perché', routeWhy]);
  return rows;
}
function renderStats() {
  if (el.stats.hidden || !current) return;
  el.stats.replaceChildren(...statsRows().map(([k, val]) => {
    const r = document.createElement('div');
    const a = document.createElement('span'); a.textContent = k;
    const b = document.createElement('b'); b.textContent = val;
    r.append(a, b); return r;
  }));
}
function toggleStats(show = el.stats.hidden) {
  el.stats.hidden = !show;
  clearInterval(statsTimer);
  if (show) { renderStats(); statsTimer = setInterval(renderStats, 1000); }
}

// ---------------------------------------------------------------- picture-in-picture (floating window)
const pipSupported = () => !!((document.pictureInPictureEnabled && !el.video.disablePictureInPicture)
  || (typeof el.video.webkitSupportsPresentationMode === 'function' && el.video.webkitSupportsPresentationMode('picture-in-picture')));
const inPip = () => document.pictureInPictureElement === el.video || el.video.webkitPresentationMode === 'picture-in-picture';

function updatePipBtn() { el.pip.hidden = !pipSupported() || !!current?.audio; updateDetachBtn(); }

// ---------------------------------------------------------------- detached windows (see floating.js)
// «Stacca»: the video goes on in a window of its own over the page, and the page is free again.
// Radio too (a small bar). Not on the TV (one window, as before), not while casting.
function updateDetachBtn() {
  el.detach.hidden = TV_APP || document.body.classList.contains('tv') || !current || casting;
}
/** What a detached window needs to go on with the video on screen (null: nothing to detach). */
export function detachInfo() {
  if (!isOpen() || !current || casting || !playing) return null;
  const v = el.video;
  return {
    item: current.item, stream: current.stream, favEntry: current.favEntry, key: current.key,
    channels: channels ? { list: channels.list, index: channels.index, numbers: channels.numbers } : null,
    audio: !!current.audio, url: buildUrl(playing), useHls: !!hls, proxied: isProxied(buildUrl(playing)),
    time: isLive() ? 0 : v.currentTime, live: isLive(), muted: v.muted || yielded, paused: v.paused && !netbuf.isHolding(v),
  };
}
// «Silenzia la pubblicità» (Impostazioni): channels whose playlists mark the ad breaks go quiet
// during them, with a notice on screen. See admute.js.
let adWatch = null;
function startAdMute() {
  stopAdMute();
  if (!getAdMute() || !current || !current.item.live || current.audio || casting) return;
  const url = current.stream.url;
  const known = admute.hasMarkers(url);
  // hls.js hands over the playlists it loads anyway: any channel can be checked for free
  if (!known && !hls) return;
  const label = current.item.label || '';
  adWatch = admute.watch({ video: el.video, url, getHls: () => hls, onState: showAdNotice, volume: TV_APP && !hls, poll: known && !hls, fallback: known,
    onFound: known ? null : () => { if (admute.remember(url, label)) showMsg('«' + label + '» segnala la pubblicità: da ora la silenzio anche sugli altri dispositivi', 4000); } });
}
function stopAdMute() {
  if (adWatch) { const w = adWatch; adWatch = null; w.stop(); }
  showAdNotice(false);
}
function showAdNotice(on, info) {
  const was = !el.ad.hidden;
  el.ad.hidden = !on;
  if (on) el.adText.textContent = '\u{1F507} Pubblicità · audio silenziato' + (info && info.left > 0 ? ' · ' + fmt(info.left) : '');
  else if (was && adWatch && !info?.user && !el.video.muted) showMsg('Fine della pubblicità: audio riattivato', 2500);
  if (was !== on) changed();
}
el.adOn.addEventListener('click', (e) => { e.stopPropagation(); if (adWatch) adWatch.unmute(); });
export const adMuting = () => !el.ad.hidden;

// Only one video has the sound: the one chosen last (this player or a detached window).
// 'salotto-audio' { from: 'main' | window id, label } says who took it.
let yielded = false;
const claimAudio = () => document.dispatchEvent(new CustomEvent('salotto-audio', { detail: { from: 'main' } }));
function yieldAudio(label) {
  if (!isOpen()) return;
  if (!el.video.muted) { el.video.muted = true; }
  yielded = true;
  el.unmute.textContent = '\u{1F507} Audio su «' + label + '» · tocca per sentire questo';
  el.unmute.hidden = false;
}
function takeAudioBack() {
  yielded = false;
  el.unmute.hidden = true;
  el.unmute.innerHTML = '&#128263; Tocca per l\'audio';
  el.video.muted = false;
  claimAudio();
}
document.addEventListener('salotto-audio', (e) => { if (e.detail.from !== 'main') yieldAudio(e.detail.label || 'un\'altra finestra'); });


async function enterPip(fromButton = false) {
  const v = el.video;
  if (inPip() || !current || current.audio) return;
  // Safari (iPad, iPhone) only opens the window straight inside the tap: nothing may be awaited
  // before the request, and its own presentation-mode API is the most reliable there.
  const webkitPip = typeof v.webkitSupportsPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture');
  // leave full screen only when asked with the button (a background attempt may fail and the
  // video must then stay full screen); not awaited, so the tap still counts for the request
  if (fromButton && (document.fullscreenElement || document.webkitFullscreenElement)) {
    try { (document.exitFullscreen || document.webkitExitFullscreen).call(document)?.catch?.(() => {}); } catch { /* ignore */ }
  }
  let err = null;
  try {
    if (webkitPip) {
      v.webkitSetPresentationMode('picture-in-picture');
      await new Promise(r => setTimeout(r, 600));
      if (inPip()) return;
    }
    if (v.requestPictureInPicture && document.pictureInPictureEnabled) { await v.requestPictureInPicture(); return; }
    if (!webkitPip) throw new Error('non supportata');
  } catch (e) { err = e; }
  if (inPip() || !fromButton) return;
  const why = v.readyState < 1 ? ': attendi che il video parta.'
    : (navigator.standalone || matchMedia('(display-mode: standalone)').matches) && APPLE
      ? ': nell\'app aggiunta alla Home l\'iPad non la permette, apri Salotto in Safari.'
      : '.';
  showMsg('Finestra mobile non disponibile' + why + (err?.name && why === '.' ? ' (' + err.name + ')' : ''), 5000);
}

function exitPip() {
  try {
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    else if (el.video.webkitPresentationMode === 'picture-in-picture') el.video.webkitSetPresentationMode('inline');
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- casting (Google Cast, AirPlay)
// The TV/speaker fetches the stream itself, so it gets the proxied address when a proxy is
// configured (it adds the CORS headers Cast receivers require and the channel's headers).
function castUrl(stream) {
  const needsProxy = looksHls(stream.url, stream.mime) || stream.proxy || (stream.headers && Object.keys(stream.headers).length);
  if (!getProxy() || !needsProxy) return stream.url;
  let u = proxify(stream.url);
  if (stream.headers) u += '&headers=' + encodeURIComponent(JSON.stringify(stream.headers));
  return new URL(u, location.href).href;
}

async function sendToCast(startTime = 0) {
  if (!current) return;
  const { item, stream } = current;
  if (/^(blob|data):/.test(stream.url)) { showMsg('I file del dispositivo non si possono trasmettere: apri un contenuto online.', 4000); return; }
  showMsg('Invio a ' + cast.deviceName() + '…');
  try {
    await cast.load({
      url: castUrl(stream), mime: stream.mime, hls: looksHls(stream.url, stream.mime),
      title: item.label, subtitle: item.subtitle || '', thumb: item.thumb, live: !!item.live, audio: current.audio, startTime,
    });
  } catch (e) {
    showMsg('Trasmissione non riuscita' + (e && (e.description || e.code) ? ' (' + (e.description || e.code) + ')' : '') + '. Lo stream potrebbe non essere compatibile con il dispositivo.', 5000);
    return;
  }
  // the TV plays it now: stop playing (and downloading) here
  el.video.pause();
  try { if (hls) hls.stopLoad(); } catch { /* ignore */ }
  showMsg('In riproduzione su ' + cast.deviceName());
  showRoute(isProxied(castUrl(stream)), 'TV');
}

function updateCastBtn() {
  const wireless = !!el.video.webkitCurrentPlaybackTargetIsWireless;
  el.cast.hidden = !(cast.available() || airplayAvailable || casting || wireless);
  el.cast.classList.toggle('active', casting || wireless);
  el.root.classList.toggle('casting', casting);
}

cast.initCast({
  onState: updateCastBtn,
  onError: () => { if (isOpen()) showMsg('La TV non riesce a riprodurre questo stream. Se usi il proxy Cloudflare, aggiorna il codice del Worker (vedi guida) o prova un altro canale.', 7000); },
  onSession: (active) => {
    casting = active;
    updateCastBtn();
    updateDetachBtn();
    updateSyncBtn();
    subs.setCasting(active);
    if (active) { zoom.reset(); stopAdMute(); }
    if (!isOpen() || !current) return;
    if (active) sendToCast(localAttached ? el.video.currentTime : 0);
    else {
      el.play.innerHTML = '&#9654;';
      try { if (hls) hls.startLoad(); } catch { /* ignore */ }
      showMsg('Trasmissione terminata. Tocca ▶ per continuare qui.', 4000);
      if (localRoute) showRoute(localRoute === 'proxy');
    }
  },
  onProgress: ({ time, duration, paused }) => {
    if (!casting || !isOpen()) return;
    el.play.innerHTML = paused ? '&#9654;' : '&#10074;&#10074;';
    el.cur.textContent = fmt(time);
    if (isFinite(duration) && duration > 0 && !current?.item.live) {
      el.dur.textContent = fmt(duration);
      if (!seeking) el.seek.value = Math.round((time / duration) * 1000);
    }
  },
});

// AirPlay (Safari and every browser on iPad/iPhone, Safari on the Mac)
if (window.WebKitPlaybackTargetAvailabilityEvent) {
  el.video.addEventListener('webkitplaybacktargetavailabilitychanged', (e) => { airplayAvailable = e.availability === 'available'; updateCastBtn(); });
  el.video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
    updateCastBtn();
    showMsg(el.video.webkitCurrentPlaybackTargetIsWireless ? 'In riproduzione su AirPlay' : '', 0);
  });
}

el.cast.addEventListener('click', () => {
  if (airplayAvailable && typeof el.video.webkitShowPlaybackTargetPicker === 'function') { el.video.webkitShowPlaybackTargetPicker(); return; }
  cast.requestSession().catch(() => { /* picker closed */ });
});

// ---------------------------------------------------------------- live channels
let pendingIndex = -1;   // channel shown on the OSD while the viewer is still pressing CH +/−
let zapTimer = 0, osdTimer = 0, digitTimer = 0, zapToken = 0;
let digits = '';

// Numbers shown and typed: the broadcast number when the add-on knows it (first copy wins),
// the others follow after the highest one; a list with no numbers at all is numbered 1, 2, 3…
function numberChannels(list) {
  const used = new Set();
  const out = list.map((c) => {
    const n = parseInt(c.item.number, 10);
    if (n > 0 && !used.has(n)) { used.add(n); return n; }
    return 0;
  });
  let next = used.size ? Math.max(...used) + 1 : 1;
  return out.map(n => n || next++);
}
/** Channel numbers for a list of live items, the same ones the player uses (CH ±, digits). */
// What is on now on a live channel, under the title (from the TV guide, see epg.js).
function showProgramme() {
  const it = current?.item;
  const nn = it && it.live ? epg.nowNext(it) : null;
  el.prog.hidden = el.info.hidden = !nn;
  if (!el.epg.hidden) { if (nn) renderInfo(); else closeInfo(); }
  if (!nn) return;
  el.prog.textContent = nn.now
    ? `${epg.hhmm(nn.now.start)}–${epg.hhmm(nn.now.stop)}  ${nn.now.title}` + (nn.next ? `   ·   Poi: ${nn.next.title}` : '')
    : `Alle ${epg.hhmm(nn.next.start)}: ${nn.next.title}`;
}

// ⓘ: the whole description of what is on now and next, beside the video (it keeps playing).
function renderInfo() {
  const it = current?.item;
  if (!it) return;
  el.epgCh.textContent = (channels ? chNumber(it, channels.index) + '  ' : '') + it.label;
  const t = Date.now();
  const list = epg.programmes(it, t, t + 12 * 3600000).slice(0, 8);
  const mk = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; if (text != null) e.textContent = text; return e; };
  const nextIdx = list.findIndex(p => p.start > t);
  el.epgBody.replaceChildren(...list.map((p, i) => {
    const on = p.start <= t && p.stop > t;
    const box = mk('div', 'epg-prog focusable' + (on ? ' on' : ''));
    box.tabIndex = 0;
    const when = mk('div', 'ep-when', `${epg.hhmm(p.start)}–${epg.hhmm(p.stop)}` + (i === nextIdx ? ' · Dopo' : ''));
    if (on) when.append(mk('span', 'gi-live', 'IN ONDA'));
    box.append(when, mk('div', 'ep-title', p.title));
    if (on) { const bar = mk('div', 'gi-bar'); const f = mk('span', ''); f.style.width = Math.round(epg.progress(p, t) * 100) + '%'; bar.append(f); box.append(bar); }
    if (p.sub) box.append(mk('div', 'ep-sub', p.sub));
    if (p.desc || p.cat) box.append(mk('div', 'ep-desc', [p.cat, p.desc].filter(Boolean).join(' · ')));
    return box;
  }));
  if (!list.length) el.epgBody.replaceChildren(mk('div', 'ep-desc', 'Nessuna informazione sui programmi.'));
}

function openInfo() {
  if (!current) return;
  if (!epg.available()) epg.load();
  closePanel();
  el.syncBox.hidden = true;
  subs.closeBox();
  renderInfo();
  el.epg.hidden = false;
  el.epgBody.scrollTop = 0;
  (el.epgBody.querySelector('.epg-prog') || el.epgClose).focus({ preventScroll: true });
}

function closeInfo() {
  if (el.epg.hidden) return;
  el.epg.hidden = true;
  if (focused() && el.epg.contains(focused())) focused().blur();
  if (!el.info.hidden) el.info.focus({ preventScroll: true });
  wake();
}

export function toggleInfo() { if (el.epg.hidden) openInfo(); else closeInfo(); }
// ---------------------------------------------------------------- phone remote inside a side box
// The phone's arrows move a highlight of their own among the items of the open box (channel
// list, programme info, A/V sync), and OK presses the highlighted one. Focus follows when the
// browser allows it: a window that is not in front can ignore focus(), and then the arrows used
// to fall through to the video and change channel.
let remoteSel = null;
function openBox() {
  if (subs.boxOpen()) return subs.box();
  if (!el.syncBox.hidden) return el.syncBox;
  if (!el.panel.hidden) return el.panel;
  if (!el.epg.hidden) return el.epg;
  return null;
}
function boxItems(box) {
  return [...box.querySelectorAll('button, [tabindex="0"]')].filter(b => !b.hidden && !b.disabled && b.getClientRects().length);
}
function markRemote(b) {
  if (remoteSel && remoteSel !== b) remoteSel.classList.remove('rsel');
  remoteSel = b || null;
  if (!b) return;
  b.classList.add('rsel');
  try { b.focus({ preventScroll: true }); } catch { /* ignore */ }
  b.scrollIntoView({ block: 'nearest' });
}
function clearRemoteSel() { if (remoteSel) remoteSel.classList.remove('rsel'); remoteSel = null; }
function selIn(items) {
  const a = focused();
  return items.includes(a) ? a : items.includes(remoteSel) ? remoteSel : null;
}
// where the highlight starts: the current channel, the programme on air, the first A/V step
function startItem(box, items) {
  if (box === el.panel) return box.querySelector('.ch-row.current') || items.find(b => b.classList.contains('ch-row')) || items[0];
  if (box === el.epg) return box.querySelector('.epg-prog') || items[0];
  if (box === subs.box()) return items.find(b => b === subs.startItem()) || items[0];
  return [el.syncLater, el.syncEarlier, el.syncReset].find(b => items.includes(b)) || items[0];
}
/** After the phone opened a box: highlight where its arrows start. */
export function remoteMarkBox() {
  const box = openBox();
  if (!box) { clearRemoteSel(); return; }
  remoteMenu = true;
  const items = boxItems(box);
  if (items.length) markRemote(selIn(items) || startItem(box, items));
}
function remoteBoxKey(key) {
  const box = openBox();
  if (!box) { clearRemoteSel(); return false; }
  if (key !== 'Enter' && !key.startsWith('Arrow')) return false;
  remoteMenu = true;
  wake();
  const items = boxItems(box);
  if (!items.length) return true;
  let cur = selIn(items);
  if (!cur) {
    // nothing highlighted yet: the first press shows where the highlight starts
    cur = startItem(box, items);
    if (key !== 'Enter') { markRemote(cur); return true; }
  }
  if (key === 'Enter') { markRemote(cur); cur.click(); return true; }
  const horiz = key === 'ArrowLeft' || key === 'ArrowRight';
  // lists: ◀▶ do nothing (in the subtitles box they move along the quality buttons)
  if (horiz && box !== el.syncBox && !(box === subs.box() && cur.classList.contains('cc-model'))) { markRemote(cur); return true; }
  const d = key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 1;
  markRemote(items[Math.max(0, Math.min(items.length - 1, items.indexOf(cur) + d))]);
  return true;
}

const inSidePanel = (a) => (!el.panel.hidden && el.panel.contains(a)) || (!el.epg.hidden && el.epg.contains(a)) || (!el.syncBox.hidden && el.syncBox.contains(a)) || (subs.boxOpen() && subs.box().contains(a));
el.info.addEventListener('click', toggleInfo);
el.prog.addEventListener('click', openInfo);
el.epgClose.addEventListener('click', closeInfo);

// ---------------------------------------------------------------- audio/video sync (A/V button)
// Moves the sound earlier or later than the picture, like Kodi's audio offset. Saved per channel
// (until "Azzera"). It works where the player uses hls.js (Media Source): see avsync.js.
const AV_STEP = 50, AV_MAX = 3000;
let avTimer = 0;
const avKey = () => current ? (current.favEntry?.key || current.key) : '';
const fmtAv = (ms) => (ms > 0 ? '+' : ms < 0 ? '−' : '') + Math.abs(ms) + ' ms';
/** Why the sync can't work for the current video, or '' if it can. */
function avBlocked() {
  if (!current || current.audio) return 'Solo per i video.';
  if (casting) return 'Durante la trasmissione alla TV la sincronia la regola la TV.';
  if (!hasMse()) return 'Questo dispositivo non permette di spostare l\'audio (serve Media Source, assente su iPhone).';
  if (!looksHls(current.stream.url, current.stream.mime)) return 'Disponibile per i canali in diretta e gli stream HLS, non per i file video semplici.';
  if (avNative) return 'Con questo canale su questo dispositivo funziona solo il lettore di sistema, che non permette di spostare l\'audio.';
  const sb = hls?.bufferController?.sourceBuffer;
  if (hls && sb && Object.keys(sb).length && !avsync.separateAudio(hls)) return 'Questo canale trasmette audio e video in un unico flusso: la sincronia non si può regolare.';
  return '';
}
function updateSyncBtn() {
  el.sync.hidden = !current || current.audio || casting;
  el.sync.classList.toggle('active', !!avMs);
  el.syncBadge.textContent = avMs ? fmtAv(avMs) : '';
  el.sync.title = 'Sincronia audio' + (avMs ? ': ' + fmtAv(avMs) + ' (salvata per questo canale)' : ': voce prima o dopo il video');
}
function renderSync() {
  updateSyncBtn();
  if (el.syncBox.hidden) return;
  const blocked = avBlocked();
  el.syncVal.textContent = fmtAv(avMs);
  el.syncEarlier.disabled = !!blocked || avMs <= -AV_MAX;
  el.syncLater.disabled = !!blocked || avMs >= AV_MAX;
  el.syncReset.disabled = !avMs;
  el.syncNote.textContent = blocked || (avMs
    ? `La voce esce ${Math.abs(avMs)} ms ${avMs > 0 ? 'dopo' : 'prima'} rispetto al canale originale. Resta salvato per questo canale finché non premi Azzera.`
    : 'Se senti la voce prima del movimento delle labbra premi «Voce dopo», se la senti in ritardo premi «Voce prima». Ogni tocco sposta di 50 ms e il valore resta salvato per questo canale.');
}
function setAv(ms) {
  if (!current) return;
  ms = Math.max(-AV_MAX, Math.min(AV_MAX, Math.round(ms / AV_STEP) * AV_STEP));
  if (ms === avMs) return;
  avMs = ms;
  setAvSync(avKey(), ms);
  renderSync();
  changed();
  clearTimeout(avTimer);
  avTimer = setTimeout(applyAv, 700); // wait for the last of a series of taps
}
/** Apply a changed sync to what is playing: reload the buffer, or move from the native player to hls.js. */
function applyAv() {
  if (!current || casting || !localAttached) return;
  if (hls) { avsync.reload(hls); renderSync(); return; }
  if (!avMs || avBlocked()) return;
  const v = el.video, t = v.currentTime, live = isLive();
  showMsg('Passo al lettore che permette la sincronia…', 2500);
  attach(current.stream).then(() => {
    if (!live && t > 1) v.addEventListener('loadedmetadata', () => { v.currentTime = t; }, { once: true });
    return v.play().catch(() => {});
  }).catch(e => showMsg(e.message)).then(renderSync);
}
function openSync() {
  if (!current) return;
  closePanel();
  if (!el.epg.hidden) el.epg.hidden = true;
  subs.closeBox();
  el.syncBox.hidden = false;
  renderSync();
  const first = [el.syncLater, el.syncEarlier, el.syncReset].find(b => !b.disabled) || el.syncClose;
  first.focus({ preventScroll: true });
}
function closeSync() {
  if (el.syncBox.hidden) return;
  el.syncBox.hidden = true;
  if (focused() && el.syncBox.contains(focused())) focused().blur();
  if (!el.sync.hidden) el.sync.focus({ preventScroll: true });
  wake();
}
el.sync.addEventListener('click', () => { if (el.syncBox.hidden) openSync(); else closeSync(); });
el.syncClose.addEventListener('click', closeSync);
el.syncEarlier.addEventListener('click', () => setAv(avMs - AV_STEP));
el.syncLater.addEventListener('click', () => setAv(avMs + AV_STEP));
el.syncReset.addEventListener('click', () => { setAv(0); (el.syncLater.disabled ? el.syncClose : el.syncLater).focus({ preventScroll: true }); });

// ---------------------------------------------------------------- subtitles (CC button, see subtitles.js)
subs.init({
  changed: () => changed(),
  hasProxy: () => !!getProxy(),
  wake: () => wake(),
  beforeOpen: () => { closePanel(); el.epg.hidden = true; el.syncBox.hidden = true; },
  // generated subtitles on Safari: move from the system player to hls.js, where the sound can be
  // heard, and back to the system player (direct, when the channel allows it) when they are off
  reattach: () => {
    if (!current || casting || !localAttached || !looksHls(current.stream.url, current.stream.mime)) return;
    if (nativeWanted() === !hls) return;
    const v = el.video, t = v.currentTime, live = isLive();
    attach(current.stream).then(() => {
      if (!live && t > 1) v.addEventListener('loadedmetadata', () => { v.currentTime = t; }, { once: true });
      return v.play().catch(() => {});
    }).catch(e => showMsg(e.message));
  },
});

setInterval(() => { if (isOpen()) showProgramme(); }, 30000);
epg.onUpdate(() => {
  if (!isOpen()) return;
  showProgramme();
  if (!el.epg.hidden) renderInfo();
  changed();
});

export const channelNumbers = (items) => numberChannels(items.map(item => ({ item })));
const chNumber = (_it, i) => String(channels?.numbers?.[i] ?? i + 1);

function updateChannelUi() {
  const on = !!channels;
  el.chUp.hidden = el.chDown.hidden = el.chList.hidden = !on;
  if (!on) { el.panel.hidden = true; return; }
}

function showOsd(index, text) {
  const it = channels?.list[index]?.item;
  el.osdNum.textContent = text != null ? text : it ? chNumber(it, index) : '';
  el.osdName.textContent = text != null ? '' : it ? it.label : '';
  const nn = text == null && it ? epg.nowNext(it) : null;
  el.osdProg.textContent = nn?.now ? nn.now.title + ' · fino alle ' + epg.hhmm(nn.now.stop) : '';
  el.osd.hidden = false;
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => { el.osd.hidden = true; }, 2500);
}

/** Channel up (+1) / down (−1). Quick repeated presses only tune the last one. */
export function zap(delta) {
  if (!channels) return false;
  const n = channels.list.length;
  const from = pendingIndex >= 0 ? pendingIndex : channels.index;
  pendingIndex = ((from + delta) % n + n) % n;
  showOsd(pendingIndex);
  changed();
  clearTimeout(zapTimer);
  zapTimer = setTimeout(() => tune(pendingIndex), 450);
  return true;
}

// Number typed by the viewer = the number shown in the channel list (broadcast number when known, else position).
function findByNumber(num) {
  return channels.list.findIndex((c, i) => chNumber(c.item, i) === String(num));
}

export function jumpTo(num) {
  if (!channels) return false;
  const i = findByNumber(num);
  if (i < 0) { showOsd(-1, String(num)); showMsg('Canale ' + num + ' non presente in questo elenco', 2500); return false; }
  pendingIndex = i;
  showOsd(i);
  clearTimeout(zapTimer);
  tune(i);
  return true;
}

function typeDigit(d) {
  digits = (digits + d).slice(-4);
  showOsd(-1, digits + '–');
  clearTimeout(digitTimer);
  digitTimer = setTimeout(commitDigits, 1500);
}

function commitDigits() {
  clearTimeout(digitTimer);
  const n = parseInt(digits, 10);
  digits = '';
  if (n) jumpTo(n);
}

async function tune(index) {
  if (!channels) return;
  const list = channels.list;
  const entry = list[index];
  const token = ++zapToken;
  const keepClose = onCloseCb;
  if (index === channels.index && current) { pendingIndex = -1; return; }
  showMsg('Sintonizzo ' + entry.item.label + '…');
  try {
    const r = await entry.open();
    if (token !== zapToken || !isOpen()) return;
    await play(r.item, r.stream, { favEntry: r.favEntry, onClose: keepClose, channels: { list, index, numbers: channels.numbers }, keepFocus: true });
    showOsd(index);
  } catch (e) {
    if (token !== zapToken) return;
    pendingIndex = -1;
    showMsg(e.message || String(e), 4000);
  }
}

function renderPanel() {
  const cur = channels.index;
  el.chItems.replaceChildren(...channels.list.map((c, i) => {
    const b = document.createElement('button');
    b.className = 'ch-row focusable' + (i === cur ? ' current' : '');
    const num = document.createElement('span'); num.className = 'ch-num'; num.textContent = chNumber(c.item, i);
    const name = document.createElement('span'); name.className = 'ch-name'; name.textContent = c.item.label;
    const text = document.createElement('span'); text.className = 'ch-text'; text.append(name);
    const nn = epg.nowNext(c.item);
    if (nn?.now) { const pr = document.createElement('span'); pr.className = 'ch-prog'; pr.textContent = nn.now.title; text.append(pr); }
    b.append(num, text);
    b.addEventListener('click', () => { closePanel(); if (i !== channels.index) { pendingIndex = i; showOsd(i); tune(i); } });
    return b;
  }));
}

function openPanel() {
  if (!channels) return;
  if (!el.epg.hidden) { el.epg.hidden = true; }
  el.syncBox.hidden = true;
  subs.closeBox();
  renderPanel();
  el.panel.hidden = false;
  el.chNum.value = '';
  const row = el.chItems.children[channels.index];
  if (row) { row.scrollIntoView({ block: 'center' }); row.focus({ preventScroll: true }); }
}

function closePanel() {
  if (el.panel.hidden) return;
  el.panel.hidden = true;
  if (focused() && el.panel.contains(focused())) focused().blur();
  el.chList.focus({ preventScroll: true });
  wake();
}

export function togglePanel() { if (el.panel.hidden) openPanel(); else closePanel(); }

el.chUp.addEventListener('click', () => zap(1));
el.chDown.addEventListener('click', () => zap(-1));
el.chList.addEventListener('click', togglePanel);
el.chClose.addEventListener('click', closePanel);
el.chNum.addEventListener('input', () => { el.chNum.value = el.chNum.value.replace(/\D/g, '').slice(0, 4); });

// ---------------------------------------------------------------- wiring
const v = el.video;
v.addEventListener('timeupdate', () => {
  updateSeekUi();
  saveResume(false);
});
v.addEventListener('durationchange', updateSeekUi);
v.addEventListener('progress', updateSeekUi);
v.addEventListener('loadedmetadata', updateSeekUi);
el.dur.addEventListener('click', () => { if (isLive() && el.dur.classList.contains('behind')) goLive(); });
// On the TV app the controls only come back when asked (OK), not when a new channel starts
const tvIdle = () => document.body.classList.contains('tv') && el.ui.classList.contains('idle');
v.addEventListener('playing', () => { showMsg(''); el.play.innerHTML = '&#10074;&#10074;'; if (!tvIdle()) wake(); });
// slow connection: after a stall the playback waits for a few seconds of buffer (netbuf.js);
// that pause is not the viewer's, so the controls, the remote and the group don't see it
netbuf.guard(v, { onMsg: (t) => showMsg(t), hlsActive: () => !!hls, onStall: lowerQuality });
v.addEventListener('pause', () => { if (netbuf.isHolding(v)) return; el.play.innerHTML = '&#9654;'; if (!tvIdle()) wake(); saveResume(true); });
// short waits (a channel change, a quick reload of the playlist) don't flash «Buffering…»
let waitTimer = 0;
v.addEventListener('waiting', () => {
  clearTimeout(waitTimer);
  waitTimer = setTimeout(() => { if (v.readyState < 3 && !v.paused) showMsg('Buffering…'); }, 1200);
});
for (const ev of ['playing', 'canplay', 'pause', 'emptied']) v.addEventListener(ev, () => clearTimeout(waitTimer));
for (const ev of ['play', 'pause', 'playing', 'volumechange']) v.addEventListener(ev, () => { if (!netbuf.isHolding(v)) changed(); });
v.addEventListener('volumechange', () => { el.vol.value = Math.round(v.volume * 100); });
v.addEventListener('ended', () => { if (current) setResume(current.key, 0, 0); el.play.innerHTML = '&#9654;'; });
v.addEventListener('error', () => {
  if (hls || !current) return; // hls.js reports its own errors
  const code = v.error?.code;
  if (TV_APP && nativeStage < 2 && looksHls(current.stream.url, current.stream.mime)) {
    nativeErr = code || 0;
    // the proxy resolves redirectors and serves the playlist with the HLS type, which the
    // native player may need; if that fails too, use hls.js
    const viaProxy = nativeStage === 0 && getProxy() && !current.stream.proxy;
    nativeStage = viaProxy ? 1 : 2;
    const stream = viaProxy ? { ...current.stream, proxy: true, m3u8Name: true } : current.stream;
    // the new engine may let the ads be seen where the old one couldn't (hls.js reads every playlist)
    attach(stream).then(() => { startAdMute(); return v.play().catch(() => {}); }).catch(e => showMsg(e.message));
    return;
  }
  // Many live URLs (redirectors, extension-less links) are HLS in disguise:
  // when the browser cannot play them natively, retry with the HLS engine.
  if (code === 4 && !triedHls && !looksHls(current.stream.url, current.stream.mime)) {
    triedHls = true;
    showMsg('Provo come stream HLS…');
    const stream = { ...current.stream, mime: 'application/vnd.apple.mpegurl' };
    current.stream = stream;
    // the new engine may let the ads be seen where the old one couldn't (hls.js reads every playlist)
    attach(stream).then(() => { startAdMute(); return v.play().catch(() => {}); }).catch(e => showMsg(e.message));
    return;
  }
  const reasons = { 1: 'interrotto', 2: 'errore di rete', 3: 'errore di decodifica', 4: 'formato non supportato o stream non raggiungibile' };
  showMsg('Impossibile riprodurre: ' + (reasons[code] || 'errore sconosciuto'));
});

el.play.addEventListener('click', togglePlay);
el.rew.addEventListener('click', () => skip(-10));
el.fwd.addEventListener('click', () => skip(30));
el.close.addEventListener('click', close);
el.fs.addEventListener('click', toggleFullscreen);
el.route.addEventListener('click', () => { toggleStats(); wake(); });
el.stats.addEventListener('click', () => toggleStats(false));
el.pip.addEventListener('click', () => { (inPip() ? exitPip() : enterPip(true)); wake(); });
// Going back to the app from the floating window: some browsers pause the video on the way.
// If it was playing and the app is visible again (not closed with the window's ✕), carry on.
let pipLeftAt = 0, pausedAt = 0, wasInPip = false;
v.addEventListener('pause', () => { pausedAt = Date.now(); });
function resumeAfterPip() {
  const now = Date.now();
  if (document.visibilityState !== 'visible' || !isOpen() || casting || !v.paused) return;
  if (now - pipLeftAt < 2500 && now - pausedAt < 2500) v.play().catch(() => {});
}
// Floating window closed with its ✕ (or swiped away) while the app is in the background: the
// video must stay stopped. Android otherwise resumed it by itself later (e.g. at the end of a
// phone or intercom call that had taken the audio), sound only, with no window and no way back.
// Going back to the app from the window also closes it, but the page turns visible at once.
let pipDismissed = false, dismissTimer = 0;
function hiddenNoPip() { return document.visibilityState === 'hidden' && !inPip(); }
function checkDismissed() {
  if (!hiddenNoPip() || !isOpen() || casting || current?.audio) return;
  pipDismissed = true;
  if (!v.paused) v.pause();
}
v.addEventListener('play', () => {
  if (pipDismissed && hiddenNoPip() && !casting) v.pause();
});
function pipChanged() {
  const on = inPip();
  el.pip.classList.toggle('active', on);
  clearTimeout(dismissTimer);
  if (on) pipDismissed = false;
  if (wasInPip && !on && document.visibilityState === 'hidden') dismissTimer = setTimeout(checkDismissed, 1000);
  if (wasInPip && !on) {
    pipLeftAt = Date.now(); setTimeout(resumeAfterPip, 300); setTimeout(resumeAfterPip, 1200);
    setTimeout(resyncOrientation, 300); setTimeout(resyncOrientation, 1200);
  }
  wasInPip = on;
}
v.addEventListener('enterpictureinpicture', pipChanged);
v.addEventListener('leavepictureinpicture', pipChanged);
v.addEventListener('webkitpresentationmodechanged', pipChanged);
// Leaving the app (home button, app switcher) while a video plays: try to keep it in a floating
// window. Safari does this by itself (autopictureinpicture); Chrome allows it only in some cases.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { pipDismissed = false; clearTimeout(dismissTimer); setTimeout(resumeAfterPip, 200); setTimeout(resyncOrientation, 300); }
  if (document.visibilityState === 'hidden' && isOpen() && !casting && !current?.audio && (!v.paused || netbuf.isHolding(v)) && !inPip()) enterPip();
});
el.fav.addEventListener('click', () => {
  if (!current?.favEntry) return;
  toggleFavourite(current.favEntry);
  updateFavBtn();
});
el.vol.addEventListener('input', () => { v.volume = el.vol.value / 100; });
el.seek.addEventListener('input', () => {
  seeking = true;
  const w = isLive() ? liveWindow() : null;
  if (w) { el.cur.textContent = '−' + fmt(w.end - (w.start + (el.seek.value / 1000) * (w.end - w.start))); return; }
  if (isFinite(v.duration)) el.cur.textContent = fmt((el.seek.value / 1000) * v.duration);
});
el.seek.addEventListener('change', () => {
  if (casting) {
    const d = cast.remoteDuration();
    if (d > 0 && !current?.item.live) cast.seek((el.seek.value / 1000) * d);
    seeking = false;
    return;
  }
  const w = isLive() ? liveWindow() : null;
  if (w) {
    v.currentTime = Math.min(w.end - 3, w.start + (el.seek.value / 1000) * (w.end - w.start));
    seeking = false;
    updateSeekUi();
    return;
  }
  if (isFinite(v.duration)) v.currentTime = (el.seek.value / 1000) * v.duration;
  seeking = false;
});
// Tapping the picture: on touch screens it shows/hides the controls (like a TV
// remote overlay); with a mouse a click toggles play/pause as on desktop players.
let lastPointer = 'mouse';
let swipe = null;          // touch start, for vertical swipes = channel up/down
let swallowClick = false;
el.root.addEventListener('pointerdown', (e) => {
  lastPointer = e.pointerType || 'mouse';
  const onBackground = !e.target.closest('.player-top, .player-bottom, .player-channels, .player-epg, .player-sync, .player-cc');
  // Swipes that start near the screen edges are the system's (home bar, notifications, back): ignore them.
  const H = innerHeight, W = innerWidth, edgeY = Math.max(64, H * 0.15), edgeX = 32;
  const inEdge = e.clientY < edgeY || e.clientY > H - edgeY || e.clientX < edgeX || e.clientX > W - edgeX;
  swipe = channels && e.pointerType === 'touch' && onBackground && !inEdge ? { x: e.clientX, y: e.clientY, t: Date.now() } : null;
}, { capture: true, passive: true });
el.root.addEventListener('pointerup', (e) => {
  const s = swipe; swipe = null;
  if (!s || !channels || document.visibilityState !== 'visible' || zoom.busy()) return;
  const dx = e.clientX - s.x, dy = e.clientY - s.y;
  if (Math.abs(dy) > 60 && Math.abs(dy) > 1.5 * Math.abs(dx) && Date.now() - s.t < 1000) {
    swallowClick = true;
    setTimeout(() => { swallowClick = false; }, 400);
    zap(dy < 0 ? 1 : -1); // swipe up = next channel
  }
}, { passive: true });
el.root.addEventListener('pointercancel', () => { swipe = null; }, { passive: true });
el.root.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') wake(); }, { passive: true });
for (const bar of el.ui.querySelectorAll('.player-top, .player-bottom')) bar.addEventListener('pointerdown', wake, { passive: true });

function hideControls() {
  clearTimeout(idleTimer);
  el.ui.classList.add('idle');
  if (el.ui.contains(focused())) focused().blur();
}

function onBackgroundTap() {
  if (swallowClick) { swallowClick = false; return; }
  if (zoom.swallowClick()) return; // end of a pinch or of a drag of the enlarged picture
  // automatic full screen got lost (back from the floating window, back gesture…): a tap restores it
  if (lastPointer === 'touch' && autoFullscreen()) { wake(); return; }
  if (subs.boxOpen()) { subs.closeBox(); return; }
  if (!el.syncBox.hidden) { closeSync(); return; }
  if (!el.panel.hidden) { closePanel(); return; }
  if (!el.epg.hidden) { closeInfo(); return; }
  const hidden = el.ui.classList.contains('idle');
  if (lastPointer === 'mouse') { if (hidden) wake(); else togglePlay(); return; }
  if (hidden) wake(); else hideControls();
}
el.root.querySelector('.player-stage').addEventListener('click', onBackgroundTap);
// Android opens the floating window by itself only for a full screen video. If full screen got
// lost (back from the floating window or another app, notification shade…) leaving the app only
// left the media notification. So any tap in the player, on its buttons too, brings the automatic
// full screen back, except the buttons that decide about full screen themselves.
el.root.addEventListener('click', (e) => {
  if (lastPointer !== 'touch' || document.fullscreenElement) return;
  if (e.target.closest && e.target.closest('#pl-fs, #pl-pip, #pl-close, #pl-cast')) return;
  if (e.target.closest && !e.target.closest('.player-top, .player-bottom, .player-channels, .player-epg, .player-sync, .player-cc')) return; // the picture: onBackgroundTap
  autoFullscreen();
}, true);
zoom.init({ root: el.root, video: el.video, enabled: () => isOpen() && !!current && !current.audio && !casting });
el.ui.addEventListener('click', (e) => { if (e.target === el.ui) onBackgroundTap(); });
window.addEventListener('pagehide', () => saveResume(true));

// ---------------------------------------------------------------- phone remote (remote-host.js)
// What the phone shows and the commands it sends. The remote only calls these functions, so it
// behaves exactly like the buttons on screen.
const changeListeners = new Set();
let changeTimer = 0, listVersion = 0, lastList = null;
/** Calls fn when what the remote shows changes (list = the channel list changed too). */
export const onChange = (fn) => { changeListeners.add(fn); return () => changeListeners.delete(fn); };
function changed(soon = false) {
  if (!changeListeners.size) return;
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => {
    const list = channels?.list || null;
    if (list !== lastList) { lastList = list; listVersion++; }
    for (const fn of changeListeners) { try { fn(); } catch (e) { console.warn(e); } }
  }, soon ? 0 : 120);
}

// iPhone/iPad: a web page can't change the volume (only the device buttons can)
const VOLUME_FIXED = (() => { try { const a = document.createElement('audio'); a.volume = 0.5; return a.volume !== 0.5; } catch { return true; } })();

let remoteActive = false;
let unmuteOnTouch = false;
/** The remote opened a channel while nobody touched this screen: the browser may refuse sound. */
function mutedFallback(err) {
  if (!remoteActive || !err || err.name !== 'NotAllowedError' || el.video.muted) return false;
  el.video.muted = true;
  setUnmuteOnTouch(true);
  el.video.play().then(() => showMsg('Il browser ha tolto l\'audio: tocca lo schermo una volta per riattivarlo', 6000)).catch(() => showMsg('Tocca ▶ per avviare'));
  changed();
  return true;
}
function setUnmuteOnTouch(on) {
  unmuteOnTouch = !!on;
  el.unmute.hidden = !unmuteOnTouch;
}
// iPhone/iPad (WebKit) count only a tap's end, a click or a key as a real gesture, not pointerdown
function unmuteNow(e) {
  if (!unmuteOnTouch || !e.isTrusted) return;
  setUnmuteOnTouch(false);
  el.video.muted = false;
  if (el.video.paused && isOpen() && !casting) el.video.play().catch(() => {});
  changed();
}
for (const ev of ['pointerdown', 'touchend', 'click', 'keydown']) document.addEventListener(ev, unmuteNow, true);
el.unmute.addEventListener('click', (e) => { e.stopPropagation(); if (yielded) takeAudioBack(); else unmuteNow(e); });
// this player plays with its sound (opened, or sound turned back on): the detached windows go quiet
v.addEventListener('playing', () => { if (!v.muted && !yielded) claimAudio(); });
v.addEventListener('volumechange', () => { if (isOpen() && !v.muted && v.volume > 0) { if (yielded) { yielded = false; el.unmute.hidden = true; el.unmute.innerHTML = '&#128263; Tocca per l\'audio'; } claimAudio(); } });
// iPhone/iPad: the video only gets sound if it was touched by a tap. Opening a video waits for the
// add-on (a network request), and by then Safari no longer counts the tap, so the first video of a
// visit started muted or not at all. Unlocking the (still empty) video on the first tap of the
// visit lets every later play() have its sound.
let mediaUnlocked = false;
function unlockMedia(e) {
  if (mediaUnlocked || !e.isTrusted) return;
  const v = el.video;
  if (v.currentSrc || v.src || isOpen()) return;
  mediaUnlocked = true;
  try { v.load(); } catch { /* ignore */ }
  for (const ev of ['touchend', 'click', 'keydown']) document.removeEventListener(ev, unlockMedia, true);
}
for (const ev of ['touchend', 'click', 'keydown']) document.addEventListener(ev, unlockMedia, true);
export function setRemoteActive(on) { remoteActive = !!on; }

/** The player as the remote shows it. */
export function remoteState() {
  if (!isOpen() || !current) return { open: false, volume: Math.round(el.video.volume * 100), muted: el.video.muted, volFixed: VOLUME_FIXED, fs: !!fsElement() };
  const v = el.video, it = current.item;
  const idx = pendingIndex >= 0 ? pendingIndex : channels ? channels.index : -1;
  const shown = idx >= 0 && channels ? channels.list[idx].item : it;
  const live = isLive();
  const w = live ? liveWindow() : null;
  return {
    open: true, label: shown.label, number: idx >= 0 && channels ? chNumber(shown, idx) : '', index: idx, listVersion: channels ? listVersion : 0,
    thumb: /^https:\/\//.test(shown.thumb || '') ? shown.thumb : '', live: !!live, audio: !!current.audio,
    guide: shown.live ? { id: shown.guide?.id || '', name: shown.guide?.name || '', key: shown.key || '' } : null,
    paused: casting ? false : v.paused && !netbuf.isHolding(v), casting, volume: Math.round(v.volume * 100), muted: v.muted, volFixed: VOLUME_FIXED || casting,
    pos: live ? (w ? Math.round(v.currentTime - w.end) : 0) : Math.round(v.currentTime || 0), dur: live ? 0 : Math.round(v.duration || 0),
    canSeek: !live || !!w, av: avMs, avBlocked: current.audio ? 'Solo per i video.' : avBlocked(), fs: !!fsElement(),
    subs: current.audio ? null : subs.state(),
  };
}

/** The channels the player can zap through (for the phone's list), or null. */
export function remoteChannels() {
  if (!channels || !isOpen()) return null;
  return { version: listVersion, items: channels.list.map((c, i) => remoteItem(c.item, chNumber(c.item, i))) };
}
export const remoteItem = (it, number) => ({ label: it.label, number: String(number ?? ''), key: it.key || '', live: !!it.live, guide: it.guide ? { id: it.guide.id || '', name: it.guide.name || '' } : undefined });

/** The remote picked channel i of the player's list. */
export function tuneTo(i) {
  if (!channels || !(i >= 0 && i < channels.list.length)) return false;
  closePanel();
  if (i === channels.index && pendingIndex < 0) return true;
  pendingIndex = i; showOsd(i); clearTimeout(zapTimer); tune(i); changed();
  return true;
}
export function setVolume(pct) {
  if (casting) return;
  const v = el.video;
  v.volume = Math.max(0, Math.min(100, Math.round(pct))) / 100;
  if (v.volume > 0 && v.muted) { v.muted = false; setUnmuteOnTouch(false); }
  if (isOpen()) wake();
}
export function toggleMute() { el.video.muted = !el.video.muted; setUnmuteOnTouch(false); }
export function avStep(dir) { if (current && !avBlocked()) setAv(avMs + Math.sign(dir) * AV_STEP); }
export function avReset() { setAv(0); }
export function toggleSync() { if (el.syncBox.hidden) openSync(); else closeSync(); }
export function toggleSubs() { subs.toggle(); }
export function toggleSubsBox() { subs.toggleBox(); }
export function typeNumber(num) { return jumpTo(parseInt(num, 10)); }

// Full screen from the phone. Browsers only allow entering full screen right after a tap or a
// key on this screen (leaving is always allowed), so when the request is refused the next tap
// or key here enters it. The whole page goes full screen, so it stays so between videos.
let remoteFs = false, fsArmed = false;
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
function enterPageFs() {
  const d = document.documentElement;
  const req = d.requestFullscreen ? d.requestFullscreen({ navigationUI: 'hide' }) : d.webkitRequestFullscreen ? Promise.resolve(d.webkitRequestFullscreen()) : Promise.reject(new Error('no'));
  return req.then(() => { remoteFs = true; });
}
function armFs(on) {
  fsArmed = on;
  const box = document.getElementById('fs-hint');
  if (box) box.hidden = !on;
}
function fsOnTouch(e) {
  if (!fsArmed || !e.isTrusted) return;
  armFs(false);
  if (!fsElement()) enterPageFs().catch(() => {});
}
document.addEventListener('pointerdown', fsOnTouch, true);
document.addEventListener('keydown', fsOnTouch, true);
/** Resolves to 'on', 'off' or 'blocked' (the browser wants a tap on this screen first). */
export async function remoteFullscreen() {
  if (fsElement()) {
    armFs(false);
    await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    return 'off';
  }
  if (fsArmed) { armFs(false); return 'off'; } // second press: cancel the pending request
  try { await enterPageFs(); return 'on'; } catch { armFs(true); setTimeout(() => armFs(false), 20000); return 'blocked'; }
}
export const isFullscreen = () => !!fsElement();

// the phone's OK opened the controls ("menu"); cleared when they hide again
let remoteMenu = false;
new MutationObserver(() => {
  const idle = el.ui.classList.contains('idle');
  if (idle) remoteMenu = false;
  // hide the mouse pointer together with the controls, over the whole player (picture included)
  el.root.classList.toggle('idle', idle);
}).observe(el.ui, { attributes: true, attributeFilter: ['class'] });
