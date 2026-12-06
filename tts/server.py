#!/usr/bin/env python3
"""Local reply voice: text in, audio out.

Default engine: Gradium Phonon through a local Ollama (voice "Everly").
Optional add-on: ElevenLabs, used only if ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are set.
Floor: the built-in macOS voice (`say`), so a request still gets audio when everything else fails.

  POST /v1/speak         {"text": "..."}                 -> audio/mpeg (or audio/wav without ffmpeg)
  POST /v1/audio/speech  {"input": "...", "voice": ...}  -> same, OpenAI-style field names
  GET  /health

The response header X-Voice-Engine says which engine spoke. Standard library only.
"""
import hmac
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pronounce import pronounce  # noqa: E402  learned pronunciations; a missing lexicon changes nothing

OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
PHONON_MODEL = os.environ.get("PHONON_MODEL", "phonon")
PHONON_VOICE = os.environ.get("PHONON_VOICE", "Everly")
MAC_VOICE = os.environ.get("MAC_VOICE", "Samantha")
ELEVEN_KEY = os.environ.get("ELEVENLABS_API_KEY", "")
ELEVEN_VOICE = os.environ.get("ELEVENLABS_VOICE_ID", "")
ELEVEN_MODEL = os.environ.get("ELEVENLABS_MODEL", "eleven_multilingual_v2")
API_KEY = os.environ.get("VOICE_STACK_KEY", "")
FFMPEG = shutil.which("ffmpeg")
MAX_CHARS = 2000

_LINK = re.compile(r"\[([^\]\n]+)\]\((?:https?://)[^)\s]+\)|<?(?:https?://|www\.)[^\s<>]+>?", re.I)
_MARKS = re.compile(r"(^|\s)[#>*_`~]+|[*_`~]+(?=\s|$)")


def for_speech(text):
    """Drop what reads badly aloud: Markdown marks and raw URLs (link labels are kept)."""
    text = _LINK.sub(lambda m: m.group(1) or "", text)
    text = _MARKS.sub(r"\1", text)
    text = pronounce(" ".join(text.split()))
    return re.sub(r"\s+([,.!?;:])", r"\1", text) or "The details are in the text reply."


def to_mp3(audio, fmt):
    if not FFMPEG:
        return audio, "audio/wav" if fmt == "wav" else "audio/aiff"
    out = subprocess.run([FFMPEG, "-loglevel", "error", "-f", fmt, "-i", "pipe:0", "-codec:a", "libmp3lame",
                          "-b:a", "64k", "-f", "mp3", "pipe:1"], input=audio, capture_output=True, check=True, timeout=30)
    return out.stdout, "audio/mpeg"


def phonon(text):
    """Gradium Phonon through Ollama's speech endpoint. Runs on the Mac's GPU, no account needed."""
    body = json.dumps({"model": PHONON_MODEL, "input": text, "voice": PHONON_VOICE,
                       "response_format": "wav", "keep_alive": -1}).encode()
    req = urllib.request.Request(f"{OLLAMA}/v1/audio/speech", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=40) as r:
        wav = r.read(40_000_001)
    if len(wav) < 1000:
        raise ValueError("empty audio")
    return to_mp3(wav, "wav")


_eleven_skip_until = 0.0


def elevenlabs(text):
    req = urllib.request.Request(
        f"https://api.elevenlabs.io/v1/text-to-speech/{ELEVEN_VOICE}?output_format=mp3_44100_128",
        data=json.dumps({"text": text, "model_id": ELEVEN_MODEL}).encode(),
        headers={"xi-api-key": ELEVEN_KEY, "Content-Type": "application/json", "Accept": "audio/mpeg"}, method="POST")
    with urllib.request.urlopen(req, timeout=25) as r:
        data = r.read(8_000_001)
    if not 100 < len(data) <= 8_000_000:
        raise ValueError("bad audio size")
    return data, "audio/mpeg"


def mac_say(text):
    """Offline floor: always available on macOS."""
    with tempfile.TemporaryDirectory() as d:
        aiff = os.path.join(d, "v.aiff")
        subprocess.run(["/usr/bin/say", "-v", MAC_VOICE, "-r", "185", "-o", aiff, "--", text], check=True, timeout=30)
        with open(aiff, "rb") as f:
            return to_mp3(f.read(), "aiff")


def speak(text):
    global _eleven_skip_until
    try:
        return (*phonon(text), "phonon")
    except Exception as e:
        logging.warning("phonon failed: %s", type(e).__name__)
    if ELEVEN_KEY and ELEVEN_VOICE and time.time() >= _eleven_skip_until:
        try:
            return (*elevenlabs(text), "elevenlabs")
        except urllib.error.HTTPError as e:
            if e.code in (401, 402, 429):  # quota or billing errors last hours; stop paying their latency
                _eleven_skip_until = time.time() + 3600
            logging.warning("elevenlabs failed: HTTP %s", e.code)
        except Exception as e:
            logging.warning("elevenlabs failed: %s", type(e).__name__)
    return (*mac_say(text), "macos-say")


class Handler(BaseHTTPRequestHandler):
    server_version = "local-voice-tts/0.1"

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        if not API_KEY:
            return True
        return hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {API_KEY}")

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "engines": ["phonon"] + (["elevenlabs"] if ELEVEN_KEY else []) + ["macos-say"]})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path not in ("/v1/speak", "/v1/audio/speech"):
            return self._json(404, {"error": "not found"})
        if not self._authorized():
            return self._json(401, {"error": "unauthorized"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 1 <= size <= 16000:
                raise ValueError
            payload = json.loads(self.rfile.read(size))
            text = payload.get("text") or payload.get("input")
            if not isinstance(text, str) or not 1 <= len(text.strip()) <= MAX_CHARS:
                raise ValueError
        except (ValueError, TypeError, AttributeError):
            return self._json(400, {"error": f"send JSON with 1 to {MAX_CHARS} characters of text"})
        started = time.time()
        try:
            audio, ctype, engine = speak(for_speech(text))
        except Exception as e:
            logging.error("all engines failed: %s", type(e).__name__)
            return self._json(502, {"error": "voice unavailable"})
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(audio)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Voice-Engine", engine)
        self.end_headers()
        self.wfile.write(audio)
        logging.info("spoke %d chars with %s in %.0f ms", len(text), engine, (time.time() - started) * 1000)

    def log_message(self, *args):
        pass  # one log line per request comes from do_POST


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "18780"))
    logging.info("tts listening on %s:%d (phonon voice %s, elevenlabs %s)", host, port, PHONON_VOICE,
                 "on" if ELEVEN_KEY and ELEVEN_VOICE else "off")
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
