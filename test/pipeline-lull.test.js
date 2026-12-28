'use strict';

// Lull notes (src/pipeline-lull.js). Split out of pipeline.test.js for #629.

const test = require('node:test');
const assert = require('node:assert/strict');

const { LULL_NOTE_MAX_CHARS, STOCK_LULL_NOTES, pickStockLullNote, resolveLullNote } = require('../src/pipeline.js');

// #244 — runRound's new passage-end vocabulary (endedBy, lullNote, beats).

test('resolveLullNote', async t => {
  await t.test('trims and hard-caps a director-authored note', () => {
    const overlong = 'x'.repeat(LULL_NOTE_MAX_CHARS + 50);
    assert.equal(resolveLullNote(`  ${overlong}  `).length, LULL_NOTE_MAX_CHARS);
  });

  await t.test('falls back to a stock note when the director wrote nothing', () => {
    assert.ok(STOCK_LULL_NOTES.includes(resolveLullNote(null)));
    assert.ok(STOCK_LULL_NOTES.includes(resolveLullNote('   ')));
  });

  await t.test('#246: never repeats the previous lull note back to back, even when the rng would pick it', () => {
    const previous = STOCK_LULL_NOTES[0];
    const rngAlwaysFirst = () => 0; // would pick STOCK_LULL_NOTES[0] with no exclusion
    const note = resolveLullNote(null, rngAlwaysFirst, previous);
    assert.notEqual(note, previous);
    assert.ok(STOCK_LULL_NOTES.includes(note));
  });
});

test('pickStockLullNote', async t => {
  await t.test('is deterministic against a fixed rng and always a listed note', () => {
    for (let i = 0; i < STOCK_LULL_NOTES.length; i++) {
      const rng = () => i / STOCK_LULL_NOTES.length;
      assert.equal(pickStockLullNote(rng), STOCK_LULL_NOTES[i]);
    }
  });

  await t.test('#246: excludes the previous note from the pool it draws from', () => {
    const excluded = STOCK_LULL_NOTES[1];
    // Sweep the full rng range — every draw must land on one of the two
    // remaining notes, never the excluded one.
    for (let i = 0; i < 20; i++) {
      const rng = () => i / 20;
      assert.notEqual(pickStockLullNote(rng, excluded), excluded);
    }
  });
});
