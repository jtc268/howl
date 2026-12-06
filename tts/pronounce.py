"""Pronunciation lexicon for the reply voice.

Rewrites tokens in text headed to TTS so the voice says them the way you do
("5090" -> "fifty ninety", "GB300" -> "G B three hundred"). Display text is never
touched. Entries are learned and round-trip-verified by dictionary/pronounce_learn.py
into ~/.config/howl/pronounce.json (override with PRONOUNCE_FILE).

Contract: cheap (one stat per call, one compiled regex) and fail-open: any problem
with the lexicon returns the text unchanged.
"""
import json
import os
import re
from pathlib import Path

LEXICON = Path(os.environ.get("PRONOUNCE_FILE", str(Path.home() / ".config/howl/pronounce.json")))
_cache = {"key": None, "rx": None, "say": {}}


def _compile(entries):
    say, folded, exact = {}, [], []
    for e in entries:
        tok, out = str(e.get("token") or "").strip(), str(e.get("say") or "").strip()
        if not tok or not out or len(tok) > 40 or len(out) > 80 or tok.lower() == out.lower():
            continue
        # Tokens with digits ("RTX5090", "GB300") match any case; plain words ("Howl")
        # only match as written, so the ordinary verb "howl" is left alone.
        if any(c.isdigit() for c in tok) or e.get("anycase"):
            say[tok.lower()] = out
            folded.append(tok)
        else:
            say[tok] = out
            exact.append(tok)
    # Never let an output re-trigger another entry: keeps the rewrite idempotent.
    keys = [k for k in folded + exact]
    bad = {k for k in keys for o in say.values() if re.search(r"(?<!\w)" + re.escape(k) + r"(?!\w)", o, re.I)}
    folded = [k for k in folded if k not in bad]
    exact = [k for k in exact if k not in bad]
    alts = []
    if folded:
        alts.append("(?i:" + "|".join(re.escape(k) for k in sorted(folded, key=len, reverse=True)) + ")")
    if exact:
        alts.append("|".join(re.escape(k) for k in sorted(exact, key=len, reverse=True)))
    if not alts:
        return None, {}
    # Not inside money, decimals, paths, handles' middles or longer words; optional plural "s".
    rx = re.compile(r"(?<![\w$€£.@/\\-])(" + "|".join(alts) + r")(s?)(?![\w%]|[.,]\d)")
    return rx, say


def _load():
    st = LEXICON.stat()
    key = (st.st_mtime_ns, st.st_size)
    if key != _cache["key"]:
        data = json.loads(LEXICON.read_text())
        rx, say = _compile(data.get("entries") or [])
        _cache.update(key=key, rx=rx, say=say)
    return _cache["rx"], _cache["say"]


def _plural(word):
    return word[:-1] + "ies" if word.endswith("y") and not word.endswith(("ay", "ey", "oy", "uy")) else word + "s"


def pronounce(text):
    """Return text with the learned pronunciations applied; unchanged on any error."""
    try:
        if not text:
            return text
        rx, say = _load()
        if rx is None:
            return text

        def repl(m):
            tok, s = m.group(1), m.group(2)
            out = say.get(tok) or say.get(tok.lower())
            if out is None:
                return m.group(0)
            return _plural(out) if s else out

        return rx.sub(repl, text)
    except Exception:
        return text
