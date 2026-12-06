import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTerms, compile, correct, createVocab, createLearner, phon } from '../vocab.mjs';
import { createShim, STREAM } from '../server.mjs';
import { askTargets, fixAskOpening } from '../ask.mjs';

const TERMS = `# test
@Codex
@Claude <- [cloud] app
Claude Code
@Gemini
@Okonkwo <- oh conquer
Pixel 9 Pro <- pick sell nine pro
!MacBook Air
OpenClaw
ChatGPT
Tailscale
TP-Link
Anneliese
Riverside Commons
Pixel
`;
const COMMON = new Set(['cloud', 'code', 'to', 'go', 'deep', 'link', 'the', 'app', 'a', 'door', 'tail', 'scale', 'open', 'claw',
  'chat', 'pixel', 'kodak', 'pick', 'sell', 'nine', 'pro', 'oh', 'conquer', 'river', 'side', 'commons']);
const V = compile(parseTerms(TERMS), COMMON);
const fix = s => correct(s, V).text;

test('variants: spacing, case, spelled digits', () => {
  assert.equal(fix('check the open claw logs'), 'check the OpenClaw logs');
  assert.equal(fix('ask Chat GPT now'), 'ask ChatGPT now');
  assert.equal(fix('my pixel nine pro died'), 'my Pixel 9 Pro died');
  assert.equal(fix('over tail scale'), 'over Tailscale');
});

test('aliases and context aliases', () => {
  assert.equal(fix('my pick sell nine pro is offline'), 'my Pixel 9 Pro is offline');
  assert.equal(fix('open the cloud app'), 'open the Claude app');
  assert.equal(fix('it is in the cloud now'), 'it is in the cloud now', 'plain "cloud" is never rewritten');
  assert.equal(fix('send it to oh conquer'), 'send it to Okonkwo');
});

test('fuzzy fixes near misses, keeps possessives', () => {
  assert.equal(fix('keep using codecs to delegate'), 'keep using Codex to delegate');
  assert.equal(fix("Annaliese's notes and Codecs's queue"), "Anneliese's notes and Codex's queue");
});

test('guards: common words, other terms, compounds are untouched', () => {
  for (const s of ['we need to go now', 'a door opened', 'deep link the folder', 'the Pixel is fine', 'Kodak film', 'meet at the river side', ''])
    assert.equal(fix(s), s);
});

test('Ask-target lead words', () => {
  assert.equal(fix('Asked codecs to run the tests'), 'Ask Codex to run the tests');
  assert.equal(fix('And double-check that'), 'And double-check that');
});

test('phonetic skeleton', () => {
  assert.equal(phon('codecs'), phon('codex'));
  assert.equal(phon('cloud'), phon('claude'));
});

test('never empty, never throws on junk', () => {
  assert.equal(correct(null, V).text, '');
  assert.equal(correct('   ', V).text, '   ');
  assert.equal(correct('x', null).text, 'x');
});

test('createVocab reloads the file when edited; missing file keeps text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vocab-'));
  const tp = join(dir, 'terms.txt'); writeFileSync(tp, 'Codex\n'); writeFileSync(join(dir, 'common.txt'), 'the\n');
  const v = createVocab({ termsPath: tp, commonPath: join(dir, 'common.txt') });
  assert.equal(v.correct('use codecs').text, 'use Codex');
  await new Promise(r => setTimeout(r, 2100));
  writeFileSync(tp, 'Codex\nQwen <- quen\n');
  assert.equal(v.correct('a quen model').text, 'a Qwen model');
  const missing = createVocab({ termsPath: join(dir, 'nope.txt'), commonPath: join(dir, 'nope2.txt') });
  assert.equal(missing.correct('use codecs').text, 'use codecs');
  const noCommon = createVocab({ termsPath: tp, commonPath: join(dir, 'nope2.txt') });
  assert.equal(noCommon.correct('use codecs and a quen model').text, 'use codecs and a Qwen model', 'no common list: aliases only');
});

test('learner promotes a repeated mishearing into terms.txt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'learn-'));
  const tp = join(dir, 'terms.txt'); writeFileSync(tp, 'Marisol\n# learned\n');
  const vocab = compile(parseTerms(readFileSync(tp, 'utf8')), COMMON);
  const learn = createLearner({ termsPath: tp, statePath: join(dir, 's.json'), getVocab: () => vocab, promoteAt: 3 });
  for (let i = 0; i < 3; i++) learn('ask Marisol to review', 'ask Marrysoul to review');
  assert.match(readFileSync(tp, 'utf8'), /Marisol <- marrysoul\n$/);
  learn('ask Marisol to review', 'ask Marrysoul to review');
  assert.equal(readFileSync(tp, 'utf8').match(/marrysoul/g).length, 1, 'promoted once');
});

test('batch path: forwards body, fixes names in JSON and segments, passes errors through', async () => {
  let seen = null, status = 200;
  const up = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen = { body: Buffer.concat(chunks).toString() };
      if (status !== 200) { res.writeHead(status, { 'Content-Type': 'application/json' }); return res.end('{"error":"x"}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'keep using codecs', segments: [{ text: 'the open claw thing' }] }));
    });
  });
  await new Promise(r => up.listen(0, '127.0.0.1', r));
  const vocab = { correct: (t, o) => correct(t, V, o), get: () => V };
  const shim = createShim({ refine: async () => ({ text: '' }), vocab, log: () => {}, batchUpstream: `http://127.0.0.1:${up.address().port}`, upstream: 'ws://127.0.0.1:9' + STREAM });
  await new Promise(r => shim.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${shim.server.address().port}/v1/audio/transcriptions`;
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'AUDIO' });
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.text, 'keep using Codex'); assert.equal(j.segments[0].text, 'the OpenClaw thing');
  assert.equal(r.headers.get('x-vocab-fixes'), '2');
  assert.deepEqual(seen, { body: 'AUDIO' });
  status = 503;
  const e = await fetch(url, { method: 'POST', body: 'A' });
  assert.equal(e.status, 503);
  up.close();
  const down = await fetch(url, { method: 'POST', body: 'A' });
  assert.equal(down.status, 502);
  shim.close();
});

test('Ask opening: ask-like first word before an exact target, greetings, quotes left alone', () => {
  const T = askTargets(TERMS);
  assert.deepEqual(T.slice().sort(), ['Claude', 'Codex', 'Gemini', 'Okonkwo']);
  const f = s => fixAskOpening(s, T).text;
  assert.equal(f('As Gemini, summarize this.'), 'Ask Gemini, summarize this.');
  assert.equal(f("That's Claude, check the logs"), 'Ask Claude, check the logs');
  assert.equal(f('Hey, Codex, run the tests'), 'Ask Codex, run the tests');
  assert.equal(f("That's Claude's fault"), "That's Claude's fault");
  assert.equal(f('"Hey, Gemini, hi" she said'), '"Hey, Gemini, hi" she said');
  assert.equal(fixAskOpening('ask cloud fix it', T, new Map([['ask cloud', 'Claude']])).text, 'Ask Claude fix it');
});
