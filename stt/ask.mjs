// "Ask <target>" opening repair.
// Voice assistants often route on a literal "Ask <name>" at the start of an utterance, so a
// garbled first word ("As Gemini", "Asked Codex", "That's Gemini") silently loses the route.
// Only the first few words are ever touched. Targets come from "@" lines in terms.txt.

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Words the recognizer hears instead of "Ask" when a target name follows.
const ASK_WORDS = ['ask', 'asks', 'asked', 'as', 'ass', 'axe', 'ax', 'ash', 'esk', 'esq', 'asc', 'oscar',
  "that's", 'thats', 'nasa', 'task', 'casc', 'asp', 'ack'];

// Optional whole-opening mishearings (lowercase, punctuation-free key -> target), for
// recurring garbles you see in your own logs, e.g. ['ask cloud', 'Claude'].
export const FUSED = new Map();

export function askTargets(termsText) {
  const out = [];
  for (const raw of String(termsText || '').split('\n')) {
    if (/^\s*#/.test(raw)) continue;
    let head = raw.split('<-')[0].trim();
    if (!/^[!@]*@/.test(head)) continue;
    head = head.replace(/^[!@]+/, '').trim();
    if (head && !out.includes(head)) out.push(head);
  }
  return out.sort((a, b) => b.length - a.length); // longest first: "Claude Code" before "Claude"
}

/** Returns { text, fixed } with a repaired "Ask <Target>" opening, or the input unchanged. */
export function fixAskOpening(text, targets, fused = FUSED) {
  if (!text || !targets?.length) return { text, fixed: false };
  const m = /^(\s*["'“]?)([\s\S]*)$/.exec(text);
  const lead = m[1], body = m[2];
  // 1. Whole-opening mishearings.
  const words = body.split(/\s+/);
  for (let n = Math.min(4, words.length); n >= 1; n--) {
    const key = words.slice(0, n).join(' ').toLowerCase().replace(/[^a-z' ]/g, '').trim();
    const target = fused.get(key);
    if (!target) continue;
    const rest = words.slice(n).join(' ').replace(/^[,.:;!?\-\u2013\u2014]+\s*/, '');
    if (!rest) break; // a bare opening alone may be a real sentence
    return { text: `${lead}Ask ${target}${/^[,.]/.test(words[n - 1].slice(-1)) ? ',' : ''} ${rest}`.replace(/\s+$/, ''), fixed: true };
  }
  // 2. Greeting + target used as a command ("Hey, Gemini, ..."): only when punctuation follows
  //    the name and the line is not a quote ("Hey, Gemini is saying..." stays as is).
  if (!/["'“]/.test(lead)) {
    const g = new RegExp(`^(hey|yo|okay|ok)[\\s,]+(${targets.map(esc).join('|')})(?=[,.!?])`, 'i').exec(body);
    if (g) {
      const target = targets.find(t => t.toLowerCase() === g[2].toLowerCase()) || g[2];
      return { text: lead + `Ask ${target}` + body.slice(g[0].length), fixed: true };
    }
  }
  // 3. Ask-like first word followed by an exact target name.
  const tgt = targets.map(esc).join('|');
  const re = new RegExp(`^(${ASK_WORDS.map(esc).join('|')})[\\s,.:;!-]+(${tgt})(?![A-Za-z0-9]|'s)`, 'i');
  const hit = re.exec(body);
  if (hit) {
    const target = targets.find(t => t.toLowerCase() === hit[2].toLowerCase()) || hit[2];
    const out = `Ask ${target}${body.slice(hit[0].length)}`;
    return { text: lead + out, fixed: out !== body };
  }
  return { text, fixed: false };
}
