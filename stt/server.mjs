// Two-pass realtime speech-to-text proxy.
//
// Live partials stream from Nemotron (OpenAI-realtime-style WebSocket, unchanged).
// When a turn ends (client commit, or an unsolicited Nemotron final), the proxy
// re-decodes that turn's audio with Parakeet TDT v3 and swaps the transcript in the
// `...transcription.completed` event. Rule #0: the Parakeet text replaces the final
// only if it is non-empty and arrives before a strict deadline. Otherwise the
// Nemotron text passes through untouched. Every final then goes through the name fixer.
//
// The same process also proxies non-streaming `POST /v1/audio/transcriptions` to a
// Parakeet node and fixes names in the JSON reply.
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createVocab, createLearner } from './vocab.mjs';
import { fixAskOpening } from './ask.mjs';
import { extractSpellings, restoreSpellings, createSpellLearner } from './spell.mjs';

export const STREAM = '/v1/audio/transcriptions/realtime';
const BPS = 32000; // 16 kHz mono s16le
const FRAME = 640; // 20 ms
const MAX_TURN_BYTES = 300 * BPS;

export function wavFromPcm(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(BPS, 28); h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function rms(pcm, at) {
  let s = 0;
  for (let i = at; i < at + FRAME; i += 2) { const v = pcm.readInt16LE(i); s += v * v; }
  return Math.sqrt(s / (FRAME / 2));
}

/** Lowest-energy 20 ms frame in [from, to) (byte offsets); returns {at, level}. */
export function quietest(pcm, from, to) {
  from = Math.max(0, from - (from % FRAME)); let best = { at: to, level: Infinity };
  for (let at = from; at + FRAME <= to; at += FRAME) {
    const level = rms(pcm, at);
    if (level < best.level) best = { at: at + FRAME / 2 - ((FRAME / 2) % 2), level };
  }
  return best;
}

function meanLevel(pcm, from, to) {
  from = Math.max(0, from - (from % FRAME)); let s = 0, n = 0;
  for (let at = from; at + FRAME <= to; at += FRAME) { s += rms(pcm, at); n++; }
  return n ? s / n : 0;
}

/** Growable PCM buffer for one turn. */
class Pcm {
  constructor() { this.buf = Buffer.alloc(BPS * 8); this.length = 0; this.overflow = false; }
  push(chunk) {
    if (this.length + chunk.length > MAX_TURN_BYTES) { this.overflow = true; return; }
    if (this.length + chunk.length > this.buf.length) {
      const next = Buffer.alloc(Math.max(this.buf.length * 2, this.length + chunk.length));
      this.buf.copy(next, 0, 0, this.length); this.buf = next;
    }
    chunk.copy(this.buf, this.length); this.length += chunk.length;
  }
  view() { return this.buf.subarray(0, this.length); }
}

/** Single-word names for the vote: base list (terms.txt) + client speech_contexts + auto dictionary. */
export function vocabFrom(contexts, base = [], auto = autoDictionary()) {
  const words = new Map(base.map(w => [w.toLowerCase(), w]));
  for (const c of contexts || []) for (const phrase of c?.phrases || []) {
    for (const w of String(phrase).split(/\s+/)) {
      const clean = w.replace(/[^A-Za-z0-9'-]/g, '');
      if (clean.length >= 4 && /[A-Z0-9]/.test(clean) && clean.toLowerCase() !== 'ask' && !words.has(clean.toLowerCase()))
        words.set(clean.toLowerCase(), clean);
    }
  }
  for (const v of auto.vocab) if (!words.has(v.toLowerCase())) words.set(v.toLowerCase(), v);
  return [...words.values()].slice(0, 400);
}

// Optional AI-reviewed dictionary (see dictionary/review.py). Re-read only when the file
// changes; a missing file means "no corrections".
const AUTO_DICT = process.env.AUTO_DICT_FILE || '';
let autoCache = { path: null, mtime: -1, vocab: [], fixes: [] };
export function autoDictionary(path = AUTO_DICT) {
  if (!path) return { vocab: [], fixes: [] };
  try {
    const m = statSync(path).mtimeMs;
    if (m !== autoCache.mtime || path !== autoCache.path) {
      const d = JSON.parse(readFileSync(path, 'utf8'));
      const fixes = (d.corrections || []).filter(c => c?.from && c?.to).map(c => {
        const from = String(c.from), w = /^[A-Za-z0-9' ]+$/.test(from);
        return { re: new RegExp(w ? `(?<![A-Za-z0-9])${escapeRe(from)}(?![A-Za-z0-9])` : escapeRe(from), 'gi'), to: String(c.to) };
      });
      autoCache = { path, mtime: m, vocab: (d.vocab || []).map(String).filter(Boolean), fixes };
    }
  } catch { autoCache = { path, mtime: -1, vocab: [], fixes: [] }; }
  return autoCache;
}
export function applyAutoCorrections(text, dict = autoDictionary()) {
  if (!text || !dict.fixes.length) return text;
  let out = text;
  for (const f of dict.fixes) out = out.replace(f.re, f.to);
  return out;
}

function lev(a, b) {
  let p = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const c = [i];
    for (let j = 1; j <= b.length; j++) c.push(Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1])));
    p = c;
  }
  return p[b.length];
}

const coreWord = t => t.toLowerCase().replace(/'s$/, '').replace(/[^a-z0-9]/g, '');
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Name vote: when the Nemotron pass heard one of your names more often than the
 * Parakeet pass, the closest-spelled non-vocabulary Parakeet word (edit distance <= 40 %)
 * becomes that name. Parakeet cannot be hotword-biased; Nemotron often hears names anyway.
 */
export function vocabMerge(nemotron, parakeet, vocab = [], maxRatio = 0.4) {
  if (!nemotron || !parakeet || !vocab.length) return parakeet;
  const toks = parakeet.split(' ');
  const known = new Set(vocab.map(v => v.toLowerCase()));
  const nemo = nemotron.toLowerCase();
  for (const v of vocab) {
    const lv = v.toLowerCase();
    let need = (nemo.match(new RegExp(`(^|[^a-z0-9])${escapeRe(lv)}(?![a-z0-9])`, 'g')) || []).length
      - toks.filter(t => coreWord(t) === lv).length;
    while (need-- > 0) {
      let best = null;
      toks.forEach((t, i) => {
        const c = coreWord(t);
        if (!c || known.has(c)) return;
        const d = lev(c, lv) / lv.length;
        if (d <= maxRatio && (!best || d < best.d)) best = { d, i };
      });
      if (!best) break;
      const m = /^([^A-Za-z0-9]*)([A-Za-z0-9'-]+?)('s)?([^A-Za-z0-9]*)$/.exec(toks[best.i]);
      toks[best.i] = m ? `${m[1]}${v}${m[3] || ''}${m[4]}` : v;
    }
  }
  return toks.join(' ');
}

export function chooseFinal(nemotron, parakeet) {
  const p = (parakeet || '').trim();
  if (p) return { text: p, source: 'parakeet' };
  return { text: (nemotron || '').trim(), source: 'nemotron' };
}

/**
 * Parakeet client. Nodes are tried in priority order; a slow primary is hedged by the
 * next node; a failing node is demoted (not skipped) for `downMs`. With one node this is
 * a plain HTTP call with a timeout.
 */
export function createRefiner({ nodes, key = '', hedgeMs = 250, hedgePerSecondMs = 15, downMs = 10000,
  fetchImpl = fetch, now = Date.now }) {
  const downUntil = new Map();
  const call = async (node, wav, signal) => {
    const form = new FormData();
    form.set('file', new Blob([wav], { type: 'audio/wav' }), 'turn.wav');
    form.set('response_format', 'json');
    const started = now();
    const r = await fetchImpl(`${node.url}/v1/audio/transcriptions`, {
      method: 'POST', headers: key ? { Authorization: `Bearer ${key}` } : {}, body: form, signal });
    if (!r.ok) throw new Error(`http_${r.status}`);
    const j = await r.json();
    if (typeof j.text !== 'string') throw new Error('bad_response');
    return { text: j.text.trim(), node: node.name, ms: now() - started };
  };
  const refine = (pcm, { timeoutMs }) => new Promise((resolve, reject) => {
    const wav = wavFromPcm(pcm);
    const ac = new AbortController();
    const t = now();
    const order = [...nodes].sort((a, b) => ((downUntil.get(a.name) || 0) > t) - ((downUntil.get(b.name) || 0) > t));
    const errors = [];
    let settled = false, deadlineHit = false, launched = 0, inflight = 0, hedge;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(hedge); fn(v); };
    const timer = setTimeout(() => { deadlineHit = true; finish(reject, new Error(`timeout(${errors.join(',') || order.slice(0, launched).map(n => n.name).join('+')})`)); ac.abort(); }, timeoutMs);
    const launch = () => {
      if (settled || launched >= order.length) return;
      const node = order[launched++]; inflight++;
      clearTimeout(hedge);
      if (launched < order.length) hedge = setTimeout(launch, hedgeMs + hedgePerSecondMs * pcm.length / BPS);
      call(node, wav, ac.signal).then(res => {
        inflight--;
        downUntil.delete(node.name);
        // A higher-priority node still running lost a hedge race: demote it briefly.
        for (const n of order.slice(0, order.indexOf(node))) if (!settled) downUntil.set(n.name, now() + downMs);
        finish(resolve, res); ac.abort();
      }, err => {
        inflight--;
        if (settled && !deadlineHit) return; // lost the race to a faster node
        downUntil.set(node.name, now() + downMs);
        errors.push(`${node.name}:${deadlineHit ? 'timeout' : (err?.message || 'error')}`);
        if (settled) return;
        if (launched < order.length) launch();
        else if (!inflight) finish(reject, new Error(errors.join(',')));
      });
    };
    launch();
  });
  refine.status = () => Object.fromEntries(nodes.map(n => [n.name, (downUntil.get(n.name) || 0) > now() ? 'demoted' : 'ok']));
  return refine;
}

export function createShim({ key = '', upstream = 'ws://127.0.0.1:18766' + STREAM, upstreamHttp, refine,
  finalTimeoutMs = 1500, chunkMinS = 15, chunkMaxS = 28, chunkTimeoutMs = 30000,
  saveDir = null, log = console.log, now = Date.now, vocabVote = true, vocab = null, learn = null, batchUpstream = null, spell = true, learnSpelled = null, transcriptsFile = null }) {
  const expected = Buffer.from(`Bearer ${key}`);
  const authenticated = req => {
    if (!key) return true; // no key configured: rely on the 127.0.0.1 bind
    const s = Buffer.from(req.headers.authorization || '');
    return s.length === expected.length && timingSafeEqual(s, expected);
  };
  upstreamHttp ||= upstream.replace(/^ws/, 'http').replace(/\/v1\/.*$/, '');
  const stats = { sessions: 0, active: 0, turns: 0, parakeet: 0, nemotron: 0, rescued: 0, lastFallback: null, vocabFixedTurns: 0, batch: 0, batchFixed: 0, batchErrors: 0 };
  const baseVocab = () => (vocab?.get?.()?.list || []).filter(t => t.words === 1).map(t => t.canonical);

  // Name fixing. Rule #0: a failure or an empty result keeps the original text.
  // Order: AI-reviewed dictionary -> "Ask <target>" opening -> terms.txt fixer -> opening again.
  const targets = () => (vocab?.get?.()?.list || []).filter(t => t.ask).map(t => t.canonical);
  // Say-then-spell runs first: the spelled word replaces word + letters and is shielded from the passes below.
  const fixText = (text, { opening = true } = {}) => {
    if (!text || !text.trim()) return { text, n: 0 };
    let sp = null;
    if (spell) try { const x = extractSpellings(text); if (x.items.length) sp = x; } catch {}
    if (!sp) return fixTextInner(text, { opening });
    const r = fixTextInner(sp.text, { opening });
    const back = restoreSpellings(r.text, sp.slots);
    const out = back && back.trim() ? { text: back, n: r.n + sp.items.length }
      : (() => { const p = fixTextInner(sp.plain, { opening }); return { text: p.text, n: p.n + sp.items.length }; })();
    return { ...out, spelled: sp.items };
  };
  const fixTextInner = (text, { opening = true } = {}) => {
    if (!text || !text.trim()) return { text, n: 0 };
    let cur = text, n = 0;
    const open = () => { if (opening) try { const o = fixAskOpening(cur, targets()); if (o.fixed && o.text.trim()) { cur = o.text; n++; } } catch {} };
    try { const a = applyAutoCorrections(cur); if (a && a.trim() && a !== cur) { cur = a; n++; } } catch {}
    open();
    if (vocab) try {
      const c = vocab.correct(cur, cur.length > 200000 ? { fuzzy: false } : undefined);
      if (c?.text?.trim()) { cur = c.text; n += c.changes.length; }
    } catch (e) { log(JSON.stringify({ t: 'vocab_error', error: String(e?.message || e) })); }
    open();
    return cur.trim() ? { text: cur, n } : { text, n: 0 };
  };

  let readiness;
  const ready = () => {
    if (!readiness) {
      readiness = fetch(new URL('/ready', upstreamHttp), { signal: AbortSignal.timeout(750) })
        .then(async r => r.ok && (await r.json()).ready === true).catch(() => false);
      const t = setTimeout(() => { readiness = null; }, 2000); t.unref();
    }
    return readiness;
  };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/ready') {
      const ok = await ready();
      res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ready: ok, twopass: true, stats, parakeet: refine.status?.(), vocab: !!vocab?.get?.() }));
    }
    if (req.method === 'POST' && (req.url || '').split('?')[0] === '/v1/audio/transcriptions' && batchUpstream) return batch(req, res);
    res.writeHead(404).end();
  });

  // Non-streaming path: forward unchanged to a Parakeet node, fix names in the JSON (or text) reply.
  function batch(req, res) {
    if (!authenticated(req)) { res.writeHead(401).end(); return; }
    stats.batch++;
    const started = now();
    const target = new URL(req.url, batchUpstream);
    const headers = { ...req.headers, host: target.host }; delete headers['accept-encoding'];
    if (key) headers.authorization = `Bearer ${key}`;
    const up = http.request(target, { method: 'POST', headers, timeout: 15 * 60 * 1000 }, ur => {
      const chunks = []; let size = 0, tooBig = false;
      ur.on('data', c => { size += c.length; if (size > 64 * 1024 * 1024) tooBig = true; else chunks.push(c); });
      ur.on('end', () => {
        const pass = { ...ur.headers }; delete pass['content-length']; delete pass['transfer-encoding']; delete pass['connection'];
        let body = Buffer.concat(chunks), fixed = 0;
        const ct = String(ur.headers['content-type'] || '');
        if (ur.statusCode === 200 && !tooBig) {
          try {
            if (ct.includes('json')) {
              const j = JSON.parse(body.toString('utf8'));
              if (typeof j.text === 'string') { const f = fixText(j.text); j.text = f.text; fixed += f.n; }
              if (Array.isArray(j.segments)) for (const sg of j.segments) if (sg && typeof sg.text === 'string') { const f = fixText(sg.text, { opening: false }); sg.text = f.text; fixed += f.n; }
              if (fixed) body = Buffer.from(JSON.stringify(j));
            } else if (ct.startsWith('text/plain')) {
              const f = fixText(body.toString('utf8')); if (f.n) { body = Buffer.from(f.text); fixed = f.n; }
            }
          } catch (e) { log(JSON.stringify({ t: 'batch_vocab_skip', error: String(e?.message || e) })); }
        }
        if (fixed) stats.batchFixed++;
        if (ur.statusCode >= 500) stats.batchErrors++;
        pass['x-vocab-fixes'] = String(fixed);
        res.writeHead(ur.statusCode, pass); res.end(body);
        log(JSON.stringify({ t: 'batch', status: ur.statusCode, ms: now() - started, vocab_fixes: fixed }));
      });
      ur.on('error', e => { stats.batchErrors++; if (!res.headersSent) res.writeHead(502); res.end(); log(JSON.stringify({ t: 'batch_upstream_error', error: String(e?.message || e) })); });
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', e => { stats.batchErrors++; if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'speech upstream unavailable' } })); } log(JSON.stringify({ t: 'batch_upstream_error', error: String(e?.message || e) })); });
    req.pipe(up);
  }

  const saveAudio = (pcm, record) => {
    if (!saveDir || !pcm.length) return;
    try {
      mkdirSync(saveDir, { recursive: true, mode: 0o700 });
      const base = join(saveDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`);
      writeFileSync(`${base}.wav`, wavFromPcm(pcm), { mode: 0o600 });
      writeFileSync(`${base}.json`, JSON.stringify(record, null, 1), { mode: 0o600 });
    } catch (e) { log(JSON.stringify({ t: 'save_failed', error: String(e?.message || e) })); }
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const path = (req.url || '').split('?')[0];
    if (path !== STREAM || !authenticated(req) || stats.active >= 16) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return;
    }
    wss.handleUpgrade(req, socket, head, client => session(client));
  });

  function session(client) {
    stats.sessions++; stats.active++;
    const sid = randomBytes(4).toString('hex');
    let contexts = null, closed = false, upstreamFailed = false, upOpen = false;
    let preopen = [];
    const pendingTurns = [];
    let out = Promise.resolve();
    const sendRaw = data => { if (client.readyState === WebSocket.OPEN) client.send(data); };
    const queue = fn => { out = out.then(fn).catch(e => log(JSON.stringify({ t: 'emit_error', sid, error: String(e?.message || e) }))); return out; };

    const newTurn = () => ({ pcm: new Pcm(), cut: 0, segments: [], sawCompleted: false, result: null, commitAt: 0 });
    let turn = newTurn();

    // Long turns: pre-decode finished stretches at quiet points so the end-of-speech
    // decode only covers the tail.
    const maybeCut = t => {
      const len = t.pcm.length, since = len - t.cut;
      if (t.pcm.overflow || since < chunkMinS * BPS) return;
      const v = t.pcm.view();
      const q = quietest(v, Math.max(t.cut + chunkMinS * BPS - BPS, len - BPS), len - 6 * FRAME);
      const background = meanLevel(v, len - 10 * BPS, len);
      const forced = since >= chunkMaxS * BPS;
      if (!(q.level < 0.12 * background || q.level < 120) && !forced) return;
      const at = forced ? quietest(v, len - 3 * BPS, len - 6 * FRAME).at : q.at;
      if (at <= t.cut) return;
      const seg = { from: t.cut, to: at };
      seg.promise = refine(Buffer.from(v.subarray(seg.from, seg.to)), { timeoutMs: chunkTimeoutMs })
        .then(r => (seg.res = r), e => (seg.err = String(e?.message || e)));
      t.segments.push(seg); t.cut = at;
    };

    const startRefine = t => {
      t.commitAt = now();
      const v = t.pcm.view();
      if (t.pcm.overflow) { t.result = Promise.resolve({ text: '', reason: 'turn_over_300s' }); return; }
      const segs = [...t.segments];
      if (t.pcm.length - t.cut >= 0.12 * BPS) {
        const tail = { from: t.cut, to: t.pcm.length };
        tail.promise = refine(Buffer.from(v.subarray(tail.from, tail.to)), { timeoutMs: finalTimeoutMs })
          .then(r => (tail.res = r), e => (tail.err = String(e?.message || e)));
        segs.push(tail);
      }
      if (!segs.length) { t.result = Promise.resolve({ text: '', reason: 'short_audio' }); return; }
      let timer;
      const deadline = new Promise(r => { timer = setTimeout(r, finalTimeoutMs); });
      t.result = Promise.race([Promise.all(segs.map(s => s.promise)), deadline]).then(() => {
        clearTimeout(timer);
        const bad = segs.find(s => !s.res);
        if (bad) return { text: '', reason: bad.err || 'deadline' };
        return { text: segs.map(s => s.res.text).filter(Boolean).join(' ').trim(),
          nodes: [...new Set(segs.map(s => s.res.node))], parakeetMs: Math.max(...segs.map(s => s.res.ms)), segments: segs.length };
      });
    };

    const finalize = (t, nemotronText) => t.result.then(r => {
      const merged = vocabVote && r.text ? vocabMerge(nemotronText, r.text, vocabFrom(contexts, baseVocab())) : r.text;
      const pick = chooseFinal(nemotronText, merged);
      const fx = fixText(pick.text);
      if (fx.n) { pick.text = fx.text; stats.vocabFixedTurns++; }
      if (learn && pick.source === 'parakeet') learn(nemotronText, pick.text);
      if (learnSpelled && fx.spelled?.length && pick.source === 'parakeet') learnSpelled(fx.spelled);
      // Opt-in (TRANSCRIPTS_FILE): keep finals so dictionary/review.py has something to learn from.
      if (transcriptsFile && pick.text?.trim()) try { appendFileSync(transcriptsFile, JSON.stringify({ ts: Date.now() / 1000, text: pick.text }) + '\n', { mode: 0o600 }); } catch {}
      const node = pick.source === 'parakeet' ? (r.nodes || []).join('+') : null;
      const afterCommit = now() - t.commitAt;
      stats.turns++; stats[pick.source]++;
      const reason = pick.source === 'nemotron' ? (r.reason || 'parakeet_empty') : null;
      if (reason) stats.lastFallback = { at: new Date().toISOString(), reason };
      // Log timings and counts only, never transcript text.
      log(JSON.stringify({ t: 'turn', sid, audio_s: +(t.pcm.length / BPS).toFixed(2), source: pick.source, node,
        after_commit_ms: afterCommit, nemotron_ms: t.nemoAt ? t.nemoAt - t.commitAt : null, parakeet_ms: r.parakeetMs ?? null,
        segments: r.segments ?? 0, reason, vocab_fixes: fx.n }));
      if (pick.source === 'nemotron' && reason !== 'short_audio')
        saveAudio(t.pcm.view(), { sid, reason, nemotron: nemotronText, at: new Date().toISOString() });
      return { ...pick, node, reason, afterCommit, parakeetMs: r.parakeetMs ?? null, secondPass: r.text ?? '' };
    });
    const annotate = (event, nemotronText, f, t) => ({ ...event, transcript: f.text,
      two_pass: { source: f.source, node: f.node, first_pass: nemotronText, second_pass: f.secondPass, wait_ms: f.afterCommit,
        nemotron_ms: t?.nemoAt ? t.nemoAt - t.commitAt : null, reason: f.reason } });

    const up = new WebSocket(upstream, { headers: key ? { Authorization: `Bearer ${key}` } : {},
      handshakeTimeout: 5000, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
    const toUp = (data, binary) => {
      if (!upOpen) { preopen.push([data, binary]); return; }
      if (up.bufferedAmount > 2 * 1024 * 1024) return failSession('upstream_backpressure');
      up.send(data, { binary });
    };
    const failSession = reason => {
      if (closed || upstreamFailed) return;
      upstreamFailed = true;
      log(JSON.stringify({ t: 'upstream_failed', sid, reason, pending: pendingTurns.length }));
      // Rescue any turn the client already committed: deliver Parakeet text if it has one.
      const turns = pendingTurns.splice(0).filter(t => !t.sawCompleted);
      const unavailable = JSON.stringify({ type: 'error', error: { message: 'Transcription unavailable; the original audio is still on the client.' } });
      for (const t of turns) queue(async () => {
        const f = await finalize(t, '');
        if (f.text) {
          stats.rescued++;
          sendRaw(JSON.stringify(annotate({ type: 'conversation.item.input_audio_transcription.completed' }, '', f)));
          sendRaw(JSON.stringify({ type: 'input_audio_buffer.committed' }));
        } else sendRaw(unavailable);
      });
      if (!turns.length) queue(() => sendRaw(unavailable));
      queue(() => { if (client.readyState === WebSocket.OPEN) client.close(1011); });
      try { up.terminate(); } catch {}
    };

    up.on('open', () => { upOpen = true; for (const [d, b] of preopen) up.send(d, { binary: b }); preopen = []; });
    up.on('message', (raw, binary) => {
      if (closed) return;
      if (binary) { queue(() => sendRaw(raw)); return; }
      const text = raw.toString();
      let ev; try { ev = JSON.parse(text); } catch { queue(() => sendRaw(text)); return; }
      const type = ev.type || '';
      if (type.endsWith('transcription.completed')) {
        let t = pendingTurns.find(x => !x.sawCompleted);
        if (!t) { // unsolicited endpoint final: this turn ends here
          t = turn; turn = newTurn(); startRefine(t); t.unsolicited = true;
        }
        t.sawCompleted = true; t.nemoAt = now();
        queue(async () => {
          const f = await finalize(t, ev.transcript || '');
          sendRaw(JSON.stringify(annotate(ev, ev.transcript || '', f, t)));
        });
      } else if (type === 'input_audio_buffer.committed') {
        const t = pendingTurns.shift();
        if (t && !t.sawCompleted) queue(async () => {
          const f = await finalize(t, '');
          if (f.text) sendRaw(JSON.stringify(annotate({ type: 'conversation.item.input_audio_transcription.completed' }, '', f)));
        });
        queue(() => sendRaw(text));
      } else queue(() => sendRaw(text));
    });
    up.on('error', e => failSession(`upstream_${e.code || /\d{3}/.exec(e.message)?.[0] || 'error'}`));
    up.on('close', () => { if (!closed) { if (pendingTurns.length || !upOpen) failSession('upstream_closed'); else queue(() => client.close(1000)); } });

    client.on('message', (raw, binary) => {
      if (closed || upstreamFailed) return;
      if (binary) {
        const chunk = Buffer.from(raw);
        turn.pcm.push(chunk); maybeCut(turn);
        return toUp(chunk, true);
      }
      const text = raw.toString();
      try {
        const ev = JSON.parse(text);
        if (ev.type === 'session.update' && Array.isArray(ev.session?.speech_contexts)) contexts = ev.session.speech_contexts;
        else if (ev.type === 'input_audio_buffer.commit') { const t = turn; turn = newTurn(); startRefine(t); pendingTurns.push(t); }
        else if (ev.type === 'input_audio_buffer.clear') turn = newTurn();
      } catch {}
      toUp(text, false);
    });
    client.on('close', () => {
      closed = true; stats.active--;
      try { up.readyState === WebSocket.OPEN ? up.close(1000) : up.terminate(); } catch {}
    });
    client.on('error', () => client.terminate());
  }
  return { server, stats, close() { wss.close(); server.close(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const key = env.VOICE_STACK_KEY_FILE ? readFileSync(env.VOICE_STACK_KEY_FILE, 'utf8').trim() : (env.VOICE_STACK_KEY || '');
  // One node is the default. Add a second Mac as "name=url" for hedged failover.
  const nodes = (env.PARAKEET_NODES || 'local=http://127.0.0.1:18768')
    .split(',').map(s => { const [name, url] = s.split('='); return { name, url }; });
  const refine = createRefiner({ nodes, key });
  const here = fileURLToPath(new URL('.', import.meta.url));
  const termsPath = env.TERMS_FILE || join(here, 'terms.txt');
  let vocab = null, learn = null, learnSpelled = null;
  if (env.VOCAB !== '0') {
    vocab = createVocab({ termsPath, commonPath: env.COMMON_WORDS_FILE || join(here, 'common_en.txt'), log: console.log });
    if (!vocab.get()) console.log(JSON.stringify({ t: 'vocab_unavailable', termsPath }));
    if (env.VOCAB_LEARN !== '0') learn = createLearner({ termsPath, statePath: env.VOCAB_LEARN_STATE || join(here, 'vocab-learn.json'), getVocab: vocab.get, log: console.log });
    if (env.VOCAB_LEARN !== '0' && env.SPELL !== '0') learnSpelled = createSpellLearner({ termsPath, getVocab: vocab.get, log: console.log,
      changesPath: env.SPELL_CHANGES_FILE || null });
  }
  const { server } = createShim({ key, refine, vocab, learn, learnSpelled, spell: env.SPELL !== '0', transcriptsFile: env.TRANSCRIPTS_FILE || null,
    batchUpstream: env.BATCH_UPSTREAM ?? nodes[0].url,
    upstream: env.NEMOTRON_URL || 'ws://127.0.0.1:18766' + STREAM,
    finalTimeoutMs: Number(env.FINAL_TIMEOUT_MS || 1500), vocabVote: env.VOCAB_VOTE !== '0', saveDir: env.FALLBACK_AUDIO_DIR || null });
  const port = Number(env.PORT || 18770);
  server.listen(port, env.HOST || '127.0.0.1', () => console.log(JSON.stringify({ t: 'listening', port, nodes: nodes.map(n => n.name), auth: !!key, at: new Date().toISOString() })));
  const stop = () => { server.close(); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
