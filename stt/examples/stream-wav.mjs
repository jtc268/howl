// Stream a 16 kHz mono 16-bit WAV to the two-pass server at real-time pace and print what comes back.
//   node examples/stream-wav.mjs clip.wav [ws://127.0.0.1:18770]
// Make a test clip on a Mac:
//   say -o /tmp/t.wav --data-format=LEI16@16000 "Ask Codex to check the Tailscale logs"
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';

const [file, base = 'ws://127.0.0.1:18770'] = process.argv.slice(2);
if (!file) { console.error('usage: node examples/stream-wav.mjs clip.wav [ws://host:port]'); process.exit(2); }
const wav = readFileSync(file);
// Walk the RIFF chunks: macOS `say` and many editors put extra chunks before "data".
let fmt = null, pcm = null;
for (let at = 12; at + 8 <= wav.length;) {
  const id = wav.toString('ascii', at, at + 4), size = wav.readUInt32LE(at + 4);
  if (id === 'fmt ') fmt = { channels: wav.readUInt16LE(at + 10), rate: wav.readUInt32LE(at + 12), bits: wav.readUInt16LE(at + 22) };
  if (id === 'data') { pcm = wav.subarray(at + 8, at + 8 + size); break; }
  at += 8 + size + (size % 2);
}
if (!fmt || !pcm || fmt.rate !== 16000 || fmt.channels !== 1 || fmt.bits !== 16) {
  console.error('need 16 kHz mono 16-bit PCM WAV'); process.exit(2);
}
const key = process.env.VOICE_STACK_KEY;
const ws = new WebSocket(`${base}/v1/audio/transcriptions/realtime`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let endAt = 0;
let live = '';

ws.on('message', raw => {
  const e = JSON.parse(raw.toString());
  if (e.type?.endsWith('transcription.delta')) { live += e.delta ?? ''; process.stdout.write(`\rlive: ${live.slice(-70)}`); }
  if (e.type?.endsWith('transcription.completed')) live = '';
  if (e.type?.endsWith('transcription.completed')) {
    const t = e.two_pass || {};
    console.log(`\nfirst pass (Nemotron): ${t.first_pass ?? ''}`);
    console.log(`final (${t.source ?? 'nemotron'}${t.node ? ' @ ' + t.node : ''}): ${e.transcript}`);
    console.log(`final arrived ${Date.now() - endAt} ms after the last audio chunk`);
  }
  if (e.type === 'input_audio_buffer.committed' || e.type === 'error') {
    if (e.type === 'error') console.error('\nerror:', e.error?.message);
    ws.close();
  }
});
ws.on('open', async () => {
  ws.send(JSON.stringify({ type: 'session.update', session: { sample_rate: 16000 } }));
  const chunk = 2560; // 80 ms
  const t0 = Date.now();
  for (let i = 0; i < pcm.length; i += chunk) {
    ws.send(pcm.subarray(i, i + chunk));
    await sleep(Math.max(0, t0 + ((i + chunk) / 32000) * 1000 - Date.now()));
  }
  endAt = Date.now();
  ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
});
ws.on('error', e => { console.error(e.message); process.exit(1); });
