<p align="center"><img src="docs/hero.jpg" alt="A grey wolf howls at a pale sun over green hills" width="100%"></p>

# Howl

A local speech server for Apple Silicon Macs, with an Android app for dictation and a voice assistant. English only. No account, no cloud speech API.

On the Mac, you get an HTTP and WebSocket API (there is no Mac dictation app yet). On Android, you get dictation from the side key or a DJI Mic Mini button, plus spoken answers from a chat model of your choice.

- **Two-pass recognition.** One NVIDIA model streams words while you talk; a second rewrites the turn when you stop. On 48 name-heavy sentences read by macOS voices, word errors fell from 12.8 % to 4.7 %.
- **Self-updating name correction.** Combines a plain-text name list, words you say and then spell, mishearings seen three times, and an optional twice-daily review by two models. On 557 real phone dictations, name recall rose from 82 % to 92 % (scored against ElevenLabs Scribe).
- **Pronunciation.** The reply voice learns how you say tokens like "5090". A respelling is kept only if the voice, transcribed back, says it your way.
- **Reply voice and Android app.** Gradium Phonon ("Everly") speaks answers. The app can switch one button to a chat model for an hour (a "Jarvis hour") while the other keeps dictating.

**Status:** early. I use the server daily; the public Android app is new (see [Android app](#android-app)).

<p align="center"><img src="docs/architecture.svg" alt="The Android app streams audio to the two-pass proxy on the Mac and gets live words, then the final text, which it types into the focused field. The proxy runs Nemotron for live words and Parakeet v3 for the final and fixes names. In a Jarvis hour the app sends the text to a chat model and plays the answer from the reply voice. Two learners update the name list and the pronunciation list." width="100%"></p>

## What do I need to run it?

| | Needs | Measured |
|---|---|---|
| Mac | Apple Silicon, macOS | tested on an M4 MacBook Air with 32 GB |
| Memory | 8 GB should work (untested); 16 GB if you also run the review models or a chat model | about 2.6 GB at peak for the whole stack |
| Disk | 2 GB for the stack, plus about 0.35 GB for the Homebrew tools | 1.6 GB |
| Phone | Android 10 or newer (optional) | installed and streamed on Android 17 |

Details are in [Measured results](#measured-results). The optional review models are extra: `qwen3:8b` alone is 5.2 GB on disk.

## Quick start

You need [Homebrew](https://brew.sh).

```sh
brew install node python ffmpeg ollama
brew services start ollama
git clone https://github.com/jtc268/howl && cd howl
scripts/setup.sh    # runtime, models, voice, deps (safe to re-run)
scripts/start.sh    # starts the stack; Ctrl-C stops it
```

`setup.sh` downloads the NeMo-Speech.cpp Metal runtime from NVIDIA's GitHub release and checks its SHA-256. It pulls both speech models (Q8 GGUF, about 0.7 GB each), runs `ollama pull phonon`, installs the one Node dependency, and builds a 20,000-word common-English list in a local Python venv. Expect about 1.5 GB of downloads. Re-runs take seconds.

Try it in a second terminal:

```sh
# Live speech-to-text from a test clip
say -o /tmp/t.wav --data-format=LEI16@16000 "Ask Codex to check the Parakeet logs. Then email Mbeki, M B E K I."
node stt/examples/stream-wav.mjs /tmp/t.wav

# Whole file
curl -F file=@/tmp/t.wav http://127.0.0.1:18770/v1/audio/transcriptions

# Reply voice
curl -d '{"text":"Your build finished."}' http://127.0.0.1:18780/v1/speak -o reply.mp3 && afplay reply.mp3
```

Output from the first command on a fresh checkout:

```
first pass (Nemotron): Ask Codex to check the parakeet logs, then email Mbeki MBEKI
final (parakeet @ local): Ask Codex to check the Parakeet logs, then email Mbeki.
final arrived 201 ms after the last audio chunk
```

The spelled letters are gone from the final, and `stt/terms.txt` gains a `!Mbeki` line the first time, so later uses of "Mbeki" are protected without spelling. In another run, Parakeet heard "Mbecki"; the output still said "Mbeki", and `Mbeki <- mbecki` was added as a known mishearing. Spelling does not always land: with "Okafor, O K A F O R", Parakeet joined the letters into one word ("OKAFOR"), so nothing changed.

Put your own names in `stt/terms.txt`. The server reloads it within 2 seconds of a save.

## How it works

### Two-pass recognition (`stt/server.mjs`)

Nemotron streaming is fast and returns live words, but makes more mistakes. Parakeet TDT v3 is more accurate, but NeMo-Speech.cpp cannot stream it. The proxy uses both:

1. Audio streams to Nemotron as it arrives, and its live words go straight back to the app.
2. The proxy buffers the turn's audio. When you stop talking, it sends that audio to Parakeet.
3. Parakeet's text replaces the final only if it is non-empty and arrives within 1.5 s. Otherwise Nemotron's text goes out unchanged.
4. Turns longer than 15 s are decoded in chunks at quiet points while you are still talking, so the wait after you stop covers only the tail.
5. If Nemotron's connection drops after you stop, you still get the Parakeet text.

### Name correction (`stt/`)

Parakeet in NeMo-Speech.cpp has no word boosting: its `speech_contexts` option gave byte-identical output on 48 test clips. Howl fixes words after decoding instead, safest layer first:

1. **Say-then-spell** (`spell.mjs`). Say a word, then spell it: "Mbeki, M B E K I". The final keeps only "Mbeki", protects it from later layers, and adds `!Mbeki` to `terms.txt` at once. Saying "Mbeki, spelled M-B-E-K-I" keeps the spelling in the text. This requires Parakeet to output the letters separately. Stutters ("I I I"), codes next to numbers, and plain acronyms are left alone.
2. **Reviewed corrections** (`dictionary/review.py`, optional). Two different models read recent transcripts and suggest fixes. Only fixes both agree on are kept; a single common English word needs 0.9 confidence from both. The server reloads the result when it changes.
3. **"Ask" openings** (`ask.mjs`). "As Gemini, ..." becomes "Ask Gemini, ..." for names marked `@` in `terms.txt`.
4. **Name list** (`vocab.mjs`). Applies known mishearings (`Codex <- codecs`), spacing and case ("open claw" to OpenClaw), spelled-out digits, and a sound-alike and spelling match on 1 to 3 word spans. A span made only of the 20,000 most common English words is never guessed, so "cloud" stays "cloud".
5. **Name vote.** If Nemotron heard a listed name that Parakeet missed, the closest-spelled Parakeet word (at most 40 % different) becomes that name.

The name list also grows on its own. When Nemotron hears a listed name that the final misses, the closest-sounding span in the final is counted; on the third sighting, it is added to `terms.txt` under `# learned`. That counter stores short spans and counts, not sentences. If any layer errors or returns an empty result, the original text is returned unchanged.

**Where review input comes from.** The server keeps no transcripts by default. Start it with `TRANSCRIPTS_FILE=~/.config/howl/transcripts.jsonl` to append finals there, or pass any JSONL file of `{"text": ...}` lines. `scripts/launchd/dev.howl.dictionary-review.plist` runs the review at 11:00 and 23:00. The default reviewers are two local Ollama models (`ollama pull qwen3:8b gemma3:12b`); any two CLIs that read a prompt on stdin work.

### Pronunciation (`dictionary/pronounce_learn.py`, `tts/pronounce.py`)

Text-to-speech voices guess at tokens like "5090", "GB300", or product names. Howl learns how you say them:

1. **Mine.** Your dictations contain both the written token ("5090") and, when the recognizer did not turn it into digits, the words you said ("fifty ninety"). Frequent pairs become candidates. A bare number counts only when it appears next to the same words as the token.
2. **Seed.** `dictionary/pronounce_seeds.json` lists tokens you want checked, with respellings to try.
3. **Round trip.** The reply voice speaks each candidate in 4 short sentences, and local Parakeet transcribes them (Nemotron settles digit cases). A candidate must score at least 0.75, clearly beat the raw token, and then win a second round of 4 sentences.
4. **Apply.** The TTS server rewrites tokens just before speaking. Display text is never changed. A missing or broken lexicon changes nothing.

`python3 dictionary/review.py run --input transcripts.jsonl --pronounce` runs both learners. `review.py digest` prints the last 24 hours of changes.

### Reply voice (`tts/server.py`)

Phonon runs in Ollama on the Mac's GPU using the "Everly" voice. Once warm, "Your build finished." took 0.11 to 0.21 s from request to complete MP3 on the Air. The server strips Markdown and raw URLs, applies your pronunciations, and returns MP3. If Phonon fails, the built-in macOS voice reads the text instead so the request still gets audio. ElevenLabs can sit between the two if you set a key.

## Android app

In `android/`, about 1,100 lines of Kotlin (Android only). It turns the phone into a dictation remote for your Mac.

- **Side key.** Set Howl as the digital assistant; long-press the side key to start dictation and press again to stop.
- **DJI Mic Mini.** With the USB-C receiver plugged into the phone, the mic's button starts and stops dictation, and the receiver acts as the microphone.
- **Typing.** An accessibility service inserts the final text at the cursor in the focused field. With no text field focused, the text goes to the clipboard.
- **Jarvis hour, per button.** Say "start Jarvis for two hours" with one button. Until the timer ends, speech from that button goes to a chat model (any OpenAI-style endpoint; local Ollama works) and the reply voice speaks the answer. The other button keeps dictating. "Jarvis off" ends it.

Build with `cd android && ./gradlew assembleDebug` (needs JDK 17 and the Android SDK). Phone setup is in [android/README.md](android/README.md).

**Tested so far:** on a Pixel running Android 17, this build installed, opened, streamed microphone audio to the Mac over the network with a key, and received the two-pass final 263 ms after stopping. The side key, the DJI receiver, and the spoken Jarvis answer have not been tested with this build yet.

## Measured results

These come from my own setup on an M4 MacBook Air and a MacBook Pro, December 3 to 6, 2026. They are not a general benchmark.

**Two-pass versus streaming alone**, replayed in real time through the live path:

| Set | Nemotron only | Two-pass final |
|---|---|---|
| 48 synthetic sentences (7 macOS voices), exact reference text, heavy on names | 12.8 % WER, names 37/58 | **4.7 % WER, names 50/58** |
| 210 real recordings made at a distance from the mic (reference: ElevenLabs Scribe) | 43.1 % WER, 31 empty | **29.7 % WER, 4 empty** |

The far-field WER is agreement with Scribe, not hand-checked text.

**Speed.** Two numbers, measured differently:

| Setup | What is timed | Result |
|---|---|---|
| Two Macs (Parakeet on a MacBook Pro, Air as backup) | extra wait the second pass adds after Nemotron's own final | median 24 ms (sentences), 78 ms (far-field); 95th percentile 175 and 465 ms |
| One Air running everything (the default) | last audio chunk sent to final text received | 249 ms for a 5 s clip, 347 ms for an 88 s clip |

**Name correction on 557 real phone dictations** (108 minutes, recorded October 8 to November 30 while I still used ElevenLabs, so Scribe's transcript is the reference):

| | Two-pass only | Two-pass + name correction |
|---|---|---|
| Name recall, all clips | 81.9 % (465/568) | **92.3 % (524/568)** |
| Name recall, clips from November 10 to 30 | 82.0 % | **91.9 %** |
| "Codex" | 33/41 | **40/41** |

The name list was built before November 10, so the second row checks clips it had not seen. Overall WER against Scribe moved from 11.6 % to 11.2 %, which is within noise. The fixer costs 1.3 ms median and 4.3 ms at the 95th percentile per turn.

**Pronunciation learner**, run from a fresh checkout (4 sentences per round, 2 rounds for a kept entry):

| Token | Raw token | Respelling | Result |
|---|---|---|---|
| 5090 | heard as "five thousand ninety" in 8 of 8 | "fifty ninety" heard right in 8 of 8 | kept |
| Codex | heard as "codecs" in 3 of 4 | "Kodex" scored 0.62 against 0.25 | rejected, under the 0.75 bar |

**Memory and disk**, measured from a fresh checkout on December 6, 2026 (`setup.sh`, `start.sh`, then an 88-second dictation through the live path). Peak memory per process (macOS `footprint`): Nemotron 219 MB, Parakeet 219 MB, STT proxy 67 MB, TTS server 19 MB, Ollama's Phonon runner 673 MB (203 MB once warm), and Ollama itself 18 MB. On top of that, macOS maps the two speech models (1.41 GB) from disk while they run. Disk: speech models 1.41 GB, voice 0.11 GB, runtime and Python venv 0.1 GB. Homebrew's `node`, `python`, `ffmpeg`, and `ollama` add about 340 MB plus their dependencies.

**Caveats**

- The synthetic sentences check names and dictation, not accent or mic quality.
- With name correction, wrongly inserted names rose from 17 to 33. Most of the new ones are places where Scribe (the reference) was wrong; about 3 are real mistakes by the fixer.
- 120 control clips with no names got slightly worse: 14.54 % to 14.60 % WER, with 2 clips changed (one right, one wrong).
- Some names stay hard. "ChatGPT" was still 14 of 19, mostly acoustic garbles, and Parakeet decoded 2 clips as Russian.
- All name results come from one speaker's vocabulary. Your gain depends on your list and your voice.

## Use it from your own app

**Live dictation:** open a WebSocket to `ws://127.0.0.1:18770/v1/audio/transcriptions/realtime` and send raw 16 kHz mono 16-bit PCM as binary frames. Send `{"type":"input_audio_buffer.commit"}` when the user stops. Live words arrive as `...transcription.delta`. The final `...transcription.completed` event carries the two-pass `transcript` and a `two_pass` receipt (`source`, `first_pass`, `second_pass`, `wait_ms`); `input_audio_buffer.committed` follows the last final. To add names for one session, send `{"type":"session.update","session":{"speech_contexts":[{"phrases":["Name1","Name2"]}]}}`. The proxy uses these phrases in the name vote; Parakeet itself ignores them.

**Files:** `POST /v1/audio/transcriptions` with a multipart `file` (OpenAI style). The response `text` and `segments[].text` have names fixed, and the `X-Vocab-Fixes` header counts the fixes.

**Voice:** `POST /v1/speak` with `{"text": "..."}`, or `POST /v1/audio/speech` with `{"input": "..."}`. Returns MP3, with `X-Voice-Engine` indicating which engine spoke.

By default, everything binds to `127.0.0.1`. To reach it from a phone, start it with a key:

```sh
export VOICE_STACK_KEY=$(openssl rand -hex 24)
LISTEN_HOST=0.0.0.0 scripts/start.sh
```

Only the STT proxy and TTS server listen on the network; the model nodes stay on `127.0.0.1`. Every request then requires `Authorization: Bearer <key>`, or the server returns 401. Traffic is plain HTTP, so use a trusted network or a VPN.

## Configuration

| Variable | Default | Used by |
|---|---|---|
| `VOICE_STACK_KEY` | unset (no auth, localhost only) | all |
| `LISTEN_HOST` | `127.0.0.1` | start.sh (STT proxy and TTS only; needs a key) |
| `NEMOTRON_PORT`, `PARAKEET_PORT`, `STT_PORT`, `TTS_PORT` | 18766, 18768, 18770, 18780 | start.sh |
| `DICT_DIR` | `~/.config/howl` | reviewed corrections, pronunciations, change log |
| `TRANSCRIPTS_FILE` | unset (nothing kept) | STT (appends finals for the review) |
| `PARAKEET_NODES` | `local=http://127.0.0.1:18768` | STT |
| `FINAL_TIMEOUT_MS` | 1500 | STT |
| `TERMS_FILE` / `COMMON_WORDS_FILE` | `stt/terms.txt` / `stt/common_en.txt` | STT |
| `VOCAB=0`, `VOCAB_LEARN=0`, `VOCAB_VOTE=0`, `SPELL=0` | on | STT (turn off name list, learner, vote, say-then-spell) |
| `AUTO_DICT_FILE` | `$DICT_DIR/auto.json` | STT (reviewed corrections) |
| `FALLBACK_AUDIO_DIR` | unset | STT (keeps audio of turns where Parakeet missed the deadline) |
| `PRONOUNCE_FILE` | `$DICT_DIR/pronounce.json` | TTS |
| `PHONON_VOICE`, `PHONON_MODEL`, `OLLAMA_URL` | Everly, phonon, `http://127.0.0.1:11434` | TTS |
| `REVIEWER_A`, `REVIEWER_B` | `ollama run qwen3:8b`, `ollama run gemma3:12b` | review |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` | unset | TTS (optional fallback) |
| `MAC_VOICE` | Samantha | TTS |

**Tests:** `cd stt && npm test`, `cd dictionary && python3 -m unittest`, `cd android && ./gradlew testDebugUnitTest`. None need the models.

**Where things live.** Code, runtime, and Python venv: the repo folder. Models: `~/Library/Caches/NeMoSpeech` and Ollama's model store. Your names: `stt/terms.txt`. Learned corrections and pronunciations: `~/.config/howl`. Logs: `logs/` (timings and counts, no text). To uninstall, delete those, run `ollama rm phonon`, and remove the launchd plist if you installed it.

## Optional add-ons

**A second Mac for Parakeet.** I run Parakeet on a MacBook Pro first, and the Air answers if the Pro is slow. Start a Parakeet node on the other Mac, reach it over SSH port forwarding or your private network, and list both:

```sh
PARAKEET_NODES="pro=http://127.0.0.1:28768,local=http://127.0.0.1:18768" scripts/start.sh
```

The proxy queries the first node. If no answer arrives within 250 ms plus 15 ms per second of audio, it queries the next node too. A node that errors or loses the race sits out for 10 s.

**ElevenLabs as a middle fallback voice.** Set `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID`. After a 401, 402, or 429, it is skipped for an hour. Without the key, it is never called.

## What is not here

This is a cleaned extract of my daily setup. Left out: health-check failover between Macs, speaker diarization for long recordings, my own servers and LaunchAgents, benchmark harnesses that use private audio, and the parts of my Android build that depend on them. That build also reads the DJI mic's direct Bluetooth audio, which needs DJI's proprietary decoder, so the public app uses the USB-C receiver instead. No audio, transcripts, or personal vocabulary are included.

## Credits and licenses

| Component | Source | License |
|---|---|---|
| NeMo-Speech.cpp runtime | [NVIDIA/NeMo-Speech.cpp](https://github.com/NVIDIA/NeMo-Speech.cpp) | Apache 2.0 |
| Nemotron speech streaming EN 0.6B | [nvidia/nemotron-speech-streaming-en-0.6b](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b) | NVIDIA Open Model License |
| Parakeet TDT 0.6B v3 | [nvidia/parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) | CC BY 4.0 |
| Phonon TTS | [Gradium](https://huggingface.co/gradium) via [Ollama](https://ollama.com/library/phonon) | `phonon:latest` (the tag used here) declares Apache 2.0 in `ollama show phonon --license`. Gradium's 40M checkpoints are CC BY-NC 4.0, noncommercial only. Check the license of the tag you pull. |
| Ollama | [ollama/ollama](https://github.com/ollama/ollama) | MIT |
| ws (Node WebSocket) | [websockets/ws](https://github.com/websockets/ws) | MIT |
| OkHttp (Android) | [square/okhttp](https://github.com/square/okhttp) | Apache 2.0 |
| wordfreq (common-word list, generated at setup) | [rspeer/wordfreq](https://github.com/rspeer/wordfreq) | Apache 2.0 code, CC BY-SA 4.0 data |

The models are downloaded from their publishers at setup time; none are redistributed here. The code is MIT licensed (see `LICENSE`). Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).
