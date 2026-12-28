'use strict';

// The pre-convene casting call (src/pipeline-casting.js). Split out of pipeline.test.js for #629.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CASTING_DOCUMENT_LIMIT,
  buildCastingToolSchema,
  buildCastingPrompt,
  proposeCast,
} = require('../src/pipeline.js');
const { fakeToolCallClient } = require('./helpers/fake-anthropic.js');
const { LODGE } = require('./helpers/pipeline-fixtures.js');

// #185 — the pre-convene casting call. The load-bearing promise here is that
// the user's regulars are *input*, not a suggestion the model is free to
// drop: proposeCast has to keep them in the cast no matter what comes back,
// and has to skip the call entirely when they already fill the room. Both are
// exactly the kind of thing that would degrade silently in production — a
// dropped regular reads as "the AI decided", not as a bug.

const ROSTER = [
  { id: 'crowley', name: 'Crowley', brief: 'Ceremonial magician; wrote The Book of the Law.' },
  { id: 'yeats', name: 'Yeats', brief: 'Poet; Golden Dawn initiate.' },
  { id: 'blavatsky', name: 'Blavatsky', brief: 'Founded the Theosophical Society.' },
  { id: 'jung', name: 'Jung', brief: 'Analytical psychology; alchemy as psychic process.' },
  { id: 'scholem', name: 'Scholem', brief: 'Historian of Jewish mysticism.' },
];

test('buildCastingToolSchema', async t => {
  await t.test('constrains the enum to the candidates, not the whole roster', () => {
    const schema = buildCastingToolSchema(['jung', 'scholem'], 1, 2);
    assert.equal(schema.name, 'cast_the_evening');
    assert.deepEqual(schema.input_schema.properties.speakers.items.enum, ['jung', 'scholem']);
    assert.equal(schema.input_schema.properties.speakers.minItems, 1);
    assert.equal(schema.input_schema.properties.speakers.maxItems, 2);
    assert.equal(schema.input_schema.properties.speakers.uniqueItems, true);
  });
});

test('buildCastingPrompt', async t => {
  const candidates = ROSTER.slice(2);
  const regulars = ROSTER.slice(0, 2);

  await t.test('hands the regulars over as fixed, not as options', () => {
    const { system } = buildCastingPrompt({
      lodgeContext: LODGE,
      candidates,
      regulars,
      documentText: 'a document about alchemy',
      minCount: 1,
      maxCount: 4,
    });
    assert.match(system, /ALREADY COMING TONIGHT/);
    assert.match(system, /not yours to choose, and not yours to drop/);
    // The regulars must not also appear in the choosable list.
    const choosable = system.slice(system.indexOf('THE REST OF THE LODGE'));
    assert.equal(/- crowley —/.test(choosable), false);
    assert.match(choosable, /- jung — Jung: Analytical psychology/);
  });

  await t.test('says so plainly when nothing is pinned', () => {
    const { system } = buildCastingPrompt({
      lodgeContext: LODGE,
      candidates: ROSTER,
      regulars: [],
      documentText: 'a document',
      minCount: 4,
      maxCount: 6,
    });
    assert.match(system, /No one is fixed for tonight/);
    assert.equal(/ALREADY COMING TONIGHT/.test(system), false);
  });

  await t.test('carries the member briefs — names alone are not enough to cast on', () => {
    const { system } = buildCastingPrompt({
      lodgeContext: LODGE,
      candidates: ROSTER,
      regulars: [],
      documentText: 'a document',
      minCount: 4,
      maxCount: 6,
    });
    assert.match(system, /Historian of Jewish mysticism/);
  });

  await t.test('truncates the document rather than paying for a whole book', () => {
    const { system } = buildCastingPrompt({
      lodgeContext: LODGE,
      candidates: ROSTER,
      regulars: [],
      documentText: 'z'.repeat(CASTING_DOCUMENT_LIMIT + 500),
      minCount: 4,
      maxCount: 6,
    });
    assert.equal(new RegExp(`z{${CASTING_DOCUMENT_LIMIT}}[^z]`).test(system + '|'), true);
  });

  await t.test('asks for friction, not coverage', () => {
    const { system } = buildCastingPrompt({
      lodgeContext: LODGE,
      candidates: ROSTER,
      regulars: [],
      documentText: 'a document',
      minCount: 4,
      maxCount: 6,
    });
    assert.match(system, /Cast for friction as much as for affinity/);
    assert.match(system, /Do not choose for coverage, seniority, or roster order/);
  });
});

test('proposeCast', async t => {
  await t.test("returns regulars first, then the model's additions in its own order", async () => {
    const client = fakeToolCallClient({ speakers: ['scholem', 'jung'], reasoning: 'Both would dispute it.' });
    const result = await proposeCast({
      client,
      model: 'test-model',
      lodgeContext: LODGE,
      roster: ROSTER,
      regularIds: ['yeats', 'crowley'],
      documentText: 'a document about the Kabbalah',
    });
    assert.deepEqual(result.cast, ['crowley', 'yeats', 'scholem', 'jung']);
    assert.deepEqual(result.additions, ['scholem', 'jung']);
    assert.deepEqual(result.regulars, ['crowley', 'yeats']);
    assert.equal(result.reasoning, 'Both would dispute it.');
    assert.equal(result.source, 'director');
  });

  await t.test('asks only for the seats the regulars leave open', async () => {
    const client = fakeToolCallClient({ speakers: ['jung'], reasoning: 'r' });
    await proposeCast({
      client,
      model: 'test-model',
      lodgeContext: LODGE,
      roster: ROSTER,
      regularIds: ['crowley', 'yeats', 'blavatsky'],
      documentText: 'a document',
      targetMin: 4,
      targetMax: 5,
    });
    const speakers = client.asked[0].tools[0].input_schema.properties.speakers;
    assert.equal(speakers.maxItems, 2, '5 wanted, 3 already coming');
    assert.equal(speakers.minItems, 1, '4 wanted, 3 already coming');
    assert.deepEqual(speakers.items.enum, ['jung', 'scholem']);
  });

  await t.test('spends no call at all when the regulars already fill the room', async () => {
    const client = fakeToolCallClient({ speakers: ['jung'], reasoning: 'r' });
    const result = await proposeCast({
      client,
      model: 'test-model',
      lodgeContext: LODGE,
      roster: ROSTER,
      regularIds: ['crowley', 'yeats', 'blavatsky', 'jung'],
      documentText: 'a document',
      targetMin: 3,
      targetMax: 4,
    });
    assert.equal(client.asked.length, 0);
    assert.equal(result.source, 'regulars');
    assert.deepEqual(result.cast, ['crowley', 'yeats', 'blavatsky', 'jung']);
    assert.deepEqual(result.additions, []);
    assert.equal(result.reasoning, null);
  });

  await t.test('never returns more than the target, however many regulars there are', async () => {
    const client = fakeToolCallClient({ speakers: ['scholem'], reasoning: 'r' });
    const result = await proposeCast({
      client,
      model: 'test-model',
      lodgeContext: LODGE,
      roster: ROSTER,
      regularIds: ['crowley', 'yeats', 'blavatsky'],
      documentText: 'a document',
      targetMin: 4,
      targetMax: 4,
    });
    assert.equal(result.cast.length, 4);
  });

  await t.test('retries once on an out-of-range answer, then keeps the valid one', async () => {
    const client = fakeToolCallClient(n =>
      n === 1
        ? { speakers: ['jung', 'scholem', 'crowley'], reasoning: 'too many, and one is a regular' }
        : { speakers: ['jung'], reasoning: 'better' }
    );
    const result = await proposeCast({
      client,
      model: 'test-model',
      lodgeContext: LODGE,
      roster: ROSTER,
      regularIds: ['crowley', 'yeats', 'blavatsky'],
      documentText: 'a document',
      targetMin: 4,
      targetMax: 4,
    });
    assert.equal(client.asked.length, 2);
    assert.equal(result.source, 'director-retry');
    assert.deepEqual(result.cast, ['crowley', 'yeats', 'blavatsky', 'jung']);
  });

  await t.test('falls back to a real room rather than nothing when the call fails twice', async () => {
    const client = fakeToolCallClient(new Error('the fire is low'));
    const metrics = [];
    const result = await proposeCast({
      client,
      model: 'test-model',
      lodgeContext: LODGE,
      roster: ROSTER,
      regularIds: ['crowley'],
      documentText: 'a document',
      targetMin: 3,
      targetMax: 5,
      onMetric: m => metrics.push(m),
    });
    assert.equal(result.source, 'fallback');
    assert.ok(result.cast.includes('crowley'), 'the regular survives a failed call');
    assert.equal(result.cast.length, 3, 'the fallback fills to targetMin, not targetMax');
    assert.equal(metrics.at(-1).phase, 'casting');
    assert.equal(metrics.at(-1).skipped, true);
  });

  await t.test('ignores an unknown regular id instead of casting a ghost', async () => {
    const client = fakeToolCallClient({ speakers: ['jung', 'scholem'], reasoning: 'r' });
    const result = await proposeCast({
      client,
      model: 'test-model',
      lodgeContext: LODGE,
      roster: ROSTER,
      regularIds: ['crowley', 'someone-deleted'],
      documentText: 'a document',
      targetMin: 3,
      targetMax: 3,
    });
    assert.deepEqual(result.regulars, ['crowley']);
    assert.equal(result.cast.includes('someone-deleted'), false);
  });
});
