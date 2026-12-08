// «Silenzia la pubblicità»: on live TV some broadcasters mark their ad breaks in the HLS playlist
// (SCTE-35 cues carried as EXT-X-DATERANGE SCTE35-OUT/IN, or EXT-X-CUE-OUT/IN tags). When the
// option is on and the channel is one of those, the media playlist is read again every few
// seconds (a few KB, straight from the broadcaster: never through the proxy) and the sound is
// turned off while the picture on screen is inside a marked break. Channels without markers
// (Rai, Mediaset, La7…) are left alone: no guessing, so no false alarms.
//
// With hls.js (computers, Android) the player already downloads the playlist every few seconds:
// its text is handed over here (ingest), on every live channel, at no extra cost. A channel not in
// the list that turns out to mark its breaks is remembered in «adfound», which travels with sync,
// so iPad/iPhone/Safari (native HLS: the page can't see the playlist) start watching it too.
import { load, save } from './storage.js';

/** Streams (host + path) whose live playlists were seen carrying ad markers (survey of 30/11/2026). */
export const MARKER_HOSTS = [
  /^([^/]+\.)?enhanced\.live\//,         // Warner Bros. Discovery: Nove, DMAX, Real Time, Food Network, Giallo, HGTV, Discovery…
  /^hlslive-web-gcdn-skycdn-it\.akamaized\.net\/TACT\/12221\//, // Sky TG24 (TV8 and Cielo, same CDN, carry no markers)
];

const MAX_OPEN = 5 * 60 * 1000;   // a break with no end in sight: give the sound back after 5 minutes at most
const MAX_BREAK = 10 * 60 * 1000; // a declared duration longer than this is not an ad break
const LEAD = 300;                 // mute a moment early: the cue is frame accurate, the clock is not

/** The broadcaster's address inside a (possibly proxied) stream address. */
function realUrl(url) {
  try {
    const u = new URL(url, location.href);
    const inner = u.searchParams.get('url');
    return inner && /^https?:/i.test(inner) ? new URL(inner) : u;
  } catch { return null; }
}

function key(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

/** Channels found marking their breaks on some device of the group: { key: { u, label, at } }. */
export function found() { return load('adfound', {}) || {}; }
export function remember(url, label = '') {
  const m = found(), k = key(url);
  if (m[k]) return false;
  m[k] = { u: url, label: String(label).slice(0, 60), at: Date.now() };
  return save('adfound', m);
}

export function hasMarkers(url) {
  const u = realUrl(url);
  if (u && MARKER_HOSTS.some(re => re.test(u.hostname + u.pathname))) return true;
  return !!found()[key(url)];
}

function attrs(s) {
  const out = {};
  for (const m of s.matchAll(/([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

/** SCTE-35 segmentation type of a hex cue (0x30… = advertisement / placement opportunity). */
export function segType(hex) {
  if (!hex) return -1;
  const h = hex.replace(/^0x/i, '').toUpperCase();
  const i = h.indexOf('43554549'); // "CUEI" segmentation descriptor
  if (i < 0) return -1;
  // id(4) cancel(1) flags(1) [duration(5)] upid type(1) len(1) upid(len) type(1)
  let p = i + 8 + 8 + 2;
  if (p + 2 > h.length) return -1;
  const cancel = parseInt(h.substr(p - 2, 2), 16) & 0x80;
  if (cancel) return -1;
  const flags = parseInt(h.substr(p, 2), 16); p += 2;
  if (!(flags & 0x80)) return -1;       // per-component segmentation: not used for ad breaks
  if (flags & 0x40) p += 10;            // segmentation duration
  p += 2;                               // upid type
  const len = parseInt(h.substr(p, 2), 16); p += 2 + len * 2;
  const t = parseInt(h.substr(p, 2), 16);
  return isNaN(t) ? -1 : t;
}
const AD_TYPES = new Set([0x22, 0x30, 0x32, 0x34, 0x36, 0x38, 0x3A, 0x3C, 0x3E, 0x44, 0x46]);

/**
 * Ad breaks marked in a media playlist, as wall-clock times (ms).
 * @returns {{ breaks: {id, start, end}[], edge: number|null, target: number }}
 */
export function parsePlaylist(text) {
  const breaks = [];
  const byId = new Map();
  let pdt = null, edge = null, target = 6, open = null, pendingDur = 0, holdBack = null;
  const add = (b) => { if (b.end != null && (b.end <= b.start || b.end - b.start > MAX_BREAK)) return; breaks.push(b); if (b.id) byId.set(b.id, b); };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) target = parseFloat(line.slice(22)) || target;
    else if (line.startsWith('#EXT-X-SERVER-CONTROL:')) { const hb = parseFloat(attrs(line.slice(22))['HOLD-BACK']); if (hb > 0) holdBack = hb; }
    else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) { const t = Date.parse(line.slice(25)); if (!isNaN(t)) pdt = t; }
    else if (line.startsWith('#EXTINF:')) { pendingDur = parseFloat(line.slice(8)) || 0; }
    else if (line.startsWith('#EXT-X-DATERANGE:')) {
      const a = attrs(line.slice(17));
      const start = Date.parse(a['START-DATE']);
      if (isNaN(start)) continue;
      const dur = parseFloat(a.DURATION || a['PLANNED-DURATION']);
      const endDate = Date.parse(a['END-DATE']);
      const end = !isNaN(endDate) ? endDate : isFinite(dur) ? start + dur * 1000 : null;
      if (a['SCTE35-OUT']) {
        const t = segType(a['SCTE35-OUT']);
        if (t !== -1 && !AD_TYPES.has(t)) continue;
        const known = byId.get(a.ID);
        if (known) { if (end != null) { known.end = end; known.final = true; } } else add({ id: a.ID, start, end, final: end != null });
      } else if (a['SCTE35-IN'] && a.ID) {
        const known = byId.get(a.ID);
        const close = !isNaN(endDate) ? endDate : start;
        if (known) { known.end = close; known.final = true; }
      }
    } else if (/^#EXT-X-CUE-OUT(:|$)/.test(line)) {
      const v = line.slice(15);
      const a = attrs(v);
      const d = parseFloat(a.DURATION || v);
      open = { id: a.ID ? 'cue-' + a.ID : '', start: null, end: null, dur: isFinite(d) ? d * 1000 : null };
    } else if (line.startsWith('#EXT-X-CUE-SPAN:') && !open) {
      // Sky: the CUE-OUT has left the playlist window, each segment of the break says how far in it is
      const a = attrs(line.slice(16));
      const m = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(a.TIMEFROMSIGNAL || '');
      const back = m ? ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 : NaN;
      const id = a.ID ? 'cue-' + a.ID : '';
      if (isFinite(back) && !(id && byId.has(id))) open = { id, start: null, back, end: null, dur: null, span: true };
    } else if (line.startsWith('#EXT-X-CUE-OUT-CONT:') && !open) {
      const a = attrs(line.slice(20));
      const el = parseFloat(a.ElapsedTime || a.ELAPSEDTIME), d = parseFloat(a.Duration || a.DURATION);
      if (isFinite(el)) open = { id: '', start: null, back: el * 1000, end: null, dur: isFinite(d) ? d * 1000 : null };
    } else if (/^#EXT-X-CUE-IN\b/.test(line)) {
      const id = attrs(line.slice(14)).ID;
      const b = id && byId.get('cue-' + id) || breaks[breaks.length - 1];
      if (open) open.closeNext = true;
      else if (b && b.id.startsWith('cue-')) b.closeNext = true;
    } else if (line[0] !== '#') {
      // a segment: it starts at pdt and lasts pendingDur
      if (pdt != null) {
        for (const b of breaks) if (b.closeNext) { b.end = pdt; b.final = true; delete b.closeNext; }
        if (open) {
          if (open.closeNext) { /* CUE-OUT and CUE-IN with nothing between: ignore */ open = null; }
          else {
            const start = pdt - (open.back || 0);
            const b = { id: open.id || 'cue-' + Math.round(start / 1000), start, end: open.dur ? start + open.dur : null, final: !!open.dur, ongoing: !!open.span };
            add(b);
            open = null;
          }
        }
        pdt += pendingDur * 1000;
        edge = pdt;
      }
      pendingDur = 0;
    }
  }
  for (const b of breaks) {
    if (b.closeNext) { b.end = edge; b.final = true; delete b.closeNext; }
    // still going on at the live edge, end not known yet: until the edge (moved on at every read)
    if (b.end == null && b.ongoing) b.end = edge;
    delete b.ongoing;
  }
  return { breaks, edge, target, holdBack: holdBack ?? 3 * target };
}

/** First variant of a master playlist (the markers are in the media playlists). */
function firstVariant(text, base) {
  const lines = text.split(/\r?\n/);
  const i = lines.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
  if (i < 0) return null;
  const next = lines.slice(i + 1).find(l => l.trim() && !l.startsWith('#'));
  return next ? new URL(next.trim(), base).href : null;
}

/**
 * Watches one live stream.
 * @param {object} o  { video, url, getHls: () => hls|null, onState: (inBreak, info) => void }
 */
export function watch(o) {
  const v = o.video;
  let stopped = false, mediaUrl = null, timer = 0, tick = 0, failures = 0, fed = false, told = false;
  const known = new Map(); // id → break
  let lastEdge = null, anchor = null, clock = '';
  let mutedByUs = false, skipId = null, curId = null, savedVol = 1;
  // o.volume: also take the volume to 0 (the Fire TV WebView's own HLS player ignores muted)
  function hush() { mutedByUs = true; if (o.volume) { savedVol = v.volume || savedVol; v.volume = 0; } v.muted = true; }
  function unhush() { if (!mutedByUs) return; mutedByUs = false; if (o.volume && v.volume === 0) v.volume = savedVol; v.muted = false; }

  async function fetchText(u) {
    const r = await fetch(u, { cache: 'no-store', credentials: 'omit' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return [r.url || u, await r.text()];
  }
  function absorb(text) {
    const p = parsePlaylist(text);
    for (const b of p.breaks) {
      const old = known.get(b.id);
      if (!old) known.set(b.id, b);
      else if (b.final) { old.end = b.end; old.final = true; }
      else if (!old.final && b.end != null) old.end = Math.max(old.end ?? 0, b.end);
    }
    if (p.edge) lastEdge = { at: Date.now(), edge: p.edge, target: p.target, holdBack: p.holdBack };
    // forget breaks long gone
    const now = playing() ?? Date.now();
    for (const [id, b] of known) if ((b.end ?? b.start + MAX_OPEN) < now - 15 * 60 * 1000) known.delete(id);
    if (p.breaks.length && !told) { told = true; o.onFound?.(); }
    return p;
  }
  /** A playlist the player downloaded anyway (hls.js): no need to fetch it ourselves. */
  function ingest(text) {
    if (stopped || typeof text !== 'string' || !text.startsWith('#EXTM3U')) return;
    fed = true;
    clearTimeout(timer);
    absorb(text);
  }
  async function poll() {
    if (stopped || fed) return;
    let wait = 6000;
    try {
      const h = o.getHls();
      const lv = h && h.levels && h.levels[h.currentLevel >= 0 ? h.currentLevel : 0];
      let u = (lv && (lv.url?.[0] || lv.uri || (typeof lv.url === 'string' ? lv.url : null))) || mediaUrl;
      let text;
      if (!u) {
        const [final, t] = await fetchText(o.url);
        const variant = firstVariant(t, final);
        if (variant) { mediaUrl = variant; [, text] = await fetchText(variant); } else { mediaUrl = final; text = t; }
      } else { [, text] = await fetchText(u); }
      if (stopped || fed) return;
      const p = absorb(text);
      wait = Math.max(4000, Math.min(10000, p.target * 1000));
      failures = 0;
    } catch {
      // blocked by the broadcaster (CORS) or offline: try a few times, then give up quietly
      if (++failures >= 3) { stop(); return; }
      wait = 15000;
    }
    timer = setTimeout(poll, wait);
  }

  /** Wall-clock time of the picture on screen (ms), or null. */
  function playing() {
    const h = o.getHls();
    const d = h && h.playingDate;
    if (d && !isNaN(d.getTime())) { clock = 'hls.js'; return d.getTime(); }
    if (typeof v.getStartDate === 'function') {
      const s = v.getStartDate().getTime();
      if (s && !isNaN(s)) { clock = 'start date'; return s + v.currentTime * 1000; }
    }
    if (!lastEdge) { clock = ''; return null; }
    // native players without a start date (Android WebView, Fire TV): the live window, when the
    // player reports a real one, tells how far behind the edge the picture is
    const sk = v.seekable, ct = v.currentTime;
    const end = sk && sk.length ? sk.end(sk.length - 1) : NaN, start = sk && sk.length ? sk.start(0) : NaN;
    if (isFinite(end) && end - start >= 2 * lastEdge.target && end >= ct && end - ct < 600) {
      clock = 'live window';
      return lastEdge.edge + (Date.now() - lastEdge.at) - (end - ct) * 1000;
    }
    // no usable window (empty, [0,0], infinite): native players start HOLD-BACK (3 segments) from
    // the edge; from there on the stream moves with currentTime
    if (!(ct > 0) || v.readyState < 2) { clock = ''; return null; }
    if (!anchor || ct < anchor.ct - 1) anchor = { ct, wall: lastEdge.edge + (Date.now() - lastEdge.at) - lastEdge.holdBack * 1000 };
    clock = 'estimate';
    return anchor.wall + (ct - anchor.ct) * 1000;
  }

  // seconds to the end of the break; none while its end is only «the live edge for now»
  // (Sky TG24 joined during a break: that end moves on at every read, a countdown would jump)
  const leftOf = (b, t) => b.final ? Math.max(0, Math.round((b.end - t) / 1000)) : 0;

  function check() {
    if (stopped) return;
    const t = playing();
    let hit = null;
    if (t != null && !v.paused) {
      for (const b of known.values()) {
        const end = b.end ?? Math.min(b.start + MAX_OPEN, lastEdge ? lastEdge.edge + 30000 : Infinity);
        if (t >= b.start - LEAD && t < end) { hit = { ...b, end }; break; }
      }
    }
    const id = hit ? hit.id : null;
    if (id !== curId) {
      curId = id;
      if (id && id !== skipId && !v.muted) hush();
      if (!id && mutedByUs) unhush();
      o.onState(!!id && id !== skipId && mutedByUs, hit ? { left: leftOf(hit, t) } : null);
    } else if (id && mutedByUs) {
      o.onState(true, { left: leftOf(hit, t) });
    }
  }
  // the user turned the sound back on during a break: leave this break alone
  const onVolume = () => {
    if (!mutedByUs || (v.muted && !(o.volume && v.volume > 0))) return;
    unhush(); skipId = curId; o.onState(false, { user: true });
  };
  v.addEventListener('volumechange', onVolume);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer); clearInterval(tick);
    v.removeEventListener('volumechange', onVolume);
    unhush();
    o.onState(false, null);
  }
  /** «Riattiva l'audio» on the notice: sound back for the rest of this break. */
  function unmute() {
    if (!curId) return;
    skipId = curId;
    unhush();
    o.onState(false, { user: true });
  }
  // poll: read the playlist ourselves (native HLS); with hls.js the player hands it over, but if
  // nothing arrives (another loader) a known channel falls back to reading it after a while
  if (o.poll !== false) poll();
  else if (o.fallback) timer = setTimeout(() => { if (!fed) poll(); }, 20000);
  tick = setInterval(check, 500);
  /** For the player's info panel: how the clock is read and what was seen. */
  const status = () => ({ clock, fed, polling: !fed && !stopped && !!timer, breaks: known.size, failures });
  return { stop, unmute, ingest, playing, status, breaks: () => [...known.values()] };
}
