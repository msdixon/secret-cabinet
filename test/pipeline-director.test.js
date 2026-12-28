'use strict';

// Director prompt, turn ledger and selection checks (src/pipeline-director.js).
// Split out of pipeline.test.js for #629.

const test = require('node:test');
const assert = require('node:assert/strict');

const { isValidSelection, buildDirectorPrompt, buildTurnLedgerBlock } = require('../src/pipeline.js');

// #352, director half. The prompt has always asked the director to weigh
// "who hasn't been heard from" and never gave it the means — these pin the
// line that does, and the two cases where saying nothing is the right call.
test('buildTurnLedgerBlock', async t => {
  const present = [
    { id: 'crowley', name: 'Aleister Crowley' },
    { id: 'yeats', name: 'W.B. Yeats' },
    { id: 'blavatsky', name: 'H.P. Blavatsky' },
  ];

  await t.test('names every present member with their count, and singularizes one turn', () => {
    const block = buildTurnLedgerBlock(present, { crowley: 3, yeats: 1 });
    assert.match(block, /TURNS TAKEN TONIGHT/);
    assert.match(block, /- Aleister Crowley: 3 turns/);
    assert.match(block, /- W\.B\. Yeats: 1 turn$/m);
    assert.match(block, /- H\.P\. Blavatsky: not once/);
  });

  await t.test('calls out the silent members by name, and licenses silence as a choice', () => {
    const block = buildTurnLedgerBlock(present, { crowley: 3 });
    assert.match(block, /W\.B\. Yeats and H\.P\. Blavatsky have not spoken at all tonight/);
    assert.match(block, /not automatically wrong/);
    assert.match(block, /not an accident of who kept getting the floor/);
  });

  await t.test('a single silent member reads as singular, not as a one-item list', () => {
    assert.match(buildTurnLedgerBlock(present, { crowley: 2, yeats: 2 }), /H\.P\. Blavatsky has not spoken/);
  });

  await t.test('says nothing at all when everyone present has spoken', () => {
    const block = buildTurnLedgerBlock(present, { crowley: 1, yeats: 1, blavatsky: 1 });
    assert.match(block, /TURNS TAKEN TONIGHT/);
    assert.doesNotMatch(block, /not spoken at all tonight/);
  });

  await t.test('is omitted entirely with no ledger, an empty one, or an all-zero one', () => {
    // The meeting's opening consult and any session predating #244's
    // `beats` both land here. A column of zeros would read as a claim that
    // the room has sat in silence rather than as an absence of data.
    assert.equal(buildTurnLedgerBlock(present, undefined), '');
    assert.equal(buildTurnLedgerBlock(present, {}), '');
    assert.equal(buildTurnLedgerBlock(present, { someone_absent: 4 }), '');
  });
});

test('buildDirectorPrompt', async t => {
  const present = [
    { id: 'crowley', name: 'Aleister Crowley' },
    { id: 'blavatsky', name: 'H.P. Blavatsky' },
  ];
  const args = {
    lodgeContext: 'THE LODGE',
    presentMembers: present,
    instruction: 'Discuss.',
    minCount: 1,
    maxCount: 2,
  };

  await t.test('carries the ledger next to the roster it annotates', () => {
    const { system } = buildDirectorPrompt({ ...args, meetingTurns: { crowley: 4 } });
    assert.ok(
      system.indexOf('PRESENT TONIGHT') < system.indexOf('TURNS TAKEN TONIGHT'),
      'the ledger should follow the roster it counts'
    );
    assert.ok(
      system.indexOf('TURNS TAKEN TONIGHT') < system.indexOf("THIS ROUND'S INSTRUCTION"),
      'and precede the instruction'
    );
    assert.match(system, /H\.P\. Blavatsky has not spoken at all tonight/);
  });

  await t.test('is byte-identical to the pre-#352 prompt when no ledger is passed', () => {
    // The opening consult of a meeting's first passage takes this path on
    // every single run, so it is the shape most sessions actually see.
    assert.equal(buildDirectorPrompt(args).system, buildDirectorPrompt({ ...args, meetingTurns: {} }).system);
    assert.doesNotMatch(buildDirectorPrompt(args).system, /TURNS TAKEN TONIGHT/);
  });
});

test('isValidSelection', async t => {
  const present = ['crowley', 'scholem', 'blavatsky'];

  await t.test('accepts a distinct, in-range, all-present selection', () => {
    assert.equal(isValidSelection(['crowley', 'scholem'], present, 1, 3), true);
  });

  await t.test('rejects a non-array (the shape a malformed tool call arrives in)', () => {
    assert.equal(isValidSelection(undefined, present, 1, 3), false);
    assert.equal(isValidSelection(null, present, 1, 3), false);
    assert.equal(isValidSelection('crowley', present, 1, 3), false);
  });

  await t.test('rejects counts outside [minCount, maxCount]', () => {
    assert.equal(isValidSelection([], present, 1, 3), false);
    assert.equal(isValidSelection(['crowley', 'scholem', 'blavatsky'], present, 1, 2), false);
  });

  await t.test('rejects duplicates', () => {
    assert.equal(isValidSelection(['crowley', 'crowley'], present, 1, 3), false);
  });

  await t.test('rejects a member who is not present, even if otherwise well-formed', () => {
    assert.equal(isValidSelection(['crowley', 'yeats'], present, 1, 3), false);
  });

  await t.test('accepts an empty selection only when minCount allows it', () => {
    assert.equal(isValidSelection([], present, 0, 3), true);
  });
});
