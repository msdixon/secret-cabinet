'use strict';

// runRound's beat loop, end to end (src/pipeline.js). Split out of pipeline.test.js for #629.

const test = require('node:test');
const assert = require('node:assert/strict');

const { splitIntoBeats, runRound, STOCK_LULL_NOTES } = require('../src/pipeline.js');
const record = require('../public/js/record.js');
const { textStream, failingStream, fakeConsultClient } = require('./helpers/fake-anthropic.js');
const { LODGE } = require('./helpers/pipeline-fixtures.js');

const SINGLE_MEMBER_ROSTER = [{ id: 'crowley', name: 'Crowley', file: 'crowley.md' }];
const loadMemberFile = () => "Crowley's character file.";

// Shared base args for every single-member-pool runRound integration test
// below (#244 passage end-causes, #355/#356 citation capture, #445 loader
// fallbacks and observability) — each spreads this and overrides only the
// one or two fields that test actually varies, rather than re-listing all
// twelve every time.
const RUNROUND_BASE_ARGS = {
  model: 'test-model',
  lodgeContext: LODGE,
  ROSTER: SINGLE_MEMBER_ROSTER,
  loadMemberFile,
  presentMemberIds: ['crowley'],
  artifact: null,
  notes: {},
  roundPrompt: 'Opening prompt',
  conversationHistory: [],
  speakerCount: 1,
  round: 0,
  disposition: {},
};

test('runRound — passage end-causes and beats (#244)', async t => {
  await t.test(
    'ends with endedBy "lull" and the director\'s own note when it judges the room winding down',
    async () => {
      // Single-member pool exhausts deterministically after 2 beats
      // (MAX_TURNS_PER_POOL_MEMBER), forcing exactly one re-consult — which
      // this fake answers with windingDown: true.
      const client = fakeConsultClient({
        windingDownOnConsult: [false, true],
        lullNote: 'The fire settles; Yeats refills his glass.',
      });
      const result = await runRound({ ...RUNROUND_BASE_ARGS, client });
      assert.equal(result.endedBy, 'lull');
      assert.equal(result.lullNote, 'The fire settles; Yeats refills his glass.');
      assert.equal(result.beats.length, 2);
      assert.deepEqual(
        result.beats.map(b => b.memberId),
        ['crowley', 'crowley']
      );
      assert.deepEqual(
        result.beats.map(b => b.text),
        ['A turn.', 'A turn.']
      );
    }
  );

  await t.test('falls back to a stock lull note when the director judges winding down but writes nothing', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [false, true], lullNote: null });
    const result = await runRound({ ...RUNROUND_BASE_ARGS, client });
    assert.equal(result.endedBy, 'lull');
    assert.ok(STOCK_LULL_NOTES.includes(result.lullNote));
  });

  await t.test(
    'defaults to endedBy "budget" (with a resolved stock lull note) when the director never judges a wind-down',
    async () => {
      const client = fakeConsultClient({ windingDownOnConsult: [false] });
      const result = await runRound({ ...RUNROUND_BASE_ARGS, client });
      // Short fixed speaker turns never spend BREATH_BUDGET_WORDS, so the
      // MAX_TOTAL_BEATS safety net is what actually ends this passage —
      // still 'budget', per runRound's single default for every non-lull exit.
      assert.equal(result.endedBy, 'budget');
      assert.ok(STOCK_LULL_NOTES.includes(result.lullNote));
      assert.ok(result.beats.length > 0);
    }
  );

  await t.test("includes the player's preceding turn as a beat under a stable identity (#354)", async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [true] });
    const result = await runRound({
      ...RUNROUND_BASE_ARGS,
      client,
      // The caller (server.js/lodge-prompts.resolvePlayerSpeakerId) resolves
      // the real memberId before runRound ever sees precedingTurn — here a
      // custom-name player, so the non-roster sentinel.
      precedingTurn: { speakerName: 'A Visitor', memberId: record.PLAYER_SPEAKER_ID, text: 'I have a question.' },
    });
    assert.deepEqual(result.beats[0], {
      memberId: record.PLAYER_SPEAKER_ID,
      speakerName: 'A Visitor',
      text: 'I have a question.',
      playerAuthored: true,
    });
  });

  await t.test('a precedingTurn with no memberId falls back to the non-roster sentinel, not null (#354)', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [true] });
    const result = await runRound({
      ...RUNROUND_BASE_ARGS,
      client,
      precedingTurn: { speakerName: 'A Visitor', text: 'I have a question.' },
    });
    assert.equal(result.beats[0].memberId, record.PLAYER_SPEAKER_ID);
  });

  await t.test(
    'marks the preceding-turn beat playerAuthored even when it carries a real roster memberId (#453)',
    async () => {
      // Playing *as* a member (rather than under a custom name) files the
      // beat under that member's real roster id -- exactly the case where,
      // without this marker, a misquote would read back indistinguishable
      // from the member's own words.
      const client = fakeConsultClient({ windingDownOnConsult: [true] });
      const result = await runRound({
        ...RUNROUND_BASE_ARGS,
        client,
        precedingTurn: { speakerName: 'Crowley', memberId: 'crowley', text: 'I never said that.' },
      });
      assert.equal(result.beats[0].memberId, 'crowley');
      assert.equal(result.beats[0].playerAuthored, true);
    }
  );

  await t.test('records a failed speaker turn as a beat with no text rather than dropping it (#354)', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [false, true] });
    let streamCalls = 0;
    const originalStream = client.messages.stream;
    // withOneRetry makes 2 stream() calls for a beat that fails outright —
    // fail both of the first beat's attempts (calls 1-2), then let every
    // later call (the second beat's single attempt) succeed normally.
    client.messages.stream = req => {
      streamCalls++;
      if (streamCalls <= 2) {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              throw new Error('network blip');
            },
          }),
          finalMessage: async () => {
            throw new Error('network blip');
          },
        };
      }
      return originalStream(req);
    };
    const result = await runRound({ ...RUNROUND_BASE_ARGS, client });
    // Two beats were attempted (spokenCounts still credits the failed one,
    // triggering the re-consult that ends the passage via lull): the failed
    // attempt first, recorded with no text and a failure marker rather than
    // silently omitted, then the surviving, successful one.
    assert.equal(result.beats.length, 2);
    assert.equal(result.beats[0].memberId, 'crowley');
    assert.equal(result.beats[0].text, '');
    assert.equal(result.beats[0].failed, true);
    assert.ok(result.beats[0].error);
    assert.equal(result.beats[1].text, 'A turn.');
    assert.equal(result.beats[1].failed, undefined);
    // The failed attempt contributed no text to the rolled-up passage either.
    assert.ok(result.fullRoundText.length > 0);
    assert.ok(!result.fullRoundText.includes('undefined'));
  });

  // #362: a member who declines the turn via the room's own action-only
  // idiom is recorded distinctly from both a spoken turn and a failed one.
  await t.test('records a passed turn as a distinct beat, not a failure, and keeps it in the transcript', async () => {
    const client = fakeConsultClient({ speakerText: '*lets the silence sit.*', windingDownOnConsult: [false] });
    const result = await runRound({ ...RUNROUND_BASE_ARGS, client });
    assert.equal(result.beats[0].memberId, 'crowley');
    assert.equal(result.beats[0].text, '*lets the silence sit.*');
    assert.equal(result.beats[0].passed, true);
    assert.equal(result.beats[0].failed, undefined);
    // Still a real beat in the rolled-up passage — a pass is not a gap.
    assert.match(result.fullRoundText, /lets the silence sit/);
  });

  await t.test('a turn with an action and real speech is not treated as a pass (#362)', async () => {
    const client = fakeConsultClient({
      speakerText: '*leans forward.*\nI have a great deal to say about this.',
      windingDownOnConsult: [false],
    });
    const result = await runRound({ ...RUNROUND_BASE_ARGS, client });
    assert.equal(result.beats[0].passed, undefined);
  });
});

// runRound's own top-of-file comment (#164, just above this function) already
// names this as a "known accepted risk": onChunk forwards each speaker's
// text live as it streams, so a first attempt that fails partway through
// (after some chunks already reached the client) followed by a successful
// retry can show the live view a garbled interleaving of the failed
// attempt's partial text and the retry's full text. The comment calls this
// "cosmetic and self-correcting ... not a data-integrity issue," on the
// theory that the client's finalize() flow re-renders from the authoritative
// settled text once the round completes. That theory was never actually
// exercised by a test -- every existing withOneRetry test (above, "records a
// failed speaker turn...") fails the first attempt before it ever yields a
// single chunk, so onChunk never sees the partial text this comment is about.
//
// Filed after a real session (2026-09-01) left a member's turn stuck on a
// blinking cursor with no text or voice, transcript otherwise clean --
// exactly the shape this comment predicts, but described as impossible to
// reach silently. This proves the premise is real and the "self-correcting"
// half doesn't hold in general: app.js's startStreamEntry (public/js/app.js,
// append()/onSpeakerDone()) tracks how many beats it already closed live
// against window.Beats.splitIntoBeats(buffer) -- the corrupted, growing
// buffer -- then on the server's speakerDone event slices that many beats
// off the *true* settled text and flushes only the remainder. That only
// produces the right result if the corrupted buffer's beats are a prefix of
// the true beats. They aren't: the corrupted buffer starts with the
// abandoned first attempt's own words, which appear nowhere in the retry.
test('runRound — a retried speaker turn streams corrupted content to onChunk (#521)', async t => {
  await t.test(
    "onChunk sees the failed first attempt's text glued to the retry's text, not just the retry",
    async () => {
      // Representative of a real mid-stream cutoff: the first attempt gets
      // partway through a sentence before the connection drops. Long enough
      // (>BEAT_WORD_THRESHOLD) that a real turn like this would already be
      // splitting into more than one beat by the time it dies.
      const abandonedFirstAttempt =
        'The first thing to understand about the wanga is that it predates every attempt to Christianize its power, and Hesketh-Bell himself could never decide whether he was describing sorcery or simply fear given a';
      // What the retry actually, successfully produces -- the only text
      // that ends up in the persisted transcript.
      const retryText =
        "Word for word, the true account is this: the wanga is neither purely African nor purely Christian in Hesketh-Bell's telling -- it is the argument itself, staged as an object.";

      const client = fakeConsultClient({
        windingDownOnConsult: [true],
        stream: (_req, n) => (n === 1 ? failingStream(abandonedFirstAttempt) : textStream(retryText)),
      });

      const chunks = [];
      const result = await runRound({ ...RUNROUND_BASE_ARGS, client, onChunk: chunk => chunks.push(chunk) });

      // The persisted beat is clean -- only the retry's text, exactly as
      // the pipeline.js comment claims.
      assert.equal(result.beats[0].text, retryText);
      assert.equal(result.beats[0].failed, undefined);

      // But what actually reached onChunk -- what app.js's buffer sees --
      // contains the abandoned first attempt's words too. This is the part
      // the "cosmetic, self-correcting" framing misses: nothing tells the
      // client to discard what it already has before the retry's chunks
      // start arriving.
      const liveBuffer = chunks.join('');
      assert.ok(
        liveBuffer.includes(abandonedFirstAttempt),
        "the abandoned first attempt's text reached the client via onChunk"
      );
      assert.ok(liveBuffer.includes(retryText), "the retry's text also reached the client via onChunk");

      // The mechanism that turns "garbled" into "permanently stuck": app.js
      // closes every beat but the last live by counting
      // window.Beats.splitIntoBeats(buffer) against this same corrupted
      // buffer, then on speakerDone slices that many beats off the *true*
      // settled text and flushes only what's left (public/js/app.js's
      // append()/onSpeakerDone, ~lines 872-916). That scheme only produces
      // the right result if the corrupted buffer's beats are a prefix of
      // the true beats. Prove they aren't: the corrupted buffer's beats
      // don't even start with the same words as the true beats, since the
      // abandoned attempt's sentence appears nowhere in the retry.
      const corruptedBeats = splitIntoBeats(liveBuffer);
      const trueBeats = splitIntoBeats(retryText);
      assert.notEqual(
        corruptedBeats[0],
        trueBeats[0],
        "the corrupted buffer's first beat is not a prefix of the true settled text's first beat -- " +
          'there is no closedBeats count that makes slicing the true beats produce the right remainder'
      );
    }
  );
});

// #521 fix: onSpeakerStart used to fire once per beat, before any attempt --
// so a retry's chunks arrived on the same onChunk stream as the abandoned
// first attempt's, with no signal telling the client to discard what it had.
// The fix re-fires onSpeakerStart before every attempt after the first, not
// just once per beat -- reusing the same `speaking` signal the client
// already treats as "reset the live buffer and start fresh" (see app.js's
// onSpeaking and witness.js's liveTypingStart). This test only checks the
// server side of that contract -- that onSpeakerStart is called once per
// attempt, in order, before that attempt's own onChunk output -- since
// asserting the client actually resets on it belongs to witness.test.js's
// own #521 coverage of liveTypingStart's self-eviction.
test('runRound — onSpeakerStart re-fires before a retry attempt, not just once per beat (#521)', async t => {
  await t.test(
    "one onSpeakerStart call per attempt, each strictly before that attempt's own onChunk output",
    async () => {
      // #521: a single-member pool still gets picked a second time after its
      // first beat (REPEAT_BACK_TO_BACK_WEIGHT is a discount, not a zero, and
      // MAX_TURNS_PER_POOL_MEMBER is 2 -- see pipeline-speaker.js), so a short
      // reply here would let the round run a second, unrelated beat and add a
      // third onSpeakerStart this test isn't about. Long enough to exhaust
      // BREATH_BUDGET_WORDS (1000) below MIN_WORDS_FOR_ANOTHER_BEAT (40) in one
      // beat instead, so the round ends right after the retried beat resolves.
      const retriedText = `Retried.${' word'.repeat(965)}`;
      const client = fakeConsultClient({
        windingDownOnConsult: [true],
        stream: (_req, n) => (n === 1 ? failingStream('Abandoned.') : textStream(retriedText)),
      });

      const events = []; // interleaved log of both callbacks, in call order
      const result = await runRound({
        ...RUNROUND_BASE_ARGS,
        client,
        onChunk: chunk => events.push({ type: 'chunk', chunk }),
        onSpeakerStart: memberId => events.push({ type: 'speaking', memberId }),
      });

      assert.equal(result.beats.length, 1, 'the retried beat exhausts the budget -- no second beat to muddy the count');
      assert.equal(result.beats[0].text, retriedText);

      const speakingIndices = events.map((e, i) => (e.type === 'speaking' ? i : -1)).filter(i => i !== -1);
      assert.equal(speakingIndices.length, 2, 'one onSpeakerStart per attempt -- the original and the retry');
      assert.equal(events[speakingIndices[0]].memberId, 'crowley');
      assert.equal(events[speakingIndices[1]].memberId, 'crowley');

      // The second onSpeakerStart must land before the retry's own chunk --
      // that ordering is what lets the client discard the abandoned attempt's
      // partial text before the retry's replacement text starts arriving on
      // the same onChunk callback, rather than racing it.
      const retriedChunkIndex = events.findIndex(e => e.type === 'chunk' && e.chunk === retriedText);
      assert.ok(
        retriedChunkIndex > speakingIndices[1],
        "the retry's own chunk must arrive after its onSpeakerStart, not before"
      );
    }
  );
});

test('runRound — citation capture piggybacked on the disposition call (#355)', async t => {
  const baseArgs = RUNROUND_BASE_ARGS;

  await t.test('attaches citations from the disposition call onto the beat that earned them', async () => {
    const client = fakeConsultClient({
      windingDownOnConsult: [true],
      dispositionInput: {
        reflection: 'Considering.',
        waitingOnMemberId: 'none',
        citations: [{ quote: 'a real quote', work: 'The Book of the Law', verdict: 'verified', note: 'It exists.' }],
      },
    });
    const result = await runRound({ ...baseArgs, client });
    assert.equal(result.beats[0].citations.length, 1);
    assert.equal(result.beats[0].citations[0].work, 'The Book of the Law');
  });

  await t.test('omits `citations` entirely from a beat that cited nothing — the common case', async () => {
    const client = fakeConsultClient({
      windingDownOnConsult: [true],
      dispositionInput: { reflection: 'Considering.', waitingOnMemberId: 'none' },
    });
    const result = await runRound({ ...baseArgs, client });
    assert.equal('citations' in result.beats[0], false);
  });

  await t.test(
    'validates a returned libraryMatch against loadLibraryCitationLookup, keeping a real match',
    async () => {
      const client = fakeConsultClient({
        windingDownOnConsult: [true],
        dispositionInput: {
          reflection: 'Considering.',
          waitingOnMemberId: 'none',
          citations: [{ quote: 'q', work: 'W', verdict: 'verified', note: 'n', libraryMatch: 'crowley-book' }],
        },
      });
      const result = await runRound({
        ...baseArgs,
        client,
        loadLibraryCitationLookup: () => ({ 'crowley-book': { title: 'The Book of the Law', source: '1904' } }),
      });
      assert.equal(result.beats[0].citations[0].libraryMatch, 'crowley-book');
    }
  );

  await t.test('nulls out a libraryMatch the injected library does not actually have', async () => {
    const client = fakeConsultClient({
      windingDownOnConsult: [true],
      dispositionInput: {
        reflection: 'Considering.',
        waitingOnMemberId: 'none',
        citations: [{ quote: 'q', work: 'W', verdict: 'verified', note: 'n', libraryMatch: 'not-a-real-entry' }],
      },
    });
    const result = await runRound({
      ...baseArgs,
      client,
      loadLibraryCitationLookup: () => ({ 'crowley-book': { title: 'The Book of the Law', source: '1904' } }),
    });
    assert.equal(result.beats[0].citations[0].libraryMatch, null);
  });

  await t.test(
    'degrades to no library context (never throws) when loadLibraryCitationLookup is not given',
    async () => {
      const client = fakeConsultClient({
        windingDownOnConsult: [true],
        dispositionInput: {
          reflection: 'Considering.',
          waitingOnMemberId: 'none',
          citations: [{ quote: 'q', work: 'W', verdict: 'verified', note: 'n' }],
        },
      });
      const result = await runRound({ ...baseArgs, client });
      assert.equal(result.beats[0].citations.length, 1);
    }
  );

  await t.test('degrades to no library context when loadLibraryCitationLookup itself throws', async () => {
    const client = fakeConsultClient({
      windingDownOnConsult: [true],
      dispositionInput: {
        reflection: 'Considering.',
        waitingOnMemberId: 'none',
        citations: [{ quote: 'q', work: 'W', verdict: 'verified', note: 'n', libraryMatch: 'crowley-book' }],
      },
    });
    const result = await runRound({
      ...baseArgs,
      client,
      loadLibraryCitationLookup: () => {
        throw new Error('library.json missing');
      },
    });
    assert.equal(result.beats[0].citations[0].libraryMatch, null);
  });

  // #356 — the weaker invoked-works tier, piggybacked on the same call.
  await t.test('attaches invokedWorks from the disposition call onto the beat that earned them', async () => {
    const client = fakeConsultClient({
      windingDownOnConsult: [true],
      dispositionInput: {
        reflection: 'Considering.',
        waitingOnMemberId: 'none',
        invokedWorks: [{ work: "Corbin's reading of Ibn Arabi", note: 'named in passing' }],
      },
    });
    const result = await runRound({ ...baseArgs, client });
    assert.equal(result.beats[0].invokedWorks.length, 1);
    assert.equal(result.beats[0].invokedWorks[0].work, "Corbin's reading of Ibn Arabi");
  });

  await t.test('omits `invokedWorks` entirely from a beat that invoked nothing — the common case', async () => {
    const client = fakeConsultClient({
      windingDownOnConsult: [true],
      dispositionInput: { reflection: 'Considering.', waitingOnMemberId: 'none' },
    });
    const result = await runRound({ ...baseArgs, client });
    assert.equal('invokedWorks' in result.beats[0], false);
  });
});

// #445 — the per-member cache loaders below (exemplarFor, secondaryExemplarsFor,
// residueFor, relationshipEdges) each wrap a disk read in try/catch for the
// same reason loadLibraryCitationLookup above does: a missing or malformed
// on-disk file must never cost a member their turn. One sub-test per loader,
// mirroring the "throws itself" citation cases just above.
test('runRound — per-member cache loaders degrade to no data rather than costing a turn (#445)', async t => {
  const baseArgs = RUNROUND_BASE_ARGS;

  await t.test('loadVoiceExemplar throwing does not fail the beat', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [false, true] });
    const result = await runRound({
      ...baseArgs,
      client,
      loadVoiceExemplar: () => {
        throw new Error('library.json malformed');
      },
    });
    assert.ok(result.beats.length > 0);
    assert.ok(result.beats.every(b => !b.failed));
  });

  await t.test('loadSecondaryVoiceExemplars throwing does not fail the beat', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [false, true] });
    const result = await runRound({
      ...baseArgs,
      client,
      loadSecondaryVoiceExemplars: () => {
        throw new Error('library.json malformed');
      },
    });
    assert.ok(result.beats.length > 0);
    assert.ok(result.beats.every(b => !b.failed));
  });

  await t.test('loadResidue throwing does not fail the beat', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [false, true] });
    const result = await runRound({
      ...baseArgs,
      client,
      loadResidue: () => {
        throw new Error('residue file malformed');
      },
    });
    assert.ok(result.beats.length > 0);
    assert.ok(result.beats.every(b => !b.failed));
  });

  await t.test('loadRelationshipEdges throwing does not fail the beat', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [false, true] });
    const result = await runRound({
      ...baseArgs,
      client,
      loadRelationshipEdges: () => {
        throw new Error('graph.json malformed');
      },
    });
    assert.ok(result.beats.length > 0);
    assert.ok(result.beats.every(b => !b.failed));
  });
});

// #445 — the rest of runRound's coverage gap: onMetric is never wired into
// any runRound fixture elsewhere in this file, so the metric-emission lines
// in generateBeat (speaker success/failure, disposition success) never ran;
// the best-effort disposition try/catch (#188 — "a disposition failure must
// not get reported as a failed speaker turn") and the residueNote merge it
// can produce were likewise never exercised end-to-end.
test('runRound — disposition-call observability and best-effort residue merge (#445)', async t => {
  const baseArgs = RUNROUND_BASE_ARGS;

  await t.test(
    'emits speaker and disposition metrics, and merges a returned residueNote into residueUpdates',
    async () => {
      const metrics = [];
      const client = fakeConsultClient({
        windingDownOnConsult: [true],
        dispositionInput: {
          reflection: 'Considering.',
          waitingOnMemberId: 'none',
          residueNote: "Noted the visitor's question for later.",
        },
      });
      const result = await runRound({ ...baseArgs, client, onMetric: m => metrics.push(m) });

      const speakerMetric = metrics.find(m => m.phase === 'speaker');
      assert.ok(speakerMetric);
      assert.equal(speakerMetric.memberId, 'crowley');
      assert.equal(speakerMetric.skipped, false);

      const dispositionMetric = metrics.find(m => m.phase === 'disposition');
      assert.ok(dispositionMetric);
      assert.equal(dispositionMetric.residueNote, "Noted the visitor's question for later.");

      assert.match(result.residueUpdates.crowley, /Noted the visitor's question for later\./);
    }
  );

  await t.test('a speaker call that fails after its retry emits a skipped metric with the error', async () => {
    const metrics = [];
    const client = fakeConsultClient({ windingDownOnConsult: [false, true] });
    let streamCalls = 0;
    const originalStream = client.messages.stream;
    // Same technique as the "records a failed speaker turn" test above: fail
    // only the first beat's two withOneRetry attempts, then let the rest of
    // the round proceed normally so it still ends via the director's lull.
    client.messages.stream = req => {
      streamCalls++;
      if (streamCalls <= 2) {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              throw new Error('network blip');
            },
          }),
          finalMessage: async () => {
            throw new Error('network blip');
          },
        };
      }
      return originalStream(req);
    };
    await runRound({ ...baseArgs, client, onMetric: m => metrics.push(m) });
    const speakerMetric = metrics.find(m => m.phase === 'speaker' && m.skipped);
    assert.ok(speakerMetric);
    assert.equal(speakerMetric.error, 'network blip');
    assert.equal(speakerMetric.memberId, 'crowley');
  });

  await t.test(
    'a disposition call that throws is swallowed — the beat still succeeds and the member carries their prior disposition forward',
    async () => {
      const client = fakeConsultClient({
        windingDownOnConsult: [true],
        dispositionError: new Error('disposition call failed'),
      });
      const metrics = [];
      const result = await runRound({ ...baseArgs, client, onMetric: m => metrics.push(m) });

      assert.ok(result.beats.length > 0);
      assert.ok(result.beats.every(b => !b.failed && b.text === 'A turn.'));

      const dispositionMetrics = metrics.filter(m => m.phase === 'disposition');
      assert.ok(dispositionMetrics.length > 0);
      assert.ok(dispositionMetrics.every(m => m.skipped === true && m.error === 'disposition call failed'));
      assert.deepEqual(result.residueUpdates, {});
    }
  );
});

// #445 — the loop's one fail-loud exit: every other way out of runRound
// (lull, budget exhaustion, an empty pool) still has *something* to save.
// This is the case where it doesn't — proving the throw, not just the
// individual-beat resilience the tests above cover, is reachable.
test('runRound — every speaker failing the round throws rather than saving an empty passage (#445)', async t => {
  await t.test('throws when every beat in the round fails', async () => {
    const client = fakeConsultClient({ windingDownOnConsult: [false, true] });
    // Unlike the single-failed-beat tests above, every stream() attempt
    // fails here — both beats a single-member pool gets before
    // MAX_TURNS_PER_POOL_MEMBER forces the re-consult that (per
    // windingDownOnConsult) ends the passage with roundSoFar still empty.
    client.messages.stream = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new Error('network blip');
        },
      }),
      finalMessage: async () => {
        throw new Error('network blip');
      },
    });
    await assert.rejects(runRound({ ...RUNROUND_BASE_ARGS, client }), /Every speaker failed this round/);
  });
});
