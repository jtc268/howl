// Say-then-spell: "Vera, V E R A." / "Kura, K-I-R-R-A-H, about dinner" -> "Vera." / "Kirrah, about dinner".
// the speaker says a word and spells it right after; the spelling is the ground truth. The delivered text keeps only the
// spelled word, it is shielded from later vocabulary passes (so a spelled "Sierra" is not turned into "Vera"),
// and the learner adds it to terms.txt at once (one explicit spelling is enough).
// Pure string work; never throws, never returns empty for non-empty input.
import { appendFileSync, readFileSync } from 'node:fs';
import { keyOf, phon, lev } from './vocab.mjs';

const sim = (a, b) => (a.length || b.length) ? 1 - lev(a, b) / Math.max(a.length, b.length) : 0;
const NUMBER = /^(?:[0-9]+|zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred|thousand)$/i;
const FILLER = new Set(['its', 'it', 'is', 'thats', 'so', 'no', 'like', 'um', 'uh', 'thats', 'and', 'yeah', 'okay', 'ok']);
const SPELLED = new Set(['spelled', 'spell', 'spelling', 'spelt']);
const OPEN = '', CLOSE = '';

/** Tokens: words (with hyphen chains) and their offsets. */
function tokens(s) {
  const out = []; const re = /[A-Za-z0-9][A-Za-z0-9']*(?:-[A-Za-z0-9']+)*/g; let m;
  while ((m = re.exec(s))) out.push({ w: m[0], at: m.index, end: m.index + m[0].length });
  return out;
}
// "C", "C." or "V-E-R-A" (Parakeet writes uppercase; lowercase single letters are mostly the words a/i).
const lettersOf = w => /^[A-Z]$/.test(w) ? [w] : /^[A-Z](?:-[A-Z])+$/.test(w) ? w.split('-') : null;

/** Split spelled letters into n words aligned to the spoken words (n <= 3). */
function splitSpelled(sp, words) {
  if (words.length === 1) return [sp];
  let best = null;
  const rec = (rest, i, parts) => {
    if (i === words.length - 1) {
      if (!rest) return;
      const all = [...parts, rest];
      const sc = all.reduce((a, p, j) => a + sim(p, keyOf(words[j])) + sim(phon(p), phon(words[j])), 0);
      if (!best || sc > best.sc) best = { sc, all };
      return;
    }
    for (let k = 1; k < rest.length; k++) rec(rest.slice(k), i + 1, [...parts, rest.slice(0, k)]);
  };
  rec(sp, 0, []);
  return best ? best.all : [sp];
}

function casing(spelledPart, spokenWord) {
  // Keep the spoken form when it already spells the word and carries deliberate casing (OpenClaw, AWS).
  if (keyOf(spokenWord) === spelledPart && /[A-Z]/.test(spokenWord.slice(1))) return spokenWord.replace(/[^A-Za-z0-9]/g, '');
  return spelledPart[0].toUpperCase() + spelledPart.slice(1);
}

function score(spoken, sp) {
  const k = keyOf(spoken);
  const ps = sim(phon(k), phon(sp)), ls = sim(k, sp);
  const ok = k === sp || ls >= 0.6 || (ps >= 0.6 && ls >= 0.34) || (ps === 1 && ls >= 0.25);
  return ok ? ps + ls : -1;
}

/**
 * Find say-then-spell spans. Returns {text, plain, slots, items}:
 *   plain  = text with each span replaced by its spelled word
 *   text   = same, but each spelled word is a private placeholder (restore() puts it back after other passes)
 *   items  = [{heard, spelled, canonical, prev, kept}] for the learner
 */
export function extractSpellings(input) {
  const src = typeof input === 'string' ? input : '';
  const none = { text: src, plain: src, slots: [], items: [] };
  try {
    if (!src || !/\b[A-Z](?:[\s,.\-]+[A-Z]\b){2,}/.test(src)) return none;
    const toks = tokens(src);
    const spans = [];
    for (let i = 0; i < toks.length; i++) {
      if (!lettersOf(toks[i].w)) continue;
      // Collect a run of single letters separated only by spaces, commas, periods or hyphens.
      // The separator style must stay the same: "K I R R A H, C R U" is two runs, "V. E. R. A." is one.
      let j = i, letters = [...lettersOf(toks[i].w)], style = null;
      const styleOf = g => (g.includes(',') ? ',' : '') + (g.includes('.') ? '.' : '') + (g.includes('-') ? '-' : '');
      while (j + 1 < toks.length && lettersOf(toks[j + 1].w)) {
        const gap = src.slice(toks[j].end, toks[j + 1].at);
        if (!/^[\s,.\-]{1,3}$/.test(gap) || (style !== null && styleOf(gap) !== style) || (style === null && lettersOf(toks[j].w).length > 1)) break;
        style = styleOf(gap); j++; letters.push(...lettersOf(toks[j].w));
      }
      const runStart = i; i = j;
      const runEnd = toks[j].end + (style?.includes('.') && src[toks[j].end] === '.' ? 1 : 0); // "V. E. R. A."
      if (letters.length < 3 || letters.length > 24 || new Set(letters).size === 1) continue; // "I I I I" is a stutter
      // Codes and plates ("four seven four one O A B E", "Q 4 2 0") are not spellings.
      const before = toks[runStart - 1], after = toks[j + 1];
      if ((before && NUMBER.test(before.w)) || (after && NUMBER.test(after.w) && /^[\s,\-]*$/.test(src.slice(toks[j].end, after.at)))) continue;
      const sp = letters.join('').toLowerCase();
      // Walk back over fillers ("it's", "so", "spelled") to the spoken word(s).
      let k = runStart - 1, fillers = 0, spelledWord = false;
      while (k >= 0 && fillers < 2 && (FILLER.has(keyOf(toks[k].w)) || SPELLED.has(keyOf(toks[k].w))) && keyOf(toks[k].w) !== sp) {
        if (SPELLED.has(keyOf(toks[k].w))) spelledWord = true;
        k--; fillers++;
      }
      if (k < 0) continue;
      let best = null;
      for (let n = 1; n <= 3 && k - n + 1 >= 0; n++) {
        const span = toks.slice(k - n + 1, k + 1);
        // Spoken words must sit in one phrase: no sentence break inside, and not already spelled letters.
        if (span.some(t => lettersOf(t.w))) break;
        if (n > 1 && /[.!?]/.test(src.slice(span[0].end, span[n - 1].at))) break;
        let sc;
        if (n === 1) sc = score(span[0].w, sp);
        else {
          const parts = splitSpelled(sp, span.map(t => t.w));
          if (parts.length !== n || parts.some(p => p.length < 2)) continue;
          const each = parts.map((p, x) => score(span[x].w, p));
          sc = each.some(v => v < 0) ? -1 : each.reduce((a, v) => a + v, 0) / n + 0.05 * n; // tie -> whole phrase
        }
        if (sc >= 0 && (!best || sc > best.sc + 0.15 * (n > best.n ? 1 : 0))) best = { sc, n, span };
      }
      if (!best) continue;
      const words = best.span.map(t => t.w);
      const parts = best.n === 1 ? [sp] : splitSpelled(sp, words);
      const canonical = parts.map((p, x) => casing(p, words[x])).join(' ');
      const prevTok = toks[k - best.n];
      spans.push({ from: best.span[0].at, to: spelledWord ? best.span[best.n - 1].end : runEnd, canonical, spelledWord, runFrom: toks[runStart].at, runTo: runEnd,
        heard: words.join(' '), spelled: sp, prev: prevTok && /[,.!?;:]\s*$/.test(src.slice(prevTok.end, best.span[0].at)) ? null : prevTok?.w || null });
    }
    if (!spans.length) return none;
    let text = src, plain = src; const slots = [];
    for (const s of [...spans].reverse()) {
      const slot = OPEN + String.fromCharCode(0xE100 + spans.indexOf(s)) + CLOSE;
      slots.unshift({ slot, value: s.canonical });
      text = text.slice(0, s.from) + slot + text.slice(s.to);
      plain = plain.slice(0, s.from) + s.canonical + plain.slice(s.to);
      if (s.spelledWord) { // "Vera, spelled V-E-R-A": he is dictating the spelling itself; keep it, tidy it.
        const run = s.spelled.toUpperCase().split('').join('-');
        const shift = s.canonical.length - (s.to - s.from), slotShift = slot.length - (s.to - s.from);
        text = text.slice(0, s.runFrom + slotShift) + run + text.slice(s.runTo + slotShift);
        plain = plain.slice(0, s.runFrom + shift) + run + plain.slice(s.runTo + shift);
      }
    }
    if (!plain.trim()) return none;
    return { text, plain, slots, items: spans.map(s => ({ heard: s.heard, spelled: s.spelled, canonical: s.canonical, prev: s.prev, kept: s.spelledWord })) };
  } catch { return none; }
}

/** Put the spelled words back. Falls back to null if a later pass lost a placeholder. */
export function restoreSpellings(text, slots) {
  if (!slots?.length) return text;
  let out = String(text);
  for (const { slot, value } of slots) { if (!out.includes(slot)) return null; out = out.split(slot).join(value); }
  return out.includes(OPEN) ? null : out;
}

/**
 * Instant learner for explicit spellings. Adds "!Canonical" (exact, no fuzzy guessing) and the heard form as an
 * alias, but never: an alias that is a common English word or a first name (Sarah), another term's name or alias,
 * a word of another person's name, or a "!" shielded term. Such cases get a two-word context alias
 * ("nia [kura]") when the word before was capitalized, otherwise only the term. A spelled word that is already
 * an alias of another term (Sierra under Vera) is never promoted to a competing term.
 */
export function createSpellLearner({ termsPath, getVocab, changesPath = null, namesPath = '/usr/share/dict/propernames', log = () => {}, now = () => Date.now() }) {
  const names = new Set();
  try { for (const w of readFileSync(namesPath, 'utf8').split('\n')) if (w.trim()) names.add(w.trim().toLowerCase()); } catch {}
  const written = new Set();
  return function learnSpelled(items) {
    const added = [];
    try {
      const vocab = getVocab(); if (!vocab || !items?.length) return added;
      const isWord = w => vocab.common?.has(w) || names.has(w);
      for (const it of items) {
        const ck = keyOf(it.canonical), hk = keyOf(it.heard);
        if (ck.length < 3) continue;
        const term = vocab.list.find(t => t.key === ck);
        const owner = vocab.list.find(t => t.key !== ck && t.aliases.some(a => !a.ctx && keyOf(a.text) === ck));
        const lines = [];
        if (owner && !term) { log(JSON.stringify({ t: 'spell_kept_default', spelled: it.canonical, owner: owner.canonical })); }
        else if (!term && !written.has(`t:${ck}`)) { lines.push(`!${it.canonical}`); written.add(`t:${ck}`); }
        let alias = null, why = null;
        if (hk && hk !== ck && !owner) {
          const heardWords = it.heard.toLowerCase().split(/\s+/).map(keyOf).filter(Boolean);
          const otherNameWord = vocab.list.some(t => t.key !== ck && t.canonical.split(/[\s\-]+/).some(w => keyOf(w) === hk));
          const known = vocab.list.find(t => t.key === hk || t.aliases.some(a => !a.ctx && keyOf(a.text) === hk));
          if (known && known.key === ck) why = 'already_alias';
          else if (known) why = `belongs_to:${known.canonical}`;
          else if (otherNameWord) why = 'part_of_another_name';
          else if (vocab.list.some(t => !t.fuzzy && t.key === hk)) why = 'shielded';
          else if (heardWords.every(isWord)) {
            why = 'common_or_name';
            const p = it.prev && keyOf(it.prev);
            if (p && p.length >= 3 && /^[A-Z]/.test(it.prev) && !vocab.list.some(t => t.key === p + hk)) { alias = `${p} [${it.heard.toLowerCase()}]`; why = null; }
          } else alias = it.heard.toLowerCase();
        }
        if (alias && !written.has(`a:${ck}:${alias}`)) { lines.push(`${it.canonical} <- ${alias}`); written.add(`a:${ck}:${alias}`); }
        if (!lines.length) { if (why) log(JSON.stringify({ t: 'spell_alias_skipped', term: it.canonical, reason: why })); continue; }
        let body = '';
        try { if (!/^# spelled\b/m.test(readFileSync(termsPath, 'utf8'))) body += '\n# spelled (say-then-spell: the speaker said the word, then spelled it; learned instantly)\n'; } catch {}
        appendFileSync(termsPath, body + lines.join('\n') + '\n');
        const rec = { heard: it.heard, term: it.canonical, alias, new_term: lines.some(l => l.startsWith('!')), skipped: why };
        added.push(rec);
        log(JSON.stringify({ t: 'spell_learned', term: it.canonical, alias: !!alias, new_term: rec.new_term }));
      }
      if (added.length && changesPath) appendFileSync(changesPath, JSON.stringify({ at: now() / 1000, corrections: [], vocab: [], spelled: added }) + '\n');
    } catch (e) { log(JSON.stringify({ t: 'spell_learn_failed', error: String(e?.message || e) })); }
    return added;
  };
}
