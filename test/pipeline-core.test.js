'use strict';

// Call metrics and prompt-cache wiring (src/pipeline-core.js). Split out of pipeline.test.js for #629.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  makeMetric,
  buildCachedSystem,
  withHistoryCacheControl,
  callDirector,
  callSpeakerTurn,
} = require('../src/pipeline.js');
const { fakeToolCallClient, fakeStreamingClient } = require('./helpers/fake-anthropic.js');
const { LODGE } = require('./helpers/pipeline-fixtures.js');

test('makeMetric — voiceExemplar attribution', async t => {
  await t.test('records the injected entry id on a speaker metric', () => {
    const metric = makeMetric('speaker', {
      round: 0,
      memberId: 'william-blake',
      voiceExemplar: 'blake-voice-of-the-devil-1790',
    });
    assert.equal(metric.voiceExemplar, 'blake-voice-of-the-devil-1790');
  });

  await t.test('is null when no exemplar was injected and on non-speaker phases', () => {
    assert.equal(makeMetric('speaker', { memberId: 'scholem' }).voiceExemplar, null);
    assert.equal(makeMetric('director', { round: 0 }).voiceExemplar, null);
  });

  // #370 wave 2 — same attribution need for secondary "tone-tuning" entries.
  await t.test('records secondary entry ids on a speaker metric', () => {
    const metric = makeMetric('speaker', {
      round: 0,
      memberId: 'william-blake',
      voiceExemplar: 'blake-voice-of-the-devil-1790',
      voiceExemplarSecondary: ['blake-letter-to-butts-1803'],
    });
    assert.deepEqual(metric.voiceExemplarSecondary, ['blake-letter-to-butts-1803']);
  });

  await t.test('is null when there were no secondary entries, not an empty array', () => {
    assert.equal(
      makeMetric('speaker', { memberId: 'scholem', voiceExemplarSecondary: [] }).voiceExemplarSecondary,
      null
    );
    assert.equal(makeMetric('speaker', { memberId: 'scholem' }).voiceExemplarSecondary, null);
  });
});

// #203: without this, whether the interruption signal is firing in real
// sessions is unobservable except by re-reading disposition prose by hand.
test('makeMetric — waitingOnMemberId attribution', async t => {
  await t.test('records the resolved target on a disposition metric', () => {
    const metric = makeMetric('disposition', { round: 0, memberId: 'yeats', waitingOnMemberId: 'waite' });
    assert.equal(metric.waitingOnMemberId, 'waite');
  });

  await t.test('is null when there is no target', () => {
    assert.equal(makeMetric('disposition', { memberId: 'yeats' }).waitingOnMemberId, null);
    assert.equal(makeMetric('speaker', { memberId: 'yeats' }).waitingOnMemberId, null);
  });
});

// #166 — same observability rationale as #203's waitingOnMemberId above,
// for how often cross-session residue actually accrues in real sessions.
test('makeMetric — residueNote attribution', async t => {
  await t.test('records the residue fragment written on a disposition metric', () => {
    const metric = makeMetric('disposition', { round: 0, memberId: 'yeats', residueNote: 'Grew wary of Crowley.' });
    assert.equal(metric.residueNote, 'Grew wary of Crowley.');
  });

  await t.test('is null when no fragment was written', () => {
    assert.equal(makeMetric('disposition', { memberId: 'yeats' }).residueNote, null);
    assert.equal(makeMetric('speaker', { memberId: 'yeats' }).residueNote, null);
  });
});

// #190 — the signal that a cache breakpoint actually paid off on a given
// call, not just a lower input_tokens count (which caching also produces,
// but which is indistinguishable from "this call was just smaller").
test('makeMetric — cache_read_input_tokens attribution', async t => {
  await t.test('captures cache_read_input_tokens off usage when present', () => {
    const metric = makeMetric('speaker', {
      usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 3200 },
    });
    assert.equal(metric.usage.cache_read_input_tokens, 3200);
  });

  await t.test('is null when usage does not carry it (no caching involved, or not yet GA in the response)', () => {
    const metric = makeMetric('speaker', { usage: { input_tokens: 50, output_tokens: 10 } });
    assert.equal(metric.usage.cache_read_input_tokens, null);
  });

  await t.test('usage itself stays null when no usage is given at all', () => {
    assert.equal(makeMetric('speaker', {}).usage, null);
  });
});

// #190 — prompt caching on the two prefixes every director/speaker call
// shares: the lodge-context system block, and (within a round, or across
// rounds until the session's slice(-6) window drops something) the
// conversation history. These pin the shape actually sent to the API, not
// just the pure split logic — a cache_control breakpoint in the wrong spot
// silently caches nothing rather than erroring.

test('buildCachedSystem', async t => {
  await t.test('splits into a cached lodge-context block and an uncached rest', () => {
    const blocks = buildCachedSystem(`${LODGE}\n\n---\n\nrest of the prompt`, LODGE);
    assert.deepEqual(blocks, [
      { type: 'text', text: LODGE, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '\n\n---\n\nrest of the prompt' },
    ]);
  });

  await t.test('returns just the cached block when the prefix is the whole string', () => {
    const blocks = buildCachedSystem(LODGE, LODGE);
    assert.deepEqual(blocks, [{ type: 'text', text: LODGE, cache_control: { type: 'ephemeral' } }]);
  });

  await t.test('falls back to the plain string when lodgeContext is not actually the prefix', () => {
    assert.equal(buildCachedSystem('something else entirely', LODGE), 'something else entirely');
  });

  await t.test('falls back to the plain string when no lodgeContext is given', () => {
    assert.equal(buildCachedSystem('a system prompt', undefined), 'a system prompt');
  });
});

test('withHistoryCacheControl', async t => {
  await t.test('marks only the last message, wrapping its string content as a cached text block', () => {
    const history = [
      { role: 'user', content: 'round 1 prompt' },
      { role: 'assistant', content: 'round 1 text' },
    ];
    const result = withHistoryCacheControl(history);
    assert.equal(result[0], history[0], 'earlier messages are untouched, not just equal');
    assert.deepEqual(result[1], {
      role: 'assistant',
      content: [{ type: 'text', text: 'round 1 text', cache_control: { type: 'ephemeral' } }],
    });
  });

  await t.test("does not mutate the caller's array or its messages", () => {
    const history = [{ role: 'user', content: 'hello' }];
    const original = JSON.parse(JSON.stringify(history));
    withHistoryCacheControl(history);
    assert.deepEqual(history, original);
  });

  await t.test('is a no-op on empty or missing history', () => {
    assert.deepEqual(withHistoryCacheControl([]), []);
    assert.deepEqual(withHistoryCacheControl(undefined), []);
  });

  await t.test('leaves already-structured content alone rather than double-wrapping it', () => {
    const history = [{ role: 'assistant', content: [{ type: 'text', text: 'already a block' }] }];
    const result = withHistoryCacheControl(history);
    assert.deepEqual(result[0].content, [{ type: 'text', text: 'already a block' }]);
  });
});

test('callDirector — cache_control wiring', async t => {
  await t.test('caches the lodge-context prefix of the system prompt', async () => {
    const client = fakeToolCallClient({ speakers: ['crowley'], reasoning: 'r' });
    await callDirector({
      client,
      model: 'test-model',
      system: `${LODGE}\n\n---\n\nround instructions`,
      conversationHistory: [],
      userMessage: 'go',
      presentIds: ['crowley'],
      minCount: 1,
      maxCount: 1,
      lodgeContext: LODGE,
    });
    assert.deepEqual(client.asked[0].system, [
      { type: 'text', text: LODGE, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '\n\n---\n\nround instructions' },
    ]);
  });

  await t.test('caches the tail of a shared conversation history', async () => {
    const client = fakeToolCallClient({ speakers: ['crowley'], reasoning: 'r' });
    const history = [
      { role: 'user', content: 'prior round' },
      { role: 'assistant', content: 'prior text' },
    ];
    await callDirector({
      client,
      model: 'test-model',
      system: LODGE,
      conversationHistory: history,
      userMessage: 'go',
      presentIds: ['crowley'],
      minCount: 1,
      maxCount: 1,
      lodgeContext: LODGE,
    });
    assert.deepEqual(client.asked[0].messages[1], {
      role: 'assistant',
      content: [{ type: 'text', text: 'prior text', cache_control: { type: 'ephemeral' } }],
    });
    assert.deepEqual(history[1], { role: 'assistant', content: 'prior text' }, "the caller's history is untouched");
  });
});

test('callSpeakerTurn — cache_control wiring', async t => {
  await t.test('caches the lodge-context prefix of the speaker system prompt', async () => {
    const client = fakeStreamingClient();
    await callSpeakerTurn({
      client,
      model: 'test-model',
      system: `${LODGE}\n\n---\n\nmember-specific prompt`,
      conversationHistory: [],
      userMessage: 'go',
      lodgeContext: LODGE,
    });
    assert.deepEqual(client.asked[0].system, [
      { type: 'text', text: LODGE, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '\n\n---\n\nmember-specific prompt' },
    ]);
  });

  await t.test('caches the tail of the shared round history', async () => {
    const client = fakeStreamingClient();
    const history = [
      { role: 'user', content: 'prior round' },
      { role: 'assistant', content: 'prior text' },
    ];
    await callSpeakerTurn({
      client,
      model: 'test-model',
      system: LODGE,
      conversationHistory: history,
      userMessage: 'go',
      lodgeContext: LODGE,
    });
    assert.deepEqual(client.asked[0].messages[1], {
      role: 'assistant',
      content: [{ type: 'text', text: 'prior text', cache_control: { type: 'ephemeral' } }],
    });
  });
});
