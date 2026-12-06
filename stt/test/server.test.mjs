import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createShim, createRefiner, chooseFinal, quietest, STREAM } from '../server.mjs';

const KEY = 'test-key';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Fake Nemotron: emits a delta per audio frame; on commit emits completed + committed.
function fakeNemotron({ transcript = 'nemo text', noCompleted = false, closeOnCommit = false } = {}) {
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', ws => {
    ws.send(JSON.stringify({ type: 'session.created' }));
    let bytes = 0;
    ws.on('message', (raw, binary) => {
      if (binary) { bytes += raw.length; ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', delta: 'x' })); return; }
      const ev = JSON.parse(raw.toString());
      if (ev.type === 'session.update') ws.send(JSON.stringify({ type: 'session.updated' }));
      if (ev.type === 'input_audio_buffer.clear') bytes = 0;
      if (ev.type === 'input_audio_buffer.commit') {
        if (closeOnCommit) return ws.terminate();
        if (!noCompleted) ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: typeof transcript === 'function' ? transcript(bytes) : transcript }));
        ws.send(JSON.stringify({ type: 'input_audio_buffer.committed' }));
        ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', delta: 'after' }));
        bytes = 0;
      }
    });
  });
  return new Promise(r => wss.on('listening', () => r({ wss, url: `ws://127.0.0.1:${wss.address().port}${STREAM}` })));
}

async function start(refine, opts = {}) {
  const nemo = await fakeNemotron(opts.nemo);
  const saveDir = mkdtempSync(join(tmpdir(), 'twopass-'));
  const shim = createShim({ key: KEY, upstream: nemo.url, refine, finalTimeoutMs: opts.timeout ?? 300, saveDir, log: () => {}, ...opts.shim });
  await new Promise(r => shim.server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${shim.server.address().port}${STREAM}`;
  return { nemo, shim, url, saveDir, stop() { shim.close(); nemo.wss.close(); } };
}

async function run(url, { turns = [[1]], clearFirst = false } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${KEY}` } });
  const events = [];
  const done = new Promise((res, rej) => {
    ws.on('message', m => events.push(JSON.parse(m.toString())));
    ws.on('close', () => res(events)); ws.on('error', rej);
  });
  await new Promise(r => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'session.update', session: { sample_rate: 16000 } }));
  for (const seconds of turns) {
    if (clearFirst) { ws.send(Buffer.alloc(3200)); ws.send(JSON.stringify({ type: 'input_audio_buffer.clear' })); }
    for (let i = 0; i < seconds * 10; i++) ws.send(Buffer.alloc(3200, 1));
    ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    const want = events.filter(e => e.type === 'input_audio_buffer.committed').length + 1;
    for (let i = 0; i < 200 && events.filter(e => e.type === 'input_audio_buffer.committed' || e.type === 'error').length < want; i++) await sleep(10);
  }
  await sleep(30); ws.close(); return done;
}

const finals = ev => ev.filter(e => e.type.endsWith('completed'));

test('chooseFinal never returns empty when the first pass had text', () => {
  assert.deepEqual(chooseFinal('nemo', ''), { text: 'nemo', source: 'nemotron' });
  assert.deepEqual(chooseFinal('nemo', '  '), { text: 'nemo', source: 'nemotron' });
  assert.deepEqual(chooseFinal('', 'para'), { text: 'para', source: 'parakeet' });
});

test('Parakeet text replaces the final; ordering is preserved', async () => {
  const s = await start(async () => ({ text: 'Para text.', node: 'pro', ms: 5 }));
  const ev = await run(s.url);
  const f = finals(ev);
  assert.equal(f.length, 1); assert.equal(f[0].transcript, 'Para text.');
  assert.equal(f[0].two_pass.first_pass, 'nemo text');
  const types = ev.map(e => e.type);
  assert.ok(types.indexOf('input_audio_buffer.committed') > types.findIndex(t => t.endsWith('completed')));
  assert.equal(ev.at(-1).delta, 'after', 'later events wait behind the held final');
  s.stop();
});

test('Parakeet failure falls back to Nemotron text and saves the audio', async () => {
  const s = await start(async () => { throw new Error('boom'); });
  const f = finals(await run(s.url));
  assert.equal(f[0].transcript, 'nemo text'); assert.equal(f[0].two_pass.source, 'nemotron');
  await sleep(20);
  assert.ok(readdirSync(s.saveDir).some(n => n.endsWith('.wav')));
  s.stop();
});

test('Parakeet empty falls back to Nemotron', async () => {
  const s = await start(async () => ({ text: '', node: 'pro', ms: 1 }));
  assert.equal(finals(await run(s.url))[0].transcript, 'nemo text'); s.stop();
});

test('slow Parakeet hits the strict deadline and keeps Nemotron', async () => {
  const s = await start(() => new Promise(() => {}), { timeout: 200 });
  const t = Date.now(); const f = finals(await run(s.url));
  assert.equal(f[0].transcript, 'nemo text'); assert.ok(Date.now() - t < 1500);
  s.stop();
});

test('missing Nemotron final is synthesized from Parakeet', async () => {
  const s = await start(async () => ({ text: 'only para', node: 'air', ms: 1 }), { nemo: { noCompleted: true } });
  const f = finals(await run(s.url)); assert.equal(f.length, 1); assert.equal(f[0].transcript, 'only para'); s.stop();
});

test('upstream dying after commit is rescued by Parakeet', async () => {
  const s = await start(async () => ({ text: 'rescued', node: 'pro', ms: 1 }), { nemo: { closeOnCommit: true } });
  const ev = await run(s.url);
  assert.equal(finals(ev)[0]?.transcript, 'rescued'); assert.ok(ev.some(e => e.type === 'input_audio_buffer.committed'));
  s.stop();
});

test('upstream dying with Parakeet also down returns an error, never an empty final', async () => {
  const s = await start(async () => { throw new Error('down'); }, { nemo: { closeOnCommit: true } });
  const ev = await run(s.url);
  assert.equal(finals(ev).length, 0); assert.ok(ev.some(e => e.type === 'error')); s.stop();
});

test('persistent session: multiple commits and clear map audio to the right turn', async () => {
  const seen = [];
  const s = await start(async pcm => { seen.push(pcm.length); return { text: `p${pcm.length}`, node: 'pro', ms: 1 }; });
  const ev = await run(s.url, { turns: [1, 2], clearFirst: true });
  assert.deepEqual(finals(ev).map(e => e.transcript), ['p32000', 'p64000']);
  s.stop();
});

test('long turns are pre-decoded in chunks and joined', async () => {
  const calls = [];
  const s = await start(async (pcm, o) => { calls.push([pcm.length, o.timeoutMs]); return { text: `c${calls.length}`, node: 'pro', ms: 1 }; },
    { shim: { chunkMinS: 2, chunkMaxS: 3 } });
  const f = finals(await run(s.url, { turns: [7] }));
  assert.ok(calls.length >= 2, `chunks ${calls.length}`);
  assert.equal(calls.reduce((n, c) => n + c[0], 0), 7 * 32000);
  assert.match(f[0].transcript, /^c1 c2/);
  s.stop();
});

test('refiner: primary error fails over immediately; hang is hedged; both down rejects', async () => {
  const mk = behaviour => async url => {
    const b = behaviour[url.includes('pro') ? 'pro' : 'air'];
    if (b === 'hang') return new Promise(() => {});
    if (b === 'error') throw new Error('ECONNREFUSED');
    return { ok: true, json: async () => ({ text: b }) };
  };
  const nodes = [{ name: 'pro', url: 'http://pro' }, { name: 'air', url: 'http://air' }];
  const pcm = Buffer.alloc(32000);
  let r = createRefiner({ nodes, key: 'k', fetchImpl: mk({ pro: 'error', air: 'A' }) });
  assert.equal((await r(pcm, { timeoutMs: 500 })).node, 'air');
  assert.equal(r.status().pro, 'demoted');
  r = createRefiner({ nodes, key: 'k', hedgeMs: 50, fetchImpl: mk({ pro: 'hang', air: 'A' }) });
  const t = Date.now(); assert.equal((await r(pcm, { timeoutMs: 1000 })).text, 'A'); assert.ok(Date.now() - t < 400);
  assert.equal(r.status().pro, 'demoted', 'hung primary is demoted after losing the hedge');
  r = createRefiner({ nodes, key: 'k', fetchImpl: mk({ pro: 'error', air: 'error' }) });
  await assert.rejects(r(pcm, { timeoutMs: 500 }));
  r = createRefiner({ nodes, key: 'k', hedgeMs: 50, fetchImpl: mk({ pro: 'hang', air: 'hang' }) });
  await assert.rejects(r(pcm, { timeoutMs: 200 }), /timeout/);
});

test('quietest finds the silent frame', () => {
  const pcm = Buffer.alloc(32000);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i >= 16000 && i < 17280 ? 0 : 3000 * Math.sin(i), i);
  const q = quietest(pcm, 0, pcm.length);
  assert.ok(q.at >= 16000 && q.at < 17280, String(q.at));
});

test('bad auth is rejected', async () => {
  const s = await start(async () => ({ text: 'x', node: 'pro', ms: 1 }));
  const ws = new WebSocket(s.url, { headers: { Authorization: 'Bearer nope' } });
  await assert.rejects(new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); }));
  s.stop();
});

import { vocabMerge, vocabFrom } from '../server.mjs';
test('name vote restores names Nemotron heard, keeps possessives and punctuation', () => {
  const V = ['Marisol', 'Okonkwo', 'Gemini'];
  assert.equal(vocabMerge('Marisol how much', 'Marrisal, how much did we spend?', V), 'Marisol, how much did we spend?');
  assert.equal(vocabMerge("so I guess Marisol's not", "So I guess Marisol's just not", V), "So I guess Marisol's just not");
  assert.equal(vocabMerge('send to Okonkwo and Okonkwo', 'send to Okonkow, and Okonkow.', V), 'send to Okonkwo, and Okonkwo.');
  assert.equal(vocabMerge('Alto', 'Alto is fine', V), 'Alto is fine', 'no change when Nemotron did not hear a name');
  assert.equal(vocabMerge('Gemini', 'completely different words', V), 'completely different words');
  assert.equal(vocabMerge('Gemini', 'Gemeny', []), 'Gemeny', 'empty vocabulary is a no-op');
  const auto = { vocab: [] };
  assert.ok(vocabFrom([{ phrases: ['Ask Gemini', 'Zephyrine', 'the'] }], [], auto).includes('Zephyrine'));
  assert.ok(!vocabFrom([{ phrases: ['Ask Gemini'] }], [], auto).includes('Ask'));
});
