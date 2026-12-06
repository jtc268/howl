// Name and vocabulary fixer for local ASR finals (two-pass live + batch).
//
// Parakeet TDT in NeMo-Speech.cpp cannot be word-boosted, so names are fixed after
// decoding, in three layers, cheapest and safest first:
//   1. variants: spacing, hyphen, case and spelled digits ("open claw", "Chat GPT",
//      "pixel nine pro" -> OpenClaw, ChatGPT, Pixel 9 Pro)
//   2. aliases: known mishearings listed in terms.txt ("codecs" -> Codex); learned
//      automatically by the live learner below, editable by hand
//   3. fuzzy: phonetic + spelling similarity to a term, with guards: never rewrites a
//      span made only of common English words (unless it is a listed alias), never
//      touches another term, only similar-length spans, 1-3 words.
// Pure string work: about 0.1-1 ms per turn. Never returns empty for non-empty input.
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';

const DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const keyOf = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

export function lev(a, b) {
  if (a === b) return 0;
  let p = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const c = [i];
    for (let j = 1; j <= b.length; j++) c.push(Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1])));
    p = c;
  }
  return p[b.length];
}

/** Compact English phonetic skeleton (metaphone-like): consonant classes, first vowel kept. */
export function phon(s) {
  let w = String(s).toLowerCase().replace(/[0-9]/g, d => DIGITS[d]).replace(/[^a-z]/g, '');
  if (!w) return '';
  // Internal codes are uppercase so later rules cannot rewrite them: X = sh/ch, J = j/soft g, 0 = th.
  w = w.replace(/^kn|^gn|^pn|^wr/, m => m[1]).replace(/^x/, 's').replace(/^wh/, 'w').replace(/x/g, 'ks')
    .replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/sch/g, 'sk').replace(/t?ch/g, 'X').replace(/sh/g, 'X')
    .replace(/th/g, '0').replace(/dg(?=[eiy])/g, 'J').replace(/g(?=[eiy])/g, 'J').replace(/j/g, 'J').replace(/gh(?![aeiou])/g, '')
    .replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k').replace(/q/g, 'k').replace(/z/g, 's').replace(/v/g, 'f').replace(/d/g, 't')
    .replace(/b/g, 'p').replace(/g/g, 'k').replace(/([^aeiou])h/g, '$1').replace(/y(?![aeiou])/g, 'i').replace(/w(?![aeiou])/g, '');
  const first = /^[aeiou]/.test(w) ? 'a' : '';
  w = w.replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
  return first + w;
}

const sim = (a, b) => (a.length || b.length) ? 1 - lev(a, b) / Math.max(a.length, b.length) : 0;

export function parseTerms(text) {
  const out = new Map();
  for (const raw of String(text).split('\n')) {
    if (/^\s*#/.test(raw)) continue;
    const line = raw.trim(); if (!line) continue;
    let [head, al = ''] = line.split('<-');
    head = head.trim();
    let fuzzy = true, ask = false;
    while (/^[!@]/.test(head)) { if (head[0] === '!') fuzzy = false; else ask = true; head = head.slice(1).trim(); }
    if (!head) continue;
    const k = head.toLowerCase();
    const t = out.get(k) || { canonical: head, aliases: [], fuzzy, ask };
    t.fuzzy = t.fuzzy && fuzzy; t.ask = t.ask || ask;
    t.aliases.push(...al.split(',').map(s => s.trim()).filter(Boolean));
    out.set(k, t);
  }
  return [...out.values()];
}

function variantPattern(canonical) {
  // Words, split also at letter/digit boundaries; any digit may be spelled out.
  const parts = canonical.split(/[\s\-]+/).flatMap(w => w.split(/(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/)).filter(Boolean);
  const alt = p => /^[0-9]$/.test(p) ? `(?:${p}|${DIGITS[p]})` : esc(p);
  return new RegExp(`(?<![A-Za-z0-9])${parts.map(alt).join('[\\s\\-]*')}(?![A-Za-z0-9])`, 'gi');
}

export function compile(terms, common = new Set()) {
  const termKeys = new Set(terms.map(t => keyOf(t.canonical)));
  const isCommon = w => common.has(w) && !termKeys.has(w);
  const list = terms.map(t => {
    const words = t.canonical.split(/[\s\-]+/).filter(Boolean);
    return {
      ...t, words: words.length, key: keyOf(t.canonical), ph: phon(t.canonical),
      variant: variantPattern(t.canonical),
      // A common English word that is also a term ("neon", "pixel") keeps its case unless already capitalized.
      caseFix: !(words.length === 1 && common.has(keyOf(t.canonical))),
      aliases: t.aliases.map(a => aliasRule(a)).filter(Boolean),
    };
  }).sort((a, b) => b.key.length - a.key.length);
  const askTargets = list.filter(t => t.ask && t.words <= 2);
  return { list, termKeys, isCommon, common, askTargets, joinable: new Map(list.filter(t => t.key.length >= 6).map(t => [t.key, t])) };
}

// An alias may carry context: "[cloud] app" or "ask [cloud]" replaces only the bracketed words.
function aliasRule(a) {
  const m = /^(.*?)\[(.+?)\](.*)$/.exec(a);
  const words = s => s.trim() ? s.trim().split(/\s+/).map(esc).join('[\\s,]+') : '';
  try {
    if (!m) return { text: a, re: new RegExp(`(?<![A-Za-z0-9'])${words(a)}(?![A-Za-z0-9])`, 'gi'), ctx: false };
    const pre = words(m[1]), mid = words(m[2]), post = words(m[3]);
    return { text: a, ctx: true, re: new RegExp(`(?<![A-Za-z0-9'])(${pre ? pre + '[\\s,]+' : ''})(${mid})(${post ? '[\\s,]+' + post : ''})(?![A-Za-z0-9])`, 'gi') };
  } catch { return null; }
}

const ASK_WORDS = new Set(['ask', 'asked', 'asks', 'as', 's', 'best', 'thats', 'task', 'ax', 'aks', 'ast']);

/**
 * Correct one transcript. Returns {text, changes:[{from,to,layer}]}. Pure; never throws on bad input.
 * opts.fuzzy=false limits to variants + aliases. opts.minScore tunes the fuzzy gate.
 */
export function correct(text, vocab, { fuzzy = true, minPhon = 0.84, minSpell = 0.5, strongSpell = 0.8 } = {}) {
  const input = typeof text === 'string' ? text : '';
  if (!input.trim() || !vocab?.list?.length) return { text: input, changes: [] };
  const changes = [];
  let s = input;
  const protect = []; // ranges already finalized as a term
  const put = (from, to, layer) => changes.push({ from, to, layer });

  // 1+2. aliases (longest first), then spacing/case/digit variants.
  // Exact multi-word "!" terms ("!Sierra Nevada") shield their words from other terms' aliases.
  const shields = vocab.list.filter(t => !t.fuzzy && t.words >= 2);
  const shielded = (str, at, len) => shields.some(t => [...str.matchAll(t.variant)].some(x => x.index <= at && at + len <= x.index + x[0].length));
  for (const t of vocab.list) for (const a of t.aliases) {
    s = s.replace(a.re, (m, ...g) => {
      const str = g[g.length - 1], at = g[g.length - 2];
      if (shields.length && typeof at === 'number' && shielded(str, at, m.length)) return m;
      if (!a.ctx) { put(m, t.canonical, 'alias'); return t.canonical; }
      put(g[1], t.canonical, 'alias'); return g[0] + t.canonical + g[2];
    });
  }
  // Spacing splits of longer terms: "tail scale", "Deep Seek", "Chat GPT".
  {
    const toks = [...s.matchAll(/[A-Za-z0-9]+/g)].map(x => ({ w: x[0], at: x.index, end: x.index + x[0].length }));
    for (let i = toks.length - 1; i >= 0; i--) for (let n = 3; n >= 2; n--) {
      if (i + n > toks.length) continue;
      const gap = s.slice(toks[i].end, toks[i + n - 1].at);
      if (!/^[ \-]*(?:[A-Za-z0-9]+[ \-]+)*$/.test(gap) || gap.length > 3 * n) continue;
      const t = vocab.joinable.get(toks.slice(i, i + n).map(x => x.w.toLowerCase()).join(''));
      if (!t || t.words >= n) continue;
      const orig = s.slice(toks[i].at, toks[i + n - 1].end);
      put(orig, t.canonical, 'variant');
      s = s.slice(0, toks[i].at) + t.canonical + s.slice(toks[i + n - 1].end);
      break;
    }
  }
  // Utterance-initial command: "As Gemini", "Asked Codecs" -> "Ask Gemini", "Ask Codex".
  if (vocab.askTargets?.length) {
    const lead = /^(\s*)([A-Za-z']+)([\s,]+)([A-Za-z']+)(?:([\s\-]+)([A-Za-z']+))?/.exec(s);
    if (lead && ASK_WORDS.has(keyOf(lead[2]))) {
      let best = null;
      for (const t of vocab.askTargets) {
        for (const n of [1, 2]) {
          if (n === 2 && !lead[6]) continue;
          if (n === 1 && /'s$/i.test(lead[4])) continue; // "That's Claude's fault" is not a command
          const k = keyOf(n === 1 ? lead[4] : lead[4] + lead[6]);
          if (!k || k === t.key) { if (k === t.key) best = { t, n, score: 9 }; continue; }
          if (vocab.termKeys.has(k)) continue;
          const ps = sim(phon(k), t.ph), ls = sim(k, t.key);
          const sc = ps + 0.5 * ls;
          if ((n === 2 ? ps >= 0.7 && ls >= 0.3 : (ps >= 0.6 && ls >= 0.25) || (ps >= 0.5 && ls >= 0.4)) && Math.abs(k.length - t.key.length) <= 3 && (!best || sc > best.score)) best = { t, n, score: sc };
        }
      }
      if (best && best.score < 9) {
        const end = lead.index + lead[0].length - (best.n === 1 && lead[6] ? (lead[5] + lead[6]).length : 0);
        const orig = s.slice(lead[1].length, end);
        const rep = 'Ask' + lead[3].replace(/^\s+$/, ' ') + best.t.canonical;
        put(orig, rep, 'ask');
        s = lead[1] + rep + s.slice(end);
      }
    }
  }
  for (const t of vocab.list) {
    s = s.replace(t.variant, (m, at, str) => {
      // Leave domains and emails alone: "openclaw.ai" must not become "OpenClaw.ai".
      if (/^\.[a-z]{2,}\b/i.test(str.slice(at + m.length)) || /[.@]$/.test(str.slice(0, at))) return m;
      if (m === t.canonical) return m;
      if (!t.caseFix && keyOf(m) === t.key && !/[A-Z]/.test(m[0]) && t.words === 1) return m;
      put(m, t.canonical, 'variant'); return t.canonical;
    });
  }
  if (!fuzzy) return { text: s, changes };

  // 3. fuzzy spans of 1-3 tokens.
  const toks = [];
  const re = /[A-Za-z0-9][A-Za-z0-9'\-]*/g; let m;
  while ((m = re.exec(s))) toks.push({ w: m[0], at: m.index, end: m.index + m[0].length });
  const coreKey = w => keyOf(w.replace(/'s$/i, ''));
  // Tokens already spelling a term (alone or as a 2-3 word phrase) are never touched.
  const locked = new Set();
  for (let i = 0; i < toks.length; i++) for (let n = 1; n <= 3 && i + n <= toks.length; n++) {
    if (vocab.termKeys.has(toks.slice(i, i + n).map(x => coreKey(x.w)).join(''))) for (let j = i; j < i + n; j++) locked.add(j);
  }
  const isTermTok = i => locked.has(i);
  const cands = [];
  for (const t of vocab.list) {
    if (!t.fuzzy || t.key.length < 4 || t.ph.length < 3) continue;
    for (let i = 0; i < toks.length; i++) {
      for (let n = 1; n <= Math.min(3, t.words + 1) && i + n <= toks.length; n++) {
        const span = toks.slice(i, i + n);
        if (span.some((_, j) => isTermTok(i + j))) break;
        const words = span.map(x => coreKey(x.w));
        const k = words.join('');
        if (k === t.key || k.length < 4 || Math.abs(k.length - t.key.length) > Math.max(2, 0.4 * t.key.length)) continue;
        if (k.startsWith(t.key) || (k.length > t.key.length + 1 && k.startsWith(t.key.slice(0, -1)) && n === 1 && /[0-9]|it$/.test(k))) continue; // compounds such as a name glued to "it"
        const allCommon = words.every(w => vocab.isCommon(w));
        if (allCommon && (n === 1 || t.words === 1)) continue; // "cloud", "to go", "a door": never guessed
        const ps = sim(phon(k), t.ph), ls = sim(k, t.key);
        const spellGate = t.key.length <= 5 ? Math.max(minSpell, 0.6) : minSpell;
        const ok = (ps >= minPhon && ls >= spellGate) || ls >= strongSpell;
        if (!ok) continue;
        // Common words only: near-identical spelling, or an identical sound skeleton with the same first
        // letter and last word (a misheard multi-word product name, but not "deep link" -> TP-Link).
        const sameEnds = k[0] === t.key[0] && words[words.length - 1] === keyOf(t.canonical.split(/[\s\-]+/).pop());
        if (allCommon && !((ps >= 0.9 && ls >= 0.75) || (ps === 1 && ls >= 0.6 && sameEnds))) continue;
        cands.push({ i, n, t, score: ps + ls, possessive: /'s$/i.test(span[n - 1].w) });
      }
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const used = new Set(); const picks = [];
  for (const c of cands) {
    let free = true; for (let j = c.i; j < c.i + c.n; j++) if (used.has(j)) free = false;
    if (!free) continue;
    for (let j = c.i; j < c.i + c.n; j++) used.add(j);
    picks.push(c);
  }
  picks.sort((a, b) => b.i - a.i);
  for (const c of picks) {
    const from = toks[c.i].at, to = toks[c.i + c.n - 1].end;
    const orig = s.slice(from, to);
    const rep = c.t.canonical + (c.possessive ? "'s" : '');
    put(orig, rep, 'fuzzy');
    s = s.slice(0, from) + rep + s.slice(to);
  }
  if (!s.trim()) return { text: input, changes: [] }; // Rule #0
  return { text: s, changes };
}

/** Loads terms.txt (+ common word list) and reloads automatically when the file changes. */
export function createVocab({ termsPath, commonPath, log = () => {} }) {
  let cache = null, mtime = 0, checked = 0;
  const common = new Set();
  try { for (const w of readFileSync(commonPath, 'utf8').split('\n')) if (w) common.add(w.trim().toLowerCase()); }
  catch (e) { log(JSON.stringify({ t: 'vocab_common_missing', error: String(e?.message || e) })); }
  const get = () => {
    const now = Date.now();
    if (cache && now - checked < 2000) return cache;
    checked = now;
    try {
      const st = statSync(termsPath);
      if (!cache || st.mtimeMs !== mtime) {
        const terms = parseTerms(readFileSync(termsPath, 'utf8'));
        cache = compile(terms, common); mtime = st.mtimeMs;
        log(JSON.stringify({ t: 'vocab_loaded', terms: terms.length, aliases: terms.reduce((n, t) => n + t.aliases.length, 0) }));
      }
    } catch (e) { log(JSON.stringify({ t: 'vocab_load_failed', error: String(e?.message || e) })); }
    return cache;
  };
  // Without the common-word list the fuzzy layer has no guard against rewriting ordinary
  // words, so it is switched off; aliases and spacing/case variants still run.
  if (!common.size) log(JSON.stringify({ t: 'vocab_fuzzy_off', reason: 'common word list missing' }));
  return { get, correct: (text, opts) => { try { return correct(text, get(), common.size ? opts : { ...opts, fuzzy: false }); } catch { return { text, changes: [] }; } } };
}

/**
 * Auto-grow from live traffic: Nemotron (streaming) and Parakeet hear names differently.
 * When the Nemotron first pass contains a term that the corrected final still lacks, the
 * final's closest-sounding non-term span (1-2 words, not only common words) is counted as a
 * candidate mishearing. At `promoteAt` sightings it is appended to terms.txt under "# learned".
 * Stores only short candidate spans and counts, never transcripts.
 */
export function createLearner({ termsPath, statePath, getVocab, promoteAt = 3, log = () => {} }) {
  let state = { counts: {}, promoted: [] };
  try { state = { ...state, ...JSON.parse(readFileSync(statePath, 'utf8')) }; } catch {}
  const save = () => { try { writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 }); } catch (e) { log(JSON.stringify({ t: 'learn_save_failed', error: String(e?.message || e) })); } };
  return function learn(nemotron, final) {
    try {
      const vocab = getVocab(); if (!vocab || !nemotron || !final) return;
      const nk = ` ${String(nemotron).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ')} `;
      const ftoks = String(final).split(/\s+/).map(w => w.replace(/[^A-Za-z0-9'\-]/g, '')).filter(Boolean);
      const fkeys = ftoks.map(keyOf);
      let dirty = false;
      for (const t of vocab.list) {
        if (t.words > 2 || t.key.length < 4) continue;
        const spoken = t.canonical.toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
        if (!nk.includes(` ${spoken} `) || fkeys.includes(t.key)) continue;
        let best = null;
        for (let i = 0; i < ftoks.length; i++) for (let n = 1; n <= 2 && i + n <= ftoks.length; n++) {
          const ws = fkeys.slice(i, i + n); const k = ws.join('');
          if (k.length < 4 || ws.some(w => vocab.termKeys.has(w)) || ws.every(w => vocab.isCommon(w))) continue;
          const ps = sim(phon(k), t.ph), ls = sim(k, t.key);
          if (ps >= 0.6 && ls >= 0.4 && (!best || ps + ls > best.s)) best = { s: ps + ls, span: ftoks.slice(i, i + n).join(' ').toLowerCase() };
        }
        if (!best) continue;
        const id = `${t.canonical}\t${best.span}`;
        state.counts[id] = (state.counts[id] || 0) + 1; dirty = true;
        if (state.counts[id] === promoteAt && !state.promoted.includes(id)) {
          appendFileSync(termsPath, `${t.canonical} <- ${best.span}\n`);
          state.promoted.push(id);
          log(JSON.stringify({ t: 'vocab_learned', term: t.canonical, sightings: promoteAt }));
        }
      }
      if (dirty) save();
    } catch (e) { log(JSON.stringify({ t: 'learn_failed', error: String(e?.message || e) })); }
  };
}
