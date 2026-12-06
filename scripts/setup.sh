#!/bin/sh
# One-time setup on an Apple Silicon Mac. Safe to re-run.
#   - NeMo-Speech.cpp runtime (Metal build), checksum-verified, into ./.runtime
#   - Nemotron streaming (live words) and Parakeet TDT v3 (finals), Q8 GGUF, ~0.7 GB each
#   - Gradium Phonon voice through Ollama
#   - Node deps for the STT proxy, a starter terms.txt, and the common-word list
set -eu
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
NEMO_VERSION="${NEMO_VERSION:-0.3.1}"
PKG="nemo-speech-${NEMO_VERSION}-macos-aarch64-metal"
URL="https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v${NEMO_VERSION}/${PKG}.tar.gz"

[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "This setup targets Apple Silicon macOS."; exit 1; }
for tool in curl node npm python3 ffmpeg ollama; do
  command -v "$tool" >/dev/null || { echo "Missing $tool. Install it first (brew install node python ffmpeg ollama)."; exit 1; }
done

echo "1/5 NeMo-Speech.cpp ${NEMO_VERSION}"
mkdir -p .runtime
if [ ! -x ".runtime/${PKG}/bin/nemo-speech" ]; then
  curl -fL --progress-bar -o ".runtime/${PKG}.tar.gz" "$URL"
  want="$(curl -fsL "${URL}.sha256" | awk '{print $1}')"
  have="$(shasum -a 256 ".runtime/${PKG}.tar.gz" | awk '{print $1}')"
  [ -n "$want" ] && [ "$want" = "$have" ] || { echo "Checksum mismatch for ${PKG}.tar.gz"; exit 1; }
  tar -xzf ".runtime/${PKG}.tar.gz" -C .runtime
  rm ".runtime/${PKG}.tar.gz"
fi
NEMO="${ROOT}/.runtime/${PKG}/bin/nemo-speech"
[ -x "$NEMO" ] || NEMO="$(find "${ROOT}/.runtime" -path '*/bin/nemo-speech' -type f | head -1)"
"$NEMO" --version

echo "2/5 Speech models (cached under ~/Library/Caches/NeMoSpeech)"
"$NEMO" pull nemotron-en
"$NEMO" pull parakeet-tdt

echo "3/5 Phonon voice"
ollama pull phonon
ollama show phonon --license | head -3

echo "4/5 STT proxy"
(cd stt && npm install --no-fund --no-audit)
[ -f stt/terms.txt ] || cp stt/terms.example.txt stt/terms.txt

echo "5/5 Common-word list (guards the fuzzy name matcher)"
if [ ! -s stt/common_en.txt ]; then
  python3 -m venv .venv
  .venv/bin/pip install --quiet wordfreq
  .venv/bin/python scripts/make_common_words.py stt/common_en.txt
fi

echo "Done. Start everything with: scripts/start.sh"
