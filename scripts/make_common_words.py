#!/usr/bin/env python3
"""Write the 20,000 most frequent English words, one per line, lowercase.

The name fixer never fuzzy-matches a span made only of these words, so "cloud" stays
"cloud" even when "Claude" is in your terms. Uses the wordfreq package (pip install wordfreq).

  make_common_words.py stt/common_en.txt [--n 20000]
"""
import argparse
import re

from wordfreq import top_n_list

ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("--n", type=int, default=20000)
a = ap.parse_args()
words = [w for w in top_n_list("en", a.n * 2) if re.fullmatch(r"[a-z][a-z']*", w)][: a.n]
with open(a.out, "w") as f:
    f.write("\n".join(words) + "\n")
print(f"wrote {len(words)} words to {a.out}")
