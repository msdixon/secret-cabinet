'use strict';

// #699: annotations.js decides which turn a stored margin note belongs to, for
// both the transcript route and the stage replay. The routes' own tests cover
// the weave end to end; these cover the placement rule itself.

const test = require('node:test');
const assert = require('node:assert/strict');

const { quoteOf, parseBlocks, placeNotes } = require('../public/js/annotations.js');

const block = (speaker, text) => ({ speaker, text });
const note = (n, speaker, text, quote) => ({ entryId: `entry-${n}`, speaker, note: text, quote });

test('parseBlocks', async t => {
  const classify = line =>
    line === '— Lull —' ? { divider: true } : line === 'Crowley' ? { speaker: 'Crowley' } : null;
  const parse = text => parseBlocks(text.split('\n'), classify);

  await t.test('gives each paragraph its own block, unattributed after the first', () => {
    assert.deepEqual(parse('Crowley\nOne.\nStill one.\n\nTwo.'), [
      { speaker: 'Crowley', text: 'One.\nStill one.', start: 1, end: 2 },
      { speaker: '—', text: 'Two.', start: 4, end: 4 },
    ]);
  });

  await t.test('keeps the speaker after a purely gestural paragraph', () => {
    assert.deepEqual(
      parse('Crowley\n*He waits.*\n\nNow then.').map(b => b.speaker),
      ['Crowley', 'Crowley']
    );
  });

  await t.test('skips dividers and unattributed action lines, which are not bubbles', () => {
    assert.deepEqual(parse('*The fire settles.*\n\n— Lull —\n\n---\n'), []);
  });
});

test('placeNotes', async t => {
  const turns = [
    block('Crowley', 'First beat. Second beat.'),
    block('Jung', 'A reply.'),
    block('Crowley', 'Last word.'),
  ];

  await t.test('places by quote when a live sitting numbered beats, not turns', () => {
    // Live, the first turn was two bubbles, so the last one was entry-4; here it
    // is the third block, and entry-3 (Jung, live) is a Crowley block.
    const placed = placeNotes(turns, [
      note(2, 'Crowley', 'on the second beat', 'Second beat.'),
      note(3, 'Jung', 'on the reply', 'A reply.'),
      note(4, 'Crowley', 'on the last', 'Last word.'),
    ]);
    assert.deepEqual(placed, [['on the second beat'], ['on the reply'], ['on the last']]);
  });

  await t.test('keeps both notes when two beats of one turn are annotated', () => {
    const placed = placeNotes(turns, [note(1, 'Crowley', 'a', 'First beat.'), note(2, 'Crowley', 'b', 'Second beat.')]);
    assert.deepEqual(placed, [['a', 'b'], [], []]);
  });

  await t.test('ignores whitespace and action asterisks when comparing the quote', () => {
    const placed = placeNotes(
      [block('Crowley', '*He stands.*\nEnough.')],
      [note(9, 'Crowley', 'n', quoteOf('He stands.Enough.'))]
    );
    assert.deepEqual(placed, [['n']]);
  });

  await t.test('gives a line repeated word for word one note per occurrence', () => {
    const placed = placeNotes(
      [block('Crowley', 'No.'), block('Crowley', 'No.')],
      [note(1, 'Crowley', 'a', 'No.'), note(2, 'Crowley', 'b', 'No.')]
    );
    assert.deepEqual(placed, [['a'], ['b']]);
  });

  await t.test('without a quote, a number that lands on someone else falls back to the speaker’s free turn', () => {
    const placed = placeNotes(turns, [note(1, 'Crowley', 'a'), note(7, 'Crowley', 'b')]);
    assert.deepEqual(placed, [['a'], [], ['b']]);
  });

  await t.test('leaves out a note whose speaker is not in the text', () => {
    assert.deepEqual(placeNotes(turns, [note(1, 'Yeats', 'orphan')]), [[], [], []]);
  });
});
