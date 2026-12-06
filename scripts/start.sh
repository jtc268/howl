#!/bin/sh
# Start the default stack in the foreground on one Mac. Ctrl-C stops all of it.
#   :18766  Nemotron streaming node   (live words)
#   :18768  Parakeet TDT v3 node      (finals and batch)
#   :18770  two-pass STT proxy        (point your app here)
#   :18780  TTS                       (Phonon via Ollama on :11434)
# Ports: NEMOTRON_PORT, PARAKEET_PORT, STT_PORT, TTS_PORT. Second Mac: PARAKEET_NODES (see README).
# Optional: export VOICE_STACK_KEY=... to require "Authorization: Bearer <key>" on every service.
# Phone app: LISTEN_HOST=0.0.0.0 exposes only the STT proxy and the TTS server to your network.
#   It refuses to start without VOICE_STACK_KEY. The model nodes always stay on 127.0.0.1.
set -eu
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
NEMO="$(find "${ROOT}/.runtime" -path '*/bin/nemo-speech' -type f | head -1)"
[ -x "$NEMO" ] || { echo "Run scripts/setup.sh first."; exit 1; }
mkdir -p logs
# Self-improving vocabulary lives here: auto.json (AI review), pronounce.json (voice), changes.jsonl (digest).
DICT_DIR="${DICT_DIR:-$HOME/.config/howl}"; mkdir -p "$DICT_DIR"; export DICT_DIR
LISTEN_HOST="${LISTEN_HOST:-127.0.0.1}"
if [ "$LISTEN_HOST" != 127.0.0.1 ] && [ -z "${VOICE_STACK_KEY:-}" ]; then
  echo "LISTEN_HOST=$LISTEN_HOST needs a key: export VOICE_STACK_KEY=\$(openssl rand -hex 24)"; exit 1
fi
NEMOTRON_PORT="${NEMOTRON_PORT:-18766}"; PARAKEET_PORT="${PARAKEET_PORT:-18768}"
STT_PORT="${STT_PORT:-18770}"; TTS_PORT="${TTS_PORT:-18780}"

# nemo-speech reads its bearer key from this variable, which keeps it out of `ps` output.
[ -n "${VOICE_STACK_KEY:-}" ] && export NEMO_SPEECH_HTTP_API_KEY="$VOICE_STACK_KEY"

node_args="--device metal --host 127.0.0.1 --threads 4 --no-ui --asr.batching.enabled=false --asr.batching.state_arena_slots=1"
pids=""
stop() { [ -n "$pids" ] && kill $pids 2>/dev/null; wait 2>/dev/null; exit 0; }
trap stop INT TERM

# shellcheck disable=SC2086
"$NEMO" serve --asr-model nemotron-en --port "$NEMOTRON_PORT" $node_args > logs/nemotron.log 2>&1 & pids="$pids $!"
# shellcheck disable=SC2086
"$NEMO" serve --asr-model parakeet-tdt --port "$PARAKEET_PORT" $node_args > logs/parakeet.log 2>&1 & pids="$pids $!"
(cd stt && HOST="$LISTEN_HOST" PORT="$STT_PORT" AUTO_DICT_FILE="${AUTO_DICT_FILE:-$DICT_DIR/auto.json}" \
  SPELL_CHANGES_FILE="${SPELL_CHANGES_FILE:-$DICT_DIR/changes.jsonl}" NEMOTRON_URL="ws://127.0.0.1:${NEMOTRON_PORT}/v1/audio/transcriptions/realtime" \
  PARAKEET_NODES="${PARAKEET_NODES:-local=http://127.0.0.1:${PARAKEET_PORT}}" exec node server.mjs) > logs/stt.log 2>&1 & pids="$pids $!"
HOST="$LISTEN_HOST" PORT="$TTS_PORT" PRONOUNCE_FILE="${PRONOUNCE_FILE:-$DICT_DIR/pronounce.json}" python3 -I tts/server.py > logs/tts.log 2>&1 & pids="$pids $!"

printf 'Waiting for the speech models to load'
for _ in $(seq 1 90); do
  if curl -fs http://127.0.0.1:${STT_PORT}/ready >/dev/null 2>&1; then break; fi
  printf '.'; sleep 1
done
echo
curl -fs http://127.0.0.1:${STT_PORT}/ready >/dev/null && echo "STT ready on ws://127.0.0.1:${STT_PORT}/v1/audio/transcriptions/realtime" \
  || echo "STT not ready yet; see logs/nemotron.log and logs/stt.log"
auth=""; [ -n "${VOICE_STACK_KEY:-}" ] && auth="Authorization: Bearer ${VOICE_STACK_KEY}"
# One short request loads the Phonon voice so the first real reply is fast.
if curl -fs -o /dev/null -H "$auth" -H 'Content-Type: application/json' -d '{"text":"Ready."}' "http://127.0.0.1:${TTS_PORT}/v1/speak"; then
  echo "TTS ready on http://127.0.0.1:${TTS_PORT}/v1/speak"
else echo "TTS not ready; see logs/tts.log"; fi
echo "Logs in ./logs. Ctrl-C to stop."
wait
