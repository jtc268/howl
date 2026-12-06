import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractSpellings, restoreSpellings, createSpellLearner } from '../spell.mjs';
import { createVocab, correct } from '../vocab.mjs';

const plain = s => extractSpellings(s).plain;

test('say-then-spell keeps only the spelled word (Parakeet-style renderings)', () => {
  assert.equal(plain('Fera V E R A, Kura K I R R A H, Sierra S I E R R A.'), 'Vera, Kirrah, Sierra.');
  assert.equal(plain('My last name is Vara V-E-R-A.'), 'My last name is Vera.');
  assert.equal(plain('Text Nia Kura, K-I-R-R-A-H, about dinner.'), 'Text Nia Kirrah, about dinner.');
  assert.equal(plain('We hiked the Sierra S-I-E-R-R-A last summer.'), 'We hiked the Sierra last summer.');
  assert.equal(plain('The project is called Zorvex Z-O-R-V-E-X.'), 'The project is called Zorvex.');
  assert.equal(plain('wow, Nia Sarah. Its N I A K I R R A H okay'), 'wow, Nia Kirrah okay');
  assert.equal(plain('It is OpenClaw, O P E N C L A W.'), 'It is OpenClaw.');
  assert.equal(plain('Vara V E R A, Kiera K I R R A H, C R U S I E R R A.'), 'Vera, Kirrah, C R U S I E R R A.');
  assert.equal(plain('Its Vera, V. E. R. A., okay'), 'Its Vera, okay');
});

test('dictating a spelling keeps it, tidied', () => {
  assert.equal(plain('My name is Vera, spelled V E R A, thanks.'), 'My name is Vera, spelled V-E-R-A, thanks.');
  assert.equal(plain('My name is Bera, spelled V E R A.'), 'My name is Vera, spelled V-E-R-A.');
});

test('not spellings: stutters, codes, acronyms, unrelated words, spell-then-say', () => {
  for (const s of ['not ripping and running I I I I I cant', 'four seven four one O A B E one three', 'the F B I agent',
    'It is Dana Moss no so K I R C H B R G. Berg.', 'Put J A O E Jo Sina under', 'already updated it though H A L D O R',
    'plain sentence with no letters', '', 'Q 4 2 0 2 6']) {
    assert.equal(plain(s), s);
    assert.equal(extractSpellings(s).items.length, 0);
  }
  assert.equal(extractSpellings(null).plain, '');
});

test('spelled words are shielded from the Vera <- Sierra alias', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spell-'));
  const terms = join(dir, 'terms.txt');
  writeFileSync(terms, 'Vera <- Sierra, Sera\n!Sierra Nevada\nNia Kirrah <- Nia Sarah\n');
  const v = createVocab({ termsPath: terms, commonPath: join(dir, 'none.txt') });
  const x = extractSpellings('We hiked the Sierra S-I-E-R-R-A, then Sierra called.');
  const fixed = correct(x.text, v.get()).text;
  assert.equal(restoreSpellings(fixed, x.slots), 'We hiked the Sierra, then Vera called.');
  assert.equal(restoreSpellings('lost placeholder', x.slots), null);
});

test('learner: instant term + alias, never overriding names, shields or the Vera default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spell-'));
  const terms = join(dir, 'terms.txt'), common = join(dir, 'common.txt'), names = join(dir, 'names.txt'), changes = join(dir, 'changes.jsonl');
  writeFileSync(terms, 'Vera <- Sierra, Sera\n!Sierra Nevada\nNia Kirrah <- Nia Sarah\nDana Kirchberg\n');
  writeFileSync(common, 'the\nis\nsierra\nava\ncalled\nmy\n'); writeFileSync(names, 'Sarah\n');
  const v = createVocab({ termsPath: terms, commonPath: common });
  const learn = createSpellLearner({ termsPath: terms, getVocab: v.get, changesPath: changes, namesPath: names, now: () => 1000 });
  const items = s => extractSpellings(s).items;

  learn(items('Text Nia Kura, K-I-R-R-A-H, about dinner.'));
  learn(items('My last name is Sarah V-E-R-A.'));           // Sarah is a real first name: no plain alias
  learn(items('We hiked the Sierra S-I-E-R-R-A.'));         // Sierra stays an alias of Vera (the default)
  learn(items('The project is called Zorvecks Z-O-R-V-E-X.'));
  learn(items('Meet Nia Sarah K I R R A H.'));              // context alias only
  learn(items('Add Kirchberg K-I-R-C-H-B-E-R-G.'));      // already part of Dana Kirchberg: term only
  learn(items('Text Nia Kura, K-I-R-R-A-H, again.'));       // duplicate: nothing new

  const t = readFileSync(terms, 'utf8');
  assert.match(t, /^# spelled/m);
  assert.match(t, /^!Kirrah$/m); assert.match(t, /^Kirrah <- kura$/m);
  assert.match(t, /^!Zorvex$/m); assert.match(t, /^Zorvex <- zorvecks$/m);
  assert.match(t, /^Kirrah <- nia \[sarah\]$/m);
  assert.doesNotMatch(t, /<- sarah$/m);
  assert.doesNotMatch(t, /^!?Sierra$/m);
  assert.doesNotMatch(t, /Vera <- sarah/i);
  assert.equal((t.match(/Kirrah <- kura/g) || []).length, 1);
  const log = readFileSync(changes, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(log.every(r => r.at === 1 && Array.isArray(r.spelled)));

  // Learned aliases apply to later dictation, but not inside a "!" shield or to plain Sarah.
  const v2 = createVocab({ termsPath: terms, commonPath: common });
  assert.equal(correct('Call Kura and Zorvecks.', v2.get()).text, 'Call Kirrah and Zorvex.');
  assert.equal(correct('Nia Sarah texted Sarah from the Sierra Nevada.', v2.get()).text, 'Nia Kirrah texted Sarah from the Sierra Nevada.');
});
