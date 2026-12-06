#!/usr/bin/env python3
"""Optional add-on: AI-reviewed correction dictionary.

Run it once or twice a day. It sends recent transcripts to two different models, asks each
for likely mis-transcriptions, and merges only the fixes both models agree on into a JSON
dictionary. The STT server reads that file (AUTO_DICT_FILE) and re-reads it when it changes:
corrections apply to every final, vocab feeds the name vote.

Each reviewer is a shell command that reads the prompt on stdin and prints text containing a
JSON object. Defaults are two local Ollama models, so it costs nothing to run:

  REVIEWER_A="ollama run qwen3:8b"  REVIEWER_B="ollama run gemma3:12b"

Any CLI works (a hosted model is usually better at this job; we ran it with two frontier models).

  review.py run --input transcripts.jsonl   # one {"text": ..., "ts": unix_seconds} per line
  review.py run --input notes/              # or a directory of .txt files (mtime = time)
  review.py run --input t.jsonl --pronounce  # then run the pronunciation learner on the same input
  review.py digest                          # last 24 h of changes; empty output = nothing new
"""
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DIR = Path(os.environ.get("DICT_DIR", Path.home() / ".config/howl"))
DICT = DIR / "auto.json"
STATE = DIR / "review-state.json"
CHANGES = DIR / "changes.jsonl"
DISPUTED = DIR / "disputed.jsonl"
REVIEWERS = {
    "a": os.environ.get("REVIEWER_A", "ollama run qwen3:8b"),
    "b": os.environ.get("REVIEWER_B", "ollama run gemma3:12b"),
}
CONTEXT = os.environ.get("SPEAKER_CONTEXT", "The speaker dictates notes and commands about software, AI tools and daily life.")
MAX_CHARS = 60000
COMMON = set()
try:
    COMMON = {w.strip().lower() for w in open("/usr/share/dict/words") if w.strip().islower()}
except OSError:
    pass

PROMPT = """You are auditing speech-to-text output. {context}

Below are recent raw transcripts. Find words or phrases the recognizer most likely got WRONG and infer what the
speaker said. Only flag a mistake when the surrounding context makes the intended word clear. Prefer recurring
errors. Do not fix grammar, filler or style. Never invent a correction for an ordinary word that fits its sentence.

Existing dictionary (do not repeat): {existing}

Return ONLY JSON, no prose:
{{"corrections":[{{"from":"exact wrong text as transcribed","to":"intended text","confidence":0.0-1.0,"example":"short quote"}}],
 "vocab":["proper nouns, product names or jargon a recognizer should be biased toward"]}}

Transcripts:
{transcripts}
"""


def load(path, default):
    try:
        return json.loads(Path(path).read_text())
    except Exception:
        return default


def read_transcripts(src, since):
    rows = []
    p = Path(src)
    if p.is_dir():
        for f in p.glob("*.txt"):
            if f.stat().st_mtime >= since:
                rows.append((f.stat().st_mtime, f.read_text(errors="ignore").strip()))
    else:
        for line in p.read_text().splitlines():
            try:
                d = json.loads(line)
                ts = float(d.get("ts") or 0)
            except (ValueError, AttributeError):
                continue
            if ts >= since:
                rows.append((ts, str(d.get("text") or "").strip()))
    rows = sorted((ts, t) for ts, t in rows if len(t.split()) >= 3)
    seen, out, total = set(), [], 0
    for ts, t in reversed(rows):  # newest first under the size cap
        if t in seen:
            continue
        if total + len(t) > MAX_CHARS:
            break
        seen.add(t)
        out.append(t)
        total += len(t) + 3
    return list(reversed(out)), (rows[-1][0] if rows else since)


def parse_json(text):
    m = re.search(r"\{.*\}", text or "", re.S)
    if not m:
        raise ValueError("no JSON in reviewer output")
    return json.loads(m.group(0))


def ask(cmd, prompt):
    r = subprocess.run(shlex.split(cmd), input=prompt, capture_output=True, text=True, timeout=900)
    if r.returncode != 0:
        raise RuntimeError(f"exit {r.returncode}: {r.stderr[-300:]}")
    return parse_json(r.stdout)


def norm(s):
    return re.sub(r"\s+", " ", str(s or "")).strip()


def merge(dictionary, a, b, corpus):
    """Keep only fixes both reviewers proposed with the same target and enough confidence."""
    have_from = {c["from"].lower() for c in dictionary["corrections"]} | {v.lower() for v in dictionary.get("vetoed", [])}
    have_vocab = {v.lower() for v in dictionary["vocab"]}
    added_c, added_v, by_model = [], [], []
    for res in (a, b):
        m = {}
        for c in res.get("corrections") or []:
            f, t = norm(c.get("from")), norm(c.get("to"))
            if f and t and f.lower() != t.lower() and len(f) <= 60:
                try:
                    conf = float(c.get("confidence") or 0)
                except (TypeError, ValueError):
                    conf = 0.0
                m[f.lower()] = (f, t, conf, norm(c.get("example"))[:160])
        by_model.append(m)
    ma, mb = by_model
    low = corpus.lower()
    for k in ma.keys() & mb.keys():
        (f, t, ca, ex), (_, t2, cb, _) = ma[k], mb[k]
        if t.lower() != t2.lower() or k in have_from or k not in low:
            continue
        if " " not in k and k in COMMON and min(ca, cb) < 0.9:
            continue  # never rewrite a real English word unless both reviewers are sure
        if min(ca, cb) < 0.6:
            continue
        dictionary["corrections"].append({"from": f, "to": t, "added": time.strftime("%Y-%m-%d"),
                                          "confidence": round((ca + cb) / 2, 2), "example": ex})
        have_from.add(k)
        added_c.append({"from": f, "to": t, "example": ex})
    va = {norm(v).lower(): norm(v) for v in a.get("vocab") or [] if norm(v)}
    vb = {norm(v).lower(): norm(v) for v in b.get("vocab") or [] if norm(v)}
    for k in va.keys() & vb.keys():
        if k in have_vocab or len(k) > 40:
            continue
        dictionary["vocab"].append(va[k])
        have_vocab.add(k)
        added_v.append(va[k])
    return added_c, added_v


def run(src):
    DIR.mkdir(parents=True, exist_ok=True)
    state = load(STATE, {})
    since = float(state.get("last_ts") or time.time() - 14 * 3600)
    texts, last_ts = read_transcripts(src, since)
    if len(texts) < 3:
        print(f"skip: {len(texts)} new transcripts")
        return
    dictionary = load(DICT, {})
    dictionary.setdefault("vocab", [])
    dictionary.setdefault("corrections", [])
    dictionary.setdefault("vetoed", [])
    existing = json.dumps({"vocab": dictionary["vocab"], "corrections": [[c["from"], c["to"]] for c in dictionary["corrections"]]})
    prompt = PROMPT.format(context=CONTEXT, existing=existing, transcripts="\n---\n".join(texts))
    results, errors = {}, {}
    with ThreadPoolExecutor(2) as ex:
        futs = {name: ex.submit(ask, cmd, prompt) for name, cmd in REVIEWERS.items()}
        for name, fut in futs.items():
            try:
                results[name] = fut.result()
            except Exception as e:
                errors[name] = str(e)[:300]
    if len(results) < 2:
        print(f"reviewer error, will retry this window next run: {errors}", file=sys.stderr)
        sys.exit(1)
    added_c, added_v = merge(dictionary, results["a"], results["b"], "\n".join(texts))
    if added_c or added_v:
        dictionary["updated"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        tmp = DICT.with_suffix(".tmp")
        tmp.write_text(json.dumps(dictionary, indent=1))
        os.replace(tmp, DICT)  # atomic: the STT server never reads a half-written file
        with open(CHANGES, "a") as f:
            f.write(json.dumps({"at": time.time(), "corrections": added_c, "vocab": added_v, "transcripts": len(texts)}) + "\n")
    with open(DISPUTED, "a") as f:  # single-model suggestions, for manual promotion
        f.write(json.dumps({"at": time.time(), "a": results["a"], "b": results["b"]}) + "\n")
    STATE.write_text(json.dumps({"last_ts": last_ts, "last_run": time.time()}))
    print(f"ok: {len(texts)} transcripts, +{len(added_c)} corrections, +{len(added_v)} vocab")


def learn_pronunciations(src):
    """Optional second step: teach the reply voice your pronunciations (needs the stack running)."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        import pronounce_learn
        added = [r for r in pronounce_learn.run(src=src) if r.get("keep")]
        print(f"pronounce: +{len(added)} entries")
    except Exception as e:  # never fail the dictionary run because the voice is down
        print(f"pronounce failed: {str(e)[:300]}", file=sys.stderr)


def digest():
    cutoff = time.time() - 24 * 3600
    cs, vs, ps, sp = [], [], [], []
    for line in (CHANGES.read_text().splitlines() if CHANGES.exists() else []):
        d = json.loads(line)
        if d["at"] >= cutoff:
            cs += d.get("corrections", [])
            vs += d.get("vocab", [])
            ps += d.get("pronunciations", [])
            sp += d.get("spelled", [])
    if not cs and not vs and not ps and not sp:
        return
    for c in cs:
        print(f"\"{c['from']}\" -> {c['to']}")
    if vs:
        print("new vocab: " + ", ".join(vs))
    for p in ps:
        print(f"voice now says {p['token']} as \"{p['say']}\" (round trip {p['before']} -> {p['after']})")
    for s_ in sp:
        print(f"spelled: {s_['term']}" + (f" (heard \"{s_['heard']}\")" if s_.get("alias") else ""))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["run", "digest"])
    ap.add_argument("--input", help="JSONL file or directory of .txt transcripts (required for run)")
    ap.add_argument("--pronounce", action="store_true", help="also run pronounce_learn.py on the same input")
    a = ap.parse_args()
    if a.cmd == "digest":
        digest()
    elif not a.input:
        ap.error("run needs --input")
    else:
        run(a.input)
        if a.pronounce:
            learn_pronunciations(a.input)
