#!/usr/bin/env python3
"""Learn how you pronounce tokens and teach the reply voice to say them your way.

1. Mine: your dictations contain both the written token ("5090", "GB300") and, whenever the
   recognizer did not normalize it, the words you actually said ("fifty ninety"). For every
   frequent digit-bearing token the most common spoken form becomes a candidate pronunciation.
2. Names: seeds (pronounce_seeds.json) are checked for mangling by the voice and given
   respelling candidates.
3. Eval: each candidate is synthesized with the reply voice (Phonon Everly) in several carrier
   sentences and transcribed back with local Parakeet. An entry is kept only when the round trip
   matches how you say it and beats the raw token, twice in a row.

Result: ~/.config/howl/pronounce.json, read live by tts/pronounce.py.

  pronounce_learn.py run --input transcripts.jsonl   # mine + eval + apply
  pronounce_learn.py dry --input transcripts.jsonl   # eval only, change nothing
  pronounce_learn.py mine --input transcripts.jsonl  # print mined candidates with evidence
  pronounce_learn.py try TOKEN SAY [TARGET]          # round-trip one candidate, print before/after
  pronounce_learn.py say "text"                      # show what the voice will be given
Input formats match review.py. Needs scripts/start.sh running (Parakeet, Nemotron, Ollama). Stdlib only.
"""
import collections, json, os, re, sys, time, urllib.request, uuid
from pathlib import Path

HOME = Path.home()
HERE = Path(__file__).resolve().parent
DICT_DIR = Path(os.environ.get("DICT_DIR", HOME / ".config/howl"))
LEX = DICT_DIR / "pronounce.json"
AUTO = DICT_DIR / "auto.json"
CHANGES = DICT_DIR / "changes.jsonl"
LOG = DICT_DIR / "review.log"
SEEDS = Path(os.environ.get("PRONOUNCE_SEEDS", HERE / "pronounce_seeds.json"))
API_KEY = os.environ.get("VOICE_STACK_KEY", "")
PHONON = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434") + "/v1/audio/speech"
# Raw local Parakeet TDT v3 nodes (no vocab shim, so the voice is judged unaided).
PARAKEET = os.environ.get("PARAKEET_URLS", "http://127.0.0.1:18768").split(",")
# Nemotron (the first-pass recognizer of your dictation) writes numbers as words, so it settles
# trials where Parakeet just printed the digits ("5090" fits both "fifty ninety" and "five thousand ninety").
NEMOTRON = os.environ.get("NEMOTRON_URLS", "http://127.0.0.1:18766").split(",")
CARRIERS = ["Okay, {x} is ready.", "I checked {x} for you.", "So {x} is next.", "Okay, {x} is ready."]
MAX_EVALS = int(os.environ.get("PRONOUNCE_MAX_EVALS", "30"))
RETRY_DAYS = 14

# ---------------------------------------------------------------- number words
UNITS = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen "
                                    "fourteen fifteen sixteen seventeen eighteen nineteen".split())}
UNITS["oh"] = 0
TENS = {w: 10 * (i + 2) for i, w in enumerate("twenty thirty forty fifty sixty seventy eighty ninety".split())}
NUMWORD = r"(?:" + "|".join(sorted(list(UNITS) + list(TENS) + ["hundred", "thousand"], key=len, reverse=True)) + r")"
NUMSPAN = NUMWORD + r"(?:(?:[\s-]+|,\s*)" + NUMWORD + r")*"


def cardinal_words(n):
    """Standard English reading of a non-negative int < 1e6 (what a TTS says by default)."""
    if n < 20:
        return [k for k, v in UNITS.items() if v == n and k != "oh"][0]
    if n < 100:
        t = [k for k, v in TENS.items() if v == n - n % 10][0]
        return t + ("" if n % 10 == 0 else " " + cardinal_words(n % 10))
    if n < 1000:
        return cardinal_words(n // 100) + " hundred" + ("" if n % 100 == 0 else " " + cardinal_words(n % 100))
    return cardinal_words(n // 1000) + " thousand" + ("" if n % 1000 == 0 else " " + cardinal_words(n % 1000))


def _words(span):
    return [w for w in re.split(r"[\s,-]+", span.lower()) if w]


def readings(span):
    """All digit strings a spoken number span can mean: cardinal and grouped ('fifty ninety' -> 5090)."""
    ws, out = _words(span), set()
    # cardinal ("forty two hundred" -> 4200; rejects "fifty ninety")
    total, cur, last, ok = 0, 0, None, True
    for w in ws:
        if w in UNITS and w != "oh":
            v = UNITS[w]
            ok &= last in (None, "hundred", "thousand") or (last == "tens" and 0 < v < 10)
            cur += v; last = "unit"
        elif w in TENS:
            ok &= last in (None, "hundred", "thousand")
            cur += TENS[w]; last = "tens"
        elif w == "hundred":
            ok &= last in ("unit", "tens") and cur % 100 == cur
            cur *= 100; last = "hundred"
        elif w == "thousand":
            ok &= last in ("unit", "tens", "hundred") and total == 0
            total, cur, last = cur * 1000, 0, "thousand"
        else:
            ok = False
    if ok and ws:
        out.add(str(total + cur))
    # grouped: each group is tens[-unit] | unit | teen, optional "hundred" multiplier
    groups, i = [], 0
    while i < len(ws):
        w = ws[i]
        if w in TENS:
            v = TENS[w]
            if i + 1 < len(ws) and ws[i + 1] in UNITS and 0 < UNITS[ws[i + 1]] < 10:
                v += UNITS[ws[i + 1]]; i += 1
            groups.append(str(v))
        elif w in UNITS:
            groups.append(str(UNITS[w]))
        elif w == "hundred" and groups:
            groups[-1] = str(int(groups[-1]) * 100)
        else:
            groups = None
            break
        i += 1
    if groups:
        out.add("".join(groups))
    return out


def speakable(digits_run, spoken_words):
    """Return the spoken words with tens-units hyphenated ('eighty eight' -> 'eighty-eight')."""
    ws = spoken_words.split()
    out, i = [], 0
    while i < len(ws):
        if ws[i] in TENS and i + 1 < len(ws) and ws[i + 1] in UNITS and 0 < UNITS[ws[i + 1]] < 10:
            out.append(ws[i] + "-" + ws[i + 1]); i += 2
        else:
            out.append(ws[i]); i += 1
    return " ".join(out)


# ---------------------------------------------------------------- mining
def log(msg):
    DICT_DIR.mkdir(parents=True, exist_ok=True)
    with open(LOG, "a") as f:
        f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} pronounce: {msg}\n")


def corpus(src=None):
    """Transcripts from a JSONL file ({"text": ...} per line) or a directory of .txt files."""
    if not src:
        return []
    p, out = Path(src).expanduser(), []
    files = sorted(p.glob("*.txt")) if p.is_dir() else [p]
    for f in files:
        try:
            body = f.read_text(errors="replace")
        except OSError:
            continue
        if f.suffix == ".jsonl":
            for line in body.splitlines():
                try:
                    t = str(json.loads(line).get("text") or "")
                except Exception:
                    continue
                if t.strip():
                    out.append(t)
        elif body.strip():
            out.append(body)
    return out


TOKEN = re.compile(r"(?<![\w$€£.@/-])([A-Za-z]{0,6}\d{2,5}[A-Za-z]{0,6}|[A-Za-z]{1,6}\d)(s?)(?![\w%]|[.,]\d)")
SKIP = re.compile(r"(?i)^\d+(?:st|nd|rd|th|k|m|gb|tb|mb|g|w|v|hz|p|x|am|pm|s)$|^(?:19|20)\d\d$")


def _letters(run, spoken):
    """Map the spoken letter pieces back onto the display run: single letters and acronyms upper-cased."""
    if run.isupper() and spoken.replace(" ", "") == run.lower():
        return run if " " not in spoken else spoken.upper()
    return " ".join(p.upper() if len(p) == 1 else p.capitalize() if run[:1].isupper() or i == 0 else p
                    for i, p in enumerate(spoken.split()))


STOP = set("the a an and or of to in on for my is it that this with at by from be are was i you we our your so like".split())


def _neighbors(text, start, end):
    left = re.findall(r"[a-z]+", text[max(0, start - 40):start].lower())[-2:]
    right = re.findall(r"[a-z]+", text[end:end + 40].lower())[:2]
    return {w for w in left + right if w not in STOP and len(w) > 1}


def mine(texts, min_tokens=3, min_evidence=2):
    counts, forms = collections.Counter(), collections.defaultdict(collections.Counter)
    ctx = collections.defaultdict(collections.Counter)
    for t in texts:
        for m in TOKEN.finditer(t):
            tok = m.group(1)
            if SKIP.match(tok) or (tok.isdigit() and int(tok) < 100):
                continue
            counts[tok.lower()] += 1
            forms[tok.lower()][tok] += 1
            ctx[tok.lower()].update(_neighbors(t, m.start(), m.end()))
    blob = "\n".join(texts)
    out = []
    for key, n in counts.most_common():
        if n < min_tokens:
            break
        runs = re.findall(r"[A-Za-z]+|\d+", key)
        parts = []
        for r in runs:
            if r.isdigit():
                parts.append("(" + NUMSPAN + ")")
            elif len(r) <= 4:
                parts.append("(" + r"[\s.,]*".join(re.escape(c) for c in r) + ")")
            else:
                parts.append("(" + re.escape(r) + ")")
        rx = re.compile(r"(?<![\w-])" + r"[\s.-]*".join(parts) + r"(?![\w-])", re.I)
        ev, ev_ctx = collections.Counter(), collections.defaultdict(collections.Counter)
        for m in rx.finditer(blob):
            spoken, good = [], True
            for r, g in zip(runs, m.groups()):
                if r.isdigit():
                    if r not in readings(g):
                        good = False
                        break
                    spoken.append(" ".join(_words(g)))
                else:
                    spoken.append(" ".join(w for w in re.split(r"[\s.,]+", g.lower()) if w))
            if good:
                ev[" | ".join(spoken)] += 1
                ev_ctx[" | ".join(spoken)].update(_neighbors(blob, m.start(), m.end()))
        if not ev:
            continue
        best, k = ev.most_common(1)[0]
        if k < min_evidence:
            continue
        # A bare number is only your way of saying THIS token if it is used in the same company
        # ("RTX/Linux 5090" vs "RTX/Linux fifty ninety"); otherwise it is just a different number.
        if key.isdigit():
            shared = {w for w, c in ctx[key].items() if c >= 2} & set(ev_ctx[best])
            if not shared:
                continue
        pieces = best.split(" | ")
        display = forms[key].most_common(1)[0][0]
        # Skip what any TTS already says your way: pure numbers read as plain cardinals.
        if key.isdigit() and pieces[0] == cardinal_words(int(key)):
            continue
        out.append(build_candidate(display, runs, pieces, k, n))
    return out


def build_candidate(display, runs, pieces, evidence, uses):
    target = " ".join(pieces)
    hy, sp, cm = [], [], []
    disp_runs = re.findall(r"[A-Za-z]+|\d+", display)
    for r, dr, p in zip(runs, disp_runs, pieces):
        if r.isdigit():
            hy.append(speakable(r, p)); sp.append(p); cm.append(speakable(r, p).replace(" ", ", ") if len(p.split()) > 1 and "-" not in speakable(r, p) else speakable(r, p))
        else:
            word = _letters(dr, p)
            hy.append(word); sp.append(word); cm.append(word)
    cands = list(dict.fromkeys([" ".join(hy), " ".join(sp), " ".join(cm)]))
    return {"token": display, "target": target, "candidates": cands, "evidence": evidence, "uses": uses,
            "why": f"mined: said '{target}' in {evidence} dictations; token used {uses}x"}


# ---------------------------------------------------------------- round trip
def tts(text):
    body = json.dumps({"model": "phonon", "input": text, "voice": "Everly", "response_format": "wav", "keep_alive": -1}).encode()
    req = urllib.request.Request(PHONON, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read(40_000_001)


def asr(wav, nodes=PARAKEET):
    b = uuid.uuid4().hex
    body = (f"--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.wav\"\r\nContent-Type: audio/wav\r\n\r\n").encode() + wav + \
        (f"\r\n--{b}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n--{b}--\r\n").encode()
    err = None
    for url in nodes:
        try:
            req = urllib.request.Request(url + "/v1/audio/transcriptions", data=body,
                                         headers={**({"Authorization": "Bearer " + API_KEY} if API_KEY else {}),
                                                  "Content-Type": "multipart/form-data; boundary=" + b})
            with urllib.request.urlopen(req, timeout=60) as r:
                return str(json.load(r).get("text") or "").strip()
        except Exception as e:
            err = e
    raise RuntimeError(f"asr unavailable: {err}")


def _norm(s):
    s = re.sub(r"(?<=\d)\.(?=\d)", " point ", s.lower())
    return " ".join(re.sub(r"[^a-z0-9' ]+", " ", s.replace("-", " ")).split())


def score(heard, target, display, strict=False):
    """1 = you'd recognize it as your own pronunciation, 0.5 = ambiguous digits, 0 = wrong.
    strict: the word split itself is the point (a product name that must be heard as separate words), so only separate words count."""
    h, t = _norm(heard), _norm(target)
    if f" {t} " in f" {h} ":
        return 1.0
    if strict:
        return 0.0
    if t.replace(" ", "") in h.replace(" ", ""):
        return 1.0
    d = _norm(display).replace(" ", "")
    if d and d in h.replace(" ", ""):
        # Parakeet wrote the token itself. That proves a plain reading only.
        runs = re.findall(r"[a-z]+|\d+", d)
        plain = all(not r.isdigit() or cardinal_words(int(r)) in t for r in runs)
        return 1.0 if plain else 0.5
    return 0.0


def contexts(token, texts, k=2):
    """Short snippets of your own dictation around the token, as eval carriers ('{x}' = token)."""
    rx = re.compile(r"(?<![\w$.@/-])" + re.escape(token) + r"(?![\w%]|[.,]\d)", re.I)
    seen = collections.Counter()
    for t in texts:
        for sent in re.split(r"(?<=[.!?])\s+", t):
            m = rx.search(sent)
            if not m:
                continue
            left = re.findall(r"\S+", sent[:m.start()])[-5:]
            right = re.findall(r"\S+", sent[m.end():])[:5]
            snip = " ".join(left + ["\x00"] + right).replace("{", "").replace("}", "").replace("\x00", "{x}")
            snip = re.sub(r"\s*@\s*", " at ", snip).replace(" .", ".")  # as for_speech says it
            if len(left + right) >= 3 and not re.search(r"(?i)" + re.escape(token), snip.replace("{x}", "")):
                seen[snip.rstrip(",;:") + ("" if snip[-1:] in ".!?" else ".")] += 1
    return [s for s, _ in seen.most_common(k)]


def trial(text_for_voice, target, display, carriers=CARRIERS, strict=False):
    heard, total = [], 0.0
    n = len(carriers)
    for c in carriers:
        wav = tts(c.replace("{x}", text_for_voice))
        h = asr(wav)
        s = score(h, target, display, strict)
        if s == 0.5:
            try:
                hn = asr(wav, NEMOTRON)
                s = score(hn, target, display, strict)
                h = f"{h} [nemotron: {hn}]"
            except Exception:
                pass
        heard.append(h)
        total += s
    return total / n, heard


def evaluate(cand):
    # Two generic carriers plus up to two real snippets of your dictation (where context-driven
    # mangling shows up: "the GB300 DGX Station" -> "GB30, zero").
    carriers = (CARRIERS[:2] + list(cand.get("contexts") or []) + CARRIERS[2:])[:4]
    trial_ = lambda x: trial(x, cand["target"], cand["token"], carriers, bool(cand.get("strict")))
    before, bh = trial_(cand["token"])
    best = None
    for say in cand["candidates"]:
        if say == cand["token"]:
            continue
        s, h = trial_(say)
        if best is None or s > best[0]:
            best = (s, say, h)
    # Clearly better, or perfect where the raw token sometimes slips (8/8 after confirmation).
    ok = lambda b, a: a >= 0.75 and (a >= b + 0.2 or (a == 1.0 and b <= 0.9))
    if best and ok(before, best[0]):
        # Phonon and Parakeet are both a little random: confirm with a second, independent round.
        b2, bh2 = trial_(cand["token"])
        a2, ah2 = trial_(best[1])
        before, best = (before + b2) / 2, ((best[0] + a2) / 2, best[1], best[2] + ah2)
        bh = bh + bh2
    res = {"token": cand["token"], "target": cand["target"], "before": round(before, 2), "before_heard": bh,
           "carriers": carriers}
    if best:
        res.update(after=round(best[0], 2), say=best[1], after_heard=best[2])
    res["keep"] = bool(best and ok(before, best[0]))
    return res


# ---------------------------------------------------------------- apply
def load(path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


def save_lexicon(lex):
    DICT_DIR.mkdir(parents=True, exist_ok=True)
    lex["updated"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    tmp = LEX.with_suffix(".tmp")
    tmp.write_text(json.dumps(lex, indent=1))
    os.replace(tmp, LEX)


def candidates(texts):
    seeds = load(SEEDS, {}).get("entries", [])
    mined = mine(texts)
    seen, out = set(), []
    for c in seeds + mined:
        k = c["token"].lower()
        if k not in seen:
            seen.add(k)
            c = dict(c, contexts=contexts(c["token"], texts))
            out.append(c)
    return out


def run(dry=False, force=False, only=None, src=None):
    only = {o.lower() for o in only} if only else None
    lex = load(LEX, {"entries": [], "rejected": {}, "vetoed": []})
    lex.setdefault("entries", []); lex.setdefault("rejected", {}); lex.setdefault("vetoed", [])
    have = {e["token"].lower() for e in lex["entries"]}
    vetoed = {v.lower() for v in lex["vetoed"]}
    now = time.time()
    todo = []
    for c in candidates(corpus(src)):
        k = c["token"].lower()
        if k in have or k in vetoed or (only and k not in only):
            continue
        rj = lex["rejected"].get(k)
        if rj and not force and now - rj.get("at", 0) < RETRY_DAYS * 86400 and c.get("evidence", 0) < rj.get("evidence", 0) + 3:
            continue
        todo.append(c)
    added, results = [], []
    for c in todo[:MAX_EVALS]:
        try:
            r = evaluate(c)
        except Exception as e:
            log(f"eval failed {c['token']}: {str(e)[:200]}")
            break  # voice or ASR down: try again next run, change nothing
        results.append(r)
        if dry:
            continue
        if r["keep"]:
            lex["entries"].append({"token": c["token"], "say": r["say"], "target": c["target"], "added": time.strftime("%Y-%m-%d"),
                                   **({"anycase": True} if c.get("anycase") else {}),
                                   "why": c.get("why", ""), "eval": {"before": r["before"], "after": r["after"],
                                   "before_heard": r["before_heard"][0], "after_heard": r["after_heard"][0]}})
            lex["rejected"].pop(c["token"].lower(), None)
            added.append({"token": c["token"], "say": r["say"], "before_heard": r["before_heard"][0],
                          "after_heard": r["after_heard"][0], "before": r["before"], "after": r["after"]})
        else:
            lex["rejected"][c["token"].lower()] = {"at": now, "evidence": c.get("evidence", 0), "before": r["before"], "after": r.get("after")}
    if not dry and results:
        save_lexicon(lex)
        if added:
            with open(CHANGES, "a") as f:
                f.write(json.dumps({"at": now, "corrections": [], "vocab": [], "pronunciations": added}) + "\n")
    log(f"{len(todo)} candidates, {len(results)} evaluated, +{len(added)} pronunciations{' (dry)' if dry else ''}")
    return results


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "run"
    src = argv[argv.index("--input") + 1] if "--input" in argv else None
    if cmd == "mine":
        for c in mine(corpus(src)):
            print(json.dumps(c))
    elif cmd == "try":
        tok, say = argv[2], argv[3]
        target = argv[4] if len(argv) > 4 else say
        print(json.dumps(evaluate({"token": tok, "target": target, "candidates": [say], "why": "manual"}), indent=1))
    elif cmd == "say":
        sys.path.insert(0, str(HERE.parent / "tts"))
        from pronounce import pronounce
        print(pronounce(" ".join(argv[2:])))
    elif cmd in ("run", "dry"):
        only = argv[argv.index("--only") + 1].split(",") if "--only" in argv else None
        for r in run(dry=cmd == "dry", force="--force" in argv or bool(only), only=only, src=src):
            print(json.dumps(r))
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main(sys.argv)
