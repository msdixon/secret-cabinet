'use strict';

// #699 — public/js/annotations.js: tying a saved margin note back to its turn.

const test = require('node:test');
const assert = require('node:assert/strict');

const { anchorOldNotes, placeAnnotations, readBubbles, weaveAnnotations } = require('../public/js/annotations.js');

const turn = (speaker, ...parts) => ({ speaker, parts });
const where = (turns, notes) => placeAnnotations(turns, notes).map(p => [p.annotation.note, p.turn, p.part]);

test('placeAnnotations', async t => {
  await t.test('matches on the annotated words, not the speaker’s first turn', () => {
    const turns = [turn('Crowley', 'One.'), turn('Jung', 'Reply.'), turn('Crowley', 'Two.')];
    assert.deepEqual(where(turns, [{ speaker: 'Crowley', text: 'Two.', note: 'n' }]), [['n', 2, 0]]);
  });

  await t.test('two notes on separate bubbles of one turn both stay on it', () => {
    const turns = [turn('Crowley', 'First half. Second half.'), turn('Crowley', 'Later.')];
    const notes = [
      { speaker: 'Crowley', text: 'First half.', note: 'a' },
      { speaker: 'Crowley', text: 'Second half.', note: 'b' },
    ];
    assert.deepEqual(where(turns, notes), [
      ['a', 0, 0],
      ['b', 0, 0],
    ]);
  });

  await t.test('places a note saved under the "—" fallback speaker', () => {
    const turns = [turn('Crowley', 'Opening.', 'A second paragraph.')];
    assert.deepEqual(where(turns, [{ speaker: '—', text: 'A second paragraph.', note: 'n' }]), [['n', 0, 1]]);
  });

  await t.test('ignores emphasis asterisks and line breaks lost in rendering', () => {
    const turns = [turn('Crowley', '*He pauses.*\nThe *will* alone.')];
    assert.deepEqual(where(turns, [{ speaker: 'Crowley', text: 'He pauses.The will alone.', note: 'n' }]), [
      ['n', 0, 0],
    ]);
  });

  await t.test('prefers an exact turn over an earlier one that merely contains the words', () => {
    const turns = [turn('Crowley', 'Yes. But why?'), turn('Crowley', 'Yes.')];
    assert.deepEqual(where(turns, [{ speaker: 'Crowley', text: 'Yes.', note: 'n' }]), [['n', 1, 0]]);
  });

  await t.test('older notes without text: one per turn in order, none dropped or repeated', () => {
    const turns = [turn('Crowley', 'One.'), turn('Crowley', 'Two.')];
    const notes = ['a', 'b', 'c'].map(note => ({ speaker: 'Crowley', note }));
    assert.deepEqual(where(turns, notes), [
      ['a', 0, null],
      ['b', 1, null],
      ['c', 1, null],
    ]);
  });

  await t.test('leaves out a note whose speaker never appears', () => {
    assert.deepEqual(where([turn('Crowley', 'One.')], [{ speaker: 'Yeats', note: 'n' }]), []);
  });
});

test('weaveAnnotations', async t => {
  await t.test('finds the words even where the stored text lost their speaker’s header', () => {
    assert.equal(
      weaveAnnotations('Crowley —\nOne.\n\nJung\nTwo.\n', [{ speaker: 'Jung', text: 'Two.', note: 'n' }]),
      'Crowley —\nOne.\n\nJung\nTwo.\n  ↳ n\n'
    );
  });

  await t.test('returns the transcript untouched without annotations', () => {
    assert.equal(weaveAnnotations('Crowley —\nOne.\n', undefined), 'Crowley —\nOne.\n');
  });

  await t.test('puts the note after the paragraph it was written on', () => {
    assert.equal(
      weaveAnnotations('HEADER\n\nCrowley —\nOne.\n\nTwo.\n\n— A lull —\n', [
        { speaker: '—', text: 'Two.', note: 'n' },
      ]),
      'HEADER\n\nCrowley —\nOne.\n\nTwo.\n  ↳ n\n\n— A lull —\n'
    );
  });
});

const isCast = line => ['Crowley', 'Jung'].includes(line);

test('readBubbles', async t => {
  const read = (...texts) =>
    readBubbles(
      texts.map(text => ({ text })),
      isCast
    ).map(b => [b.speaker, b.text]);

  await t.test('counts a further paragraph as its own bubble, under the "—" fallback', () => {
    assert.deepEqual(read('Crowley\nOne.\nStill one.\n\nTwo.'), [
      ['Crowley', 'One.\nStill one.'],
      ['—', 'Two.'],
    ]);
  });

  await t.test('keeps the speaker after a gesture, but not into the next round', () => {
    assert.deepEqual(read('Crowley\n*He waits.*\n\nNow then.\n\n*He sits.*', 'Unsigned.'), [
      ['Crowley', '*He waits.*'],
      ['Crowley', 'Now then.'],
      ['—', 'Unsigned.'],
    ]);
  });

  await t.test('skips rules and bare action lines', () => {
    assert.deepEqual(read('*The fire settles.*\n\n---\n'), []);
  });
});

test('anchorOldNotes', async t => {
  const rounds = [{ text: 'Crowley\n*He waits.*\n\nNow then.\n\nJung\nIndeed.' }];
  const texts = annotations => anchorOldNotes({ rounds, annotations }, isCast).map(a => a.text);
  const old = (n, speaker) => ({ entryId: `entry-${n}`, speaker, note: 'n' });

  await t.test('gives an old note the words of the bubble it was numbered for', () => {
    assert.deepEqual(texts([old(2, 'Crowley'), old(3, 'Jung')]), ['Now then.', 'Indeed.']);
  });

  await t.test('switches to the count that skipped gestures when the speakers agree with that one', () => {
    assert.deepEqual(texts([old(1, 'Crowley'), old(2, 'Jung')]), ['Now then.', 'Indeed.']);
  });

  await t.test('leaves a note alone when it has its text or its number leads nowhere', () => {
    assert.deepEqual(texts([{ ...old(3, 'Jung'), text: 'Its own.' }, old(9, 'Jung')]), ['Its own.', undefined]);
  });
});
