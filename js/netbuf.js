// Buffers that follow the connection (v0.33.0).
// On a slow or unsteady link the sound and the picture stopped every few seconds: the players
// started again as soon as they had a sliver of data, and live TV played close to the broadcast
// edge, where no more than a few seconds can ever be buffered. Here every device keeps its own
// picture of the link (bandwidth measured by hls.js, recent stalls; navigator.connection as a
// first guess) and turns it into a level, 0 (fast) … 3 (very slow), that sets:
//  - hls.js: how much to buffer ahead, how far behind the live edge to play (that distance is
//    the most a live stream can buffer), low-latency mode only on good links, a more prudent
//    quality choice and more patient timeouts on slow ones. It is applied at start and changed
//    while playing: after a stall the level goes up at once, after minutes without trouble on a
//    fast link it comes back down;
//  - every player (hls.js, the browser's own HLS, radio streams, files): after a stall on a slow
//    link the playback waits until a few seconds are buffered instead of restarting with almost
//    nothing, which made it stop again a moment later.
// Fast links keep what they had: low latency on live channels and no waiting.

const KEY = 'salotto-netbuf';
const STALL_WINDOW = 10 * 60e3; // stalls older than this no longer count
const CALM = 3 * 60e3;          // this long without stalls and a good measure: one level down
const DAY = 24 * 3600e3;

// level → settings. hold: seconds wanted in the buffer before playing again after a stall
export const PROFILES = [
  { name: 'veloce', maxBufferLength: 30, liveSyncDurationCount: 3, lowLatency: true, abrFactor: 0.95, abrUpFactor: 0.7, hold: 0 },
  { name: 'normale', maxBufferLength: 45, liveSyncDurationCount: 4, lowLatency: true, abrFactor: 0.9, abrUpFactor: 0.6, hold: 3 },
  { name: 'lenta', maxBufferLength: 90, liveSyncDurationCount: 6, lowLatency: false, abrFactor: 0.8, abrUpFactor: 0.5, hold: 8 },
  { name: 'molto lenta', maxBufferLength: 180, liveSyncDurationCount: 8, lowLatency: false, abrFactor: 0.7, abrUpFactor: 0.4, hold: 15 },
];

// ------------------------------------------------------------------ state (per device, not synced)
let st = load();
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    return { bw: +s.bw || 0, at: +s.at || 0, stalls: Array.isArray(s.stalls) ? s.stalls.filter(Number.isFinite) : [], calmSince: 0 };
  } catch { return { bw: 0, at: 0, stalls: [], calmSince: 0 }; }
}
function save() {
  try { localStorage.setItem(KEY, JSON.stringify({ bw: Math.round(st.bw), at: st.at, stalls: st.stalls.slice(-20) })); } catch { /* ignore */ }
}

/** The browser's own guess, when there is no measure yet. */
function connectionGuess() {
  const c = typeof navigator !== 'undefined' ? navigator.connection : null;
  if (!c) return 0;
  if (c.saveData || /(^|-)2g$/.test(c.effectiveType || '')) return 400e3;
  if (c.effectiveType === '3g') return 1.5e6;
  return c.downlink ? c.downlink * 1e6 : 0;
}

/** Pure: the level for a bandwidth (bit/s, 0 = unknown) and the number of recent stalls. */
export function levelFor(bw, stalls) {
  let lv = !bw ? 1 : bw >= 8e6 ? 0 : bw >= 3e6 ? 1 : bw >= 1.2e6 ? 2 : 3;
  lv += Math.min(stalls, 3) >= 3 ? 2 : stalls ? 1 : 0;
  return Math.min(3, lv);
}

function recentStalls(now = Date.now()) {
  st.stalls = st.stalls.filter(t => now - t < STALL_WINDOW);
  return st.stalls.length;
}
function bandwidth(now = Date.now()) { return st.bw && now - st.at < DAY ? st.bw : connectionGuess(); }
export function level() { return levelFor(bandwidth(), recentStalls()); }

export function noteStall() {
  st.stalls.push(Date.now());
  st.calmSince = 0;
  save();
}
export function noteBandwidth(bps) {
  if (!(bps > 0)) return;
  const now = Date.now();
  st.bw = st.bw && now - st.at < DAY ? st.bw * 0.7 + bps * 0.3 : bps;
  st.at = now;
  save();
}

/** For the details panel: «lenta · buffer 90 s · 2 interruzioni negli ultimi 10 min». */
export function describe() {
  const lv = level(), p = PROFILES[lv], n = recentStalls();
  const measured = st.bw && Date.now() - st.at < DAY;
  const mb = (st.bw / 1e6).toFixed(st.bw < 1e7 ? 1 : 0);
  return p.name + (measured ? ' · banda misurata ' + mb + ' Mbit/s' : ' (stima del sistema)') + ' · buffer fino a ' + p.maxBufferLength + ' s' + (p.hold ? ' · riparte con ' + p.hold + ' s' : '') +
    (n ? ' · ' + n + (n === 1 ? ' interruzione' : ' interruzioni') + ' negli ultimi 10 min' : '');
}

// ------------------------------------------------------------------ hls.js
const policy = (ttfb, load, timeouts, errors) => ({ default: {
  maxTimeToFirstByteMs: ttfb, maxLoadTimeMs: load,
  timeoutRetry: { maxNumRetry: timeouts, retryDelayMs: 0, maxRetryDelayMs: 0 },
  errorRetry: { maxNumRetry: errors, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
} });

/** Options for new Hls(): live tells whether low latency is wanted at all. */
export function hlsConfig(live) {
  const lv = level(), p = PROFILES[lv], bw = bandwidth();
  const c = {
    maxBufferLength: p.maxBufferLength,
    backBufferLength: 60,              // hls.js keeps everything played by default: too much for a TV stick
    liveSyncDurationCount: p.liveSyncDurationCount,
    lowLatencyMode: !!live && p.lowLatency,
    abrBandWidthFactor: p.abrFactor,
    abrBandWidthUpFactor: p.abrUpFactor,
  };
  if (bw) c.abrEwmaDefaultEstimate = Math.round(bw * 0.8); // the first quality matches the link we know
  if (lv >= 2) {
    // slow link: wait longer before calling a piece lost, and try again more times
    c.playlistLoadPolicy = policy(20000, 40000, 4, 4);
    c.manifestLoadPolicy = policy(20000, 40000, 3, 3);
    c.fragLoadPolicy = policy(20000, 180000, 6, 8);
  }
  return c;
}

function applyLevel(h) {
  const cfg = h && h.config;
  if (!cfg) return;
  const p = PROFILES[level()];
  // hls.js reads these at every step, so they take effect while playing
  cfg.maxBufferLength = p.maxBufferLength;
  cfg.liveSyncDurationCount = p.liveSyncDurationCount;
  cfg.abrBandWidthFactor = p.abrFactor;
  cfg.abrBandWidthUpFactor = p.abrUpFactor;
  if (!p.lowLatency) cfg.lowLatencyMode = false; // switched off when the link gets worse, never back on mid-stream
}

/** Follows an hls.js instance: measures the link, reacts to stalls. Returns an unhook function. */
export function hookHls(h) {
  const E = (typeof window !== 'undefined' && window.Hls && window.Hls.Events) || {};
  const D = (typeof window !== 'undefined' && window.Hls && window.Hls.ErrorDetails) || {};
  if (!h || typeof h.on !== 'function') return () => {};
  let lastSample = 0;
  const onFrag = () => {
    const now = Date.now();
    if (now - lastSample < 8000) return;
    lastSample = now;
    const before = level();
    noteBandwidth(h.bandwidthEstimate);
    // calm and fast again: give back the low latency, one level at a time
    if (!recentStalls(now)) {
      if (!st.calmSince) st.calmSince = now;
      if (now - st.calmSince > CALM && level() < before) { st.calmSince = now; applyLevel(h); }
    }
    if (level() > before) applyLevel(h);
  };
  const onErr = (_, d) => {
    if (!d || d.fatal) return;
    if (d.details === (D.BUFFER_STALLED_ERROR || 'bufferStalledError')) { noteStall(); applyLevel(h); }
  };
  if (E.FRAG_LOADED) h.on(E.FRAG_LOADED, onFrag);
  if (E.ERROR) h.on(E.ERROR, onErr);
  return () => {
    try { if (E.FRAG_LOADED) h.off(E.FRAG_LOADED, onFrag); if (E.ERROR) h.off(E.ERROR, onErr); } catch { /* ignore */ }
  };
}

// ------------------------------------------------------------------ players that don't choose the quality
// The Fire TV WebView's own HLS player stays on 1080p even when the link can't carry it, and tells
// nothing about bandwidth or buffer. For it the app reads the master playlist and hands the player
// one quality (variant) only: after a stall it gets the next lower one, and after 20 minutes
// without trouble the next channel gets one step back up.
const CAP_KEY = 'salotto-netbuf-cap2'; // v0.33.2: the limits set by 0.33.1 (sound lost, false stalls) are forgotten
const RAISE_AFTER = 20 * 60e3;
let cap = (() => { try { const c = JSON.parse(localStorage.getItem(CAP_KEY) || '{}'); return { bw: +c.bw || 0, at: +c.at || 0 }; } catch { return { bw: 0, at: 0 }; } })();
const saveCap = () => { try { localStorage.setItem(CAP_KEY, JSON.stringify(cap)); } catch { /* ignore */ } };
export const qualityCap = () => cap.bw;

/** Pure: the variants of a master playlist, best first ([] for a media playlist). */
export function parseVariants(text, base) {
  const lines = String(text || '').split(/\r?\n/), out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^#EXT-X-STREAM-INF:(.*)$/.exec(lines[i].trim());
    if (!m) continue;
    const bw = +(/(?:^|,)BANDWIDTH=(\d+)/.exec(m[1])?.[1] || 0);
    const res = /RESOLUTION=(\d+)x(\d+)/.exec(m[1]);
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
    if (j >= lines.length || !bw) continue;
    let url;
    try { url = new URL(lines[j].trim(), base).href; } catch { continue; }
    out.push({ url, bw, width: res ? +res[1] : 0, height: res ? +res[2] : 0 });
  }
  // same bandwidth twice (backup servers): keep the first
  const seen = new Set();
  return out.filter(v => !seen.has(v.bw) && seen.add(v.bw)).sort((a, b) => b.bw - a.bw);
}

/** Pure: the best variant not above maxBw (the lowest when none fits; the best when maxBw is 0). */
export function chooseVariant(variants, maxBw) {
  if (!variants.length) return null;
  if (!maxBw) return variants[0];
  return variants.find(v => v.bw <= maxBw) || variants[variants.length - 1];
}

/** At a channel's start: one step back up after a calm spell. */
export function startCap(variants) {
  if (!cap.bw || !variants.length || Date.now() - cap.at < RAISE_AFTER || recentStalls()) return;
  const up = [...variants].reverse().find(v => v.bw > cap.bw);
  cap = up && up !== variants[0] ? { bw: up.bw, at: Date.now() } : { bw: 0, at: 0 };
  saveCap();
}

/** After a stall on the variant playing: the next lower one, or null when it is already the lowest. */
export function lowerCap(variants, current) {
  const lower = variants.find(v => v.bw < (current?.bw || Infinity));
  if (!lower) return null;
  cap = { bw: lower.bw, at: Date.now() };
  saveCap();
  return lower;
}

/** The quality limit off again (the link proved fast enough for the best one). */
export function clearCap() { cap = { bw: 0, at: 0 }; saveCap(); }
/** Bandwidth measured in the last 10 minutes (0 = none). */
export const measuredBandwidth = () => (st.bw && Date.now() - st.at < 10 * 60e3 ? st.bw : 0);

export const variantLabel = (v) => v ? (v.height ? v.width + '×' + v.height : Math.round(v.bw / 1e3) + ' kbit/s') : '';

// ------------------------------------------------------------------ every player: refill after a stall
const holds = new WeakMap();
const START_GRACE = 8000, FREEZE_MS = 3000;
/** True while the playback is paused by us to refill the buffer (not by the viewer). */
export const isHolding = (v) => !!holds.get(v)?.active;
/** The viewer asked for pause while we were waiting: stop waiting and stay paused. True if it was. */
export function cancel(v) {
  const g = holds.get(v);
  if (!g?.active) return false;
  g.stop(false);
  return true;
}

function ahead(v) {
  const b = v.buffered;
  for (let i = 0; i < (b?.length || 0); i++) if (b.start(i) <= v.currentTime + 0.5 && b.end(i) > v.currentTime) return b.end(i) - v.currentTime;
  return 0;
}

/**
 * Watches a <video>/<audio>: counts its stalls (for the players hls.js doesn't follow) and, on a
 * slow link, lets the buffer fill before playing again. onMsg(text) shows a message ('' clears).
 * hlsActive() tells whether hls.js is playing it (then hls.js counts the stalls itself).
 */
export function guard(v, { onMsg = () => {}, hlsActive = () => false, onStall = () => {} } = {}) {
  if (holds.has(v)) return holds.get(v);
  const g = { active: false, started: false, timer: 0, waitTimer: 0 };
  holds.set(v, g);
  const stop = (play, quiet = false) => {
    if (!g.active) return;
    g.active = false;
    clearInterval(g.timer);
    onMsg('');
    if (play) v.play().catch(() => {});
    // the viewer (or the app) wanted it paused: the listeners hear the pause they missed
    else if (!quiet && v.paused) v.dispatchEvent(new Event('pause'));
  };
  g.stop = stop;
  // any pause asked while waiting (⏸, the remote, the system controls, closing) ends the wait,
  // otherwise the video would start again by itself once the buffer is full
  const nativePause = v.pause.bind(v);
  v.pause = () => { if (g.active) stop(false); nativePause(); };
  const begin = () => {
    const p = PROFILES[level()];
    if (!p.hold || g.active || v.paused || v.seeking || !g.started) return;
    // a player that never says what it has buffered (Fire TV WebView): pausing it doesn't fill
    // anything we can see, and on the Stick a pause/play of a live channel lost the sound
    if (!(v.buffered?.length > 0)) return;
    const target = p.hold, t0 = Date.now(), limit = Math.max(8000, target * 2500);
    g.active = true;
    nativePause();
    const tick = () => {
      // some players (Fire TV) never say what they have buffered: then just wait the seconds
      const known = (v.buffered?.length || 0) > 0;
      const a = known ? ahead(v) : (Date.now() - t0) / 1000;
      // live streams can't buffer past the broadcast edge: give up waiting when nothing comes in
      if (a >= target || Date.now() - t0 > limit) { stop(true); return; }
      onMsg('Connessione lenta: riempio il buffer… ' + Math.floor(a) + ' / ' + target + ' s');
    };
    g.timer = setInterval(tick, 400);
    tick();
  };
  v.addEventListener('playing', () => { if (!g.started) g.startedAt = Date.now(); g.started = true; clearTimeout(g.waitTimer); });
  for (const ev of ['emptied', 'loadstart']) v.addEventListener(ev, () => { g.started = false; clearTimeout(g.waitTimer); stop(false, true); });
  // the viewer pressed play (or pause) while we were waiting: they decide
  v.addEventListener('play', () => { if (g.active) { g.active = false; clearInterval(g.timer); onMsg(''); } });
  const stalled = () => {
    if (g.active || v.paused || v.seeking || !g.started) return;
    // the first seconds after a start or a change of quality are the player settling, not a stall
    if (Date.now() - (g.startedAt || 0) < START_GRACE) return;
    g.frozenSeen = true;
    if (!hlsActive()) noteStall();
    if (onStall() === true) return; // the player handles it (e.g. a lower quality)
    begin();
  };
  v.addEventListener('waiting', () => {
    if (!g.started || v.seeking || g.active) return;
    clearTimeout(g.waitTimer);
    // a real stall, not a blink: still waiting after a moment
    g.waitTimer = setTimeout(() => { if (v.readyState < 3) stalled(); }, 700);
  });
  // some players (the Fire TV WebView) freeze without a 'waiting' or with readyState unchanged:
  // the picture not moving for 3 s while playing is a stall too (once per freeze)
  let lastT = -1, sameFor = 0;
  g.frozenSeen = false;
  setInterval(() => {
    if (v.paused || v.seeking || g.active || !g.started || v.ended) { lastT = -1; sameFor = 0; return; }
    if (v.currentTime !== lastT) { lastT = v.currentTime; sameFor = 0; g.frozenSeen = false; return; }
    sameFor += 500;
    if (sameFor >= FREEZE_MS && !g.frozenSeen) { clearTimeout(g.waitTimer); stalled(); }
  }, 500);
  return g;
}
