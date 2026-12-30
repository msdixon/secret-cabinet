'use strict';

// Speaker scheduling, prompts and residue (src/pipeline-speaker.js). Split out of pipeline.test.js for #629.
//
// #137 — first test tranche for pipeline.js's pure functions, per the scope
// addition on the issue (2026-08-06 state-of-app review). These are the
// scheduling primitives #164's word-budget beat loop made load-bearing:
// no API calls, no I/O, and CI exercised none of them until now. They also
// derisk the #194 rounds spike -- any restructuring of the beat loop wants
// these pinned first.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  pickNextSpeaker,
  isPoolExhausted,
  stripInternalBlankLines,
  countWords,
  isPassTurn,
  lengthTendencyOf,
  PRIORITY_RANK_DECAY,
  MAX_UNDER_HEARD_DEFICIT,
  poolAverageTurns,
  underHeardDeficit,
  VOICE_EXEMPLAR_WORD_BUDGET,
  SECONDARY_VOICE_EXEMPLAR_WORD_BUDGET,
  trimToWordBudget,
  buildVoiceExemplarSection,
  RESIDUE_MAX_CHARS,
  RESIDUE_NOTE_MAX_CHARS,
  RESIDUE_SEPARATOR,
  mergeResidue,
  buildResidueSection,
  buildSpeakerSystemPrompt,
  buildSpeakerUserMessage,
  shouldNudgeTangent,
} = require('../src/pipeline.js');
// #355 — citation-capture sizing constants live in tuning.js, not re-exported
// through pipeline.js's flat surface (see that file's own module.exports).
const { TANGENT_NUDGE_CHANCE, TYPICAL_TURN_WORDS } = require('../src/tuning.js');
const { words } = require('./helpers/pipeline-fixtures.js');

// pickNextSpeaker is weighted-random. Rather than seed a PRNG, sweep rng
// deterministically across [0,1) and count outcomes -- the resulting share
// per member IS the weight distribution, so these assertions describe the
// intended behaviour ("rare but real", "expansive gets more room") in the
// units the constants are written in.
function shareOf(memberId, args, samples = 2000) {
  let hits = 0;
  for (let i = 0; i < samples; i++) {
    const rng = () => (i + 0.5) / samples;
    if (pickNextSpeaker({ ...args, rng }) === memberId) hits++;
  }
  return hits / samples;
}

const counts = pairs => new Map(pairs);

test('lengthTendencyOf', async t => {
  // #512 phase 1: values below are scripts/derive-length-tendency.js's
  // output (average words/sentence in each member's #187 exemplar,
  // bucketed by quartile) — pinned here, not hand-picked. Crowley reads
  // 'terse' by that measure (short, declarative sentences in his own
  // authored excerpt), which is why he's the terse example below rather
  // than the pre-#512 'expansive' seed.
  await t.test('returns the derived tendency for a terse and an expansive member', () => {
    assert.equal(lengthTendencyOf('crowley'), 'terse');
    assert.equal(lengthTendencyOf('bruno'), 'expansive');
  });

  await t.test('defaults to medium for everyone in the interquartile middle, and for an unknown id', () => {
    assert.equal(lengthTendencyOf('scholem'), 'medium');
    assert.equal(lengthTendencyOf('yeats'), 'medium');
    assert.equal(lengthTendencyOf('nobody-by-this-id'), 'medium');
  });
});

test('isPoolExhausted', async t => {
  await t.test('is true only once every pool member has hit the 2-turn cap', () => {
    const pool = ['scholem', 'blavatsky'];
    assert.equal(
      isPoolExhausted(
        pool,
        counts([
          ['scholem', 2],
          ['blavatsky', 2],
        ])
      ),
      true
    );
    assert.equal(
      isPoolExhausted(
        pool,
        counts([
          ['scholem', 2],
          ['blavatsky', 1],
        ])
      ),
      false
    );
    assert.equal(isPoolExhausted(pool, counts([])), false);
  });

  await t.test('treats a member absent from spokenCounts as having spoken zero times', () => {
    assert.equal(isPoolExhausted(['scholem'], counts([])), false);
  });

  await t.test('counts above the cap still read as exhausted', () => {
    assert.equal(isPoolExhausted(['scholem'], counts([['scholem', 5]])), true);
  });

  await t.test('an empty pool is vacuously exhausted', () => {
    assert.equal(isPoolExhausted([], counts([])), true);
  });
});

test('pickNextSpeaker', async t => {
  await t.test('returns null when every pool member is at the cap, so the caller re-consults the director', () => {
    const picked = pickNextSpeaker({
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([
        ['scholem', 2],
        ['blavatsky', 2],
      ]),
      lastSpeakerId: 'blavatsky',
      remainingBudget: 500,
      rng: () => 0.5,
    });
    assert.equal(picked, null);
  });

  await t.test('never picks a member already at the cap', () => {
    const args = {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([['scholem', 2]]),
      lastSpeakerId: null,
      remainingBudget: 500,
    };
    assert.equal(shareOf('scholem', args), 0);
    assert.equal(shareOf('blavatsky', args), 1);
  });

  // These pools all put the member under test at rank 0 (pool[0]) and the
  // other candidate at rank 1, so #330's priority weighting (PRIORITY_RANK_DECAY
  // applied to the rank-1 candidate, 1x to rank 0) is baked into every
  // expected share below, not just the tests that name it explicitly.

  await t.test('speaking back-to-back is rare but possible (~12% against one fresh voice)', () => {
    const share = shareOf('scholem', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([['scholem', 1]]),
      lastSpeakerId: 'scholem',
      remainingBudget: 500,
    });
    // 0.12 / (0.12 + 1 * PRIORITY_RANK_DECAY)
    assert.ok(Math.abs(share - 0.13) < 0.01, `back-to-back share was ${share}`);
    assert.ok(share > 0, 'back-to-back must stay possible, not impossible');
  });

  await t.test('an earlier turn this round discounts a repeat more than a fresh voice', () => {
    const share = shareOf('scholem', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([['scholem', 1]]),
      // Someone outside the pool held the floor last, so neither candidate
      // carries the back-to-back penalty — this isolates the decay factor.
      lastSpeakerId: 'crowley',
      remainingBudget: 500,
    });
    // 0.45 / (0.45 + 1 * PRIORITY_RANK_DECAY) — discounted, but far likelier than the back-to-back case
    assert.ok(Math.abs(share - 0.36) < 0.01, `repeat-after-gap share was ${share}`);
  });

  await t.test('expansive voices are favoured while there is budget to spend', () => {
    // bruno is derived 'expansive' (see the lengthTendencyOf test above);
    // scholem is 'medium'.
    const share = shareOf('bruno', {
      pool: ['bruno', 'scholem'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 500,
    });
    // 1.35 / (1.35 + 1 * PRIORITY_RANK_DECAY)
    assert.ok(Math.abs(share - 0.628) < 0.01, `expansive share was ${share}`);
  });

  await t.test('below the low-budget threshold that preference inverts, so the round can close', () => {
    const args = {
      pool: ['bruno', 'scholem'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 100, // < LOW_BUDGET_WORDS (120)
    };
    // 1.35 * 0.4 = 0.54, against a medium voice's 1 * PRIORITY_RANK_DECAY
    const share = shareOf('bruno', args);
    assert.ok(Math.abs(share - 0.403) < 0.01, `low-budget expansive share was ${share}`);
    assert.ok(share < shareOf('scholem', args), 'terse-ish voices should win on a thin budget');
  });

  await t.test('always returns a member of the pool', () => {
    const pool = ['crowley', 'scholem', 'blavatsky'];
    for (let i = 0; i < 200; i++) {
      const picked = pickNextSpeaker({
        pool,
        spokenCounts: counts([['crowley', 1]]),
        lastSpeakerId: 'scholem',
        remainingBudget: 300,
        rng: () => i / 200,
      });
      assert.ok(pool.includes(picked), `picked ${picked}, which is not in the pool`);
    }
  });

  await t.test('an rng returning exactly 1 still lands on a real member (floating-point fallback)', () => {
    const picked = pickNextSpeaker({
      pool: ['crowley', 'scholem'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 500,
      rng: () => 1,
    });
    assert.equal(picked, 'scholem');
  });

  await t.test('an rng returning exactly 0 skips a first candidate already at the cap (#201)', () => {
    const picked = pickNextSpeaker({
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([['scholem', 2]]), // scholem is at MAX_TURNS_PER_POOL_MEMBER, weight 0
      lastSpeakerId: null,
      remainingBudget: 500,
      rng: () => 0,
    });
    assert.equal(picked, 'blavatsky');
  });

  // #203: a member privately waiting on the person who just spoke should be
  // meaningfully likelier to get the next beat — an interruption reading as
  // a character choice, not a scheduling accident.
  await t.test('a member waiting on the last speaker is weighted up by INTERRUPT_INTENT_WEIGHT (3x)', () => {
    const args = {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: 'crowley',
      remainingBudget: 500,
      disposition: { scholem: { waitingOnMemberId: 'crowley' } },
    };
    // 3 / (3 + 1 * PRIORITY_RANK_DECAY)
    const share = shareOf('scholem', args);
    assert.ok(Math.abs(share - 0.789) < 0.02, `waiting-on share was ${share}`);
  });

  await t.test('the boost only applies when the target actually just spoke', () => {
    const withoutMatch = shareOf('scholem', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: 'yeats', // not who scholem is waiting on
      remainingBudget: 500,
      disposition: { scholem: { waitingOnMemberId: 'crowley' } },
    });
    // 1 / (1 + 1 * PRIORITY_RANK_DECAY) — no interrupt boost, just rank 0 vs rank 1
    assert.ok(Math.abs(withoutMatch - 0.556) < 0.02, `unmatched-target share was ${withoutMatch}`);
  });

  await t.test('is a no-op with no disposition map, and tolerant of a member missing from it', () => {
    const args = {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: 'crowley',
      remainingBudget: 500,
    };
    // 1 / (1 + 1 * PRIORITY_RANK_DECAY)
    assert.ok(Math.abs(shareOf('scholem', args) - 0.556) < 0.02);
    assert.ok(Math.abs(shareOf('scholem', { ...args, disposition: {} }) - 0.556) < 0.02);
  });

  await t.test('a null lastSpeakerId (round-opening pick) never triggers the boost', () => {
    // A waitingOnMemberId can never equal null, but this guards the
    // `lastSpeakerId &&` short-circuit explicitly rather than by accident.
    const share = shareOf('scholem', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 500,
      disposition: { scholem: { waitingOnMemberId: null } },
    });
    // 1 / (1 + 1 * PRIORITY_RANK_DECAY)
    assert.ok(Math.abs(share - 0.556) < 0.02);
  });

  // #578: when the last speaker's own disposition reads as charged
  // ('happy' or 'angry'), a candidate who holds a charged tie to them
  // (rivalry/love/collaboration/intellectual-debt) is weighted up — the
  // room leaning toward the rival/lover/collaborator once the temperature
  // around the last speaker visibly spikes.
  await t.test(
    'a candidate with a charged tie to a charged last speaker is weighted up by RELATIONAL_CALLBACK_WEIGHT (2.2x)',
    () => {
      const args = {
        pool: ['scholem', 'blavatsky'],
        spokenCounts: counts([]),
        lastSpeakerId: 'crowley',
        remainingBudget: 500,
        disposition: { crowley: { reaction: 'angry' } },
        relationshipEdges: [{ source: 'scholem', target: 'crowley', type: 'rivalry', label: 'n/a' }],
      };
      // 2.2 / (2.2 + 1 * PRIORITY_RANK_DECAY)
      const share = shareOf('scholem', args);
      assert.ok(Math.abs(share - 0.733) < 0.02, `charged-tie share was ${share}`);
    }
  );

  await t.test('a neutral or absent reaction from the last speaker never triggers the callback boost', () => {
    const base = {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: 'crowley',
      remainingBudget: 500,
      relationshipEdges: [{ source: 'scholem', target: 'crowley', type: 'rivalry', label: 'n/a' }],
    };
    // 1 / (1 + 1 * PRIORITY_RANK_DECAY) in every case — no boost applied
    assert.ok(
      Math.abs(shareOf('scholem', { ...base, disposition: { crowley: { reaction: 'thinking' } } }) - 0.556) < 0.02
    );
    assert.ok(Math.abs(shareOf('scholem', { ...base, disposition: { crowley: { reaction: 'none' } } }) - 0.556) < 0.02);
    assert.ok(Math.abs(shareOf('scholem', { ...base, disposition: {} }) - 0.556) < 0.02);
    assert.ok(Math.abs(shareOf('scholem', base) - 0.556) < 0.02); // no disposition map at all
  });

  await t.test('a charged reaction with only a neutral/documentary tie never triggers the callback boost', () => {
    const share = shareOf('scholem', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: 'crowley',
      remainingBudget: 500,
      disposition: { crowley: { reaction: 'happy' } },
      relationshipEdges: [{ source: 'scholem', target: 'crowley', type: 'parallel', label: 'n/a' }],
    });
    // 1 / (1 + 1 * PRIORITY_RANK_DECAY) — parallel isn't a charged type
    assert.ok(Math.abs(share - 0.556) < 0.02, `neutral-tie share was ${share}`);
  });

  await t.test('degrades gracefully with no relationshipEdges given', () => {
    const share = shareOf('scholem', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: 'crowley',
      remainingBudget: 500,
      disposition: { crowley: { reaction: 'angry' } },
    });
    assert.ok(Math.abs(share - 0.556) < 0.02, `no-edges share was ${share}`);
  });

  await t.test(
    'named unspent business (INTERRUPT_INTENT_WEIGHT) wins over a merely charged tie for the same candidate',
    () => {
      const share = shareOf('scholem', {
        pool: ['scholem', 'blavatsky'],
        spokenCounts: counts([]),
        lastSpeakerId: 'crowley',
        remainingBudget: 500,
        disposition: { crowley: { reaction: 'angry' }, scholem: { waitingOnMemberId: 'crowley' } },
        relationshipEdges: [{ source: 'scholem', target: 'crowley', type: 'rivalry', label: 'n/a' }],
      });
      // 3 / (3 + 1 * PRIORITY_RANK_DECAY) — same as the plain INTERRUPT_INTENT_WEIGHT
      // case above, unmoved by the also-eligible callback boost.
      assert.ok(Math.abs(share - 0.789) < 0.02, `interrupt-over-callback share was ${share}`);
    }
  );

  // #330: the director's own priority order (pool[0] = highest priority) is
  // now a real factor in the draw, not just a shortlist. Isolate it from
  // every other weighting factor — same tendency, no repeats, no interrupt —
  // so this test fails on its own if the rank multiplier regresses.
  await t.test('the director-ranked candidate is meaningfully likelier to be drawn, all else equal (#330)', () => {
    const base = {
      pool: ['blavatsky', 'scholem', 'yeats', 'crowley', 'waite'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 500,
    };
    const topShare = shareOf('blavatsky', base); // rank 0
    const bottomShare = shareOf('waite', base); // rank 4
    // crowley is derived 'terse' (see the lengthTendencyOf test above), so
    // rank alone isn't a clean signal against it — the two seats actually
    // measured, blavatsky (rank 0) and waite (rank 4), are both 'medium',
    // isolating the rank effect from tendency.
    assert.ok(
      Math.abs(topShare / bottomShare - 1 / Math.pow(PRIORITY_RANK_DECAY, 4)) < 0.15,
      `top-vs-bottom ratio was ${topShare / bottomShare}, expected ~${1 / Math.pow(PRIORITY_RANK_DECAY, 4)}`
    );
    assert.ok(topShare > bottomShare, 'the top-ranked candidate should be drawn more often than the bottom-ranked one');
  });

  // #352: the meeting-level counterweight. Every test above passes no
  // `meetingTurns` at all, which is itself the first assertion here — the
  // boost has to be exactly inert without a ledger, since that is what a
  // session predating #244's `beats` (and the prototype route) will always
  // hand it.
  await t.test('is exactly inert with no ledger, an empty ledger, or an all-equal one', () => {
    const base = {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 500,
    };
    // 1 / (1 + 1 * PRIORITY_RANK_DECAY), the same share every pre-#352 test asserts
    assert.ok(Math.abs(shareOf('scholem', base) - 0.556) < 0.02);
    assert.ok(Math.abs(shareOf('scholem', { ...base, meetingTurns: {} }) - 0.556) < 0.02);
    assert.ok(Math.abs(shareOf('scholem', { ...base, meetingTurns: { scholem: 3, blavatsky: 3 } }) - 0.556) < 0.02);
  });

  await t.test('a member who has not spoken tonight is boosted against one who has', () => {
    const base = {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 500,
    };
    // Pool average 1; scholem's deficit 0, blavatsky's 1 -> 1.8x on the
    // rank-1 seat: 1 / (1 + 1.8 * PRIORITY_RANK_DECAY)
    const share = shareOf('scholem', { ...base, meetingTurns: { scholem: 2, blavatsky: 0 } });
    assert.ok(Math.abs(share - 0.41) < 0.02, `under-heard share was ${share}`);
    // ...and the direction is what matters: rank 0 has gone from favoured to
    // outdrawn by the silent member below it.
    assert.ok(share < 0.5, 'a silent rank-1 member should outdraw a talkative rank-0 one');
  });

  await t.test('the deficit is fractional, so pressure builds smoothly rather than stepping at whole turns', () => {
    const shares = [0, 1, 2, 3].map(
      turns =>
        1 -
        shareOf('scholem', {
          pool: ['scholem', 'blavatsky'],
          spokenCounts: counts([]),
          lastSpeakerId: null,
          remainingBudget: 500,
          meetingTurns: { scholem: turns, blavatsky: 0 },
        })
    );
    for (let i = 1; i < shares.length; i++) {
      assert.ok(shares[i] > shares[i - 1], `blavatsky's share should keep rising: ${shares.join(', ')}`);
    }
  });

  await t.test('the deficit is capped, so one runaway talker cannot make every other seat a certainty', () => {
    const capped = shareOf('blavatsky', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      // Pool average 20; blavatsky's raw deficit is 20, clamped to 3.
      remainingBudget: 500,
      meetingTurns: { scholem: 40, blavatsky: 0 },
    });
    // 1.8^3 * PRIORITY_RANK_DECAY / (1 + 1.8^3 * PRIORITY_RANK_DECAY)
    assert.ok(Math.abs(capped - 0.823) < 0.02, `capped share was ${capped}`);
    assert.ok(capped < 1, 'a boost, never a forced pick');
    assert.equal(underHeardDeficit('blavatsky', { scholem: 40 }, 20), MAX_UNDER_HEARD_DEFICIT);
  });

  await t.test('a member at the turn cap stays unpickable however long they have been silent overall', () => {
    // The cap is a hard zero, applied before any weighting — the boost must
    // not resurrect a member who has already taken their two turns this
    // passage just because the meeting owes them.
    const share = shareOf('scholem', {
      pool: ['scholem', 'blavatsky'],
      spokenCounts: counts([['scholem', 2]]),
      lastSpeakerId: null,
      remainingBudget: 500,
      meetingTurns: { scholem: 0, blavatsky: 30 },
    });
    assert.equal(share, 0);
  });

  await t.test('poolAverageTurns reads only the pool, ignoring members not shortlisted tonight', () => {
    // Deliberate: this function can only draw from the pool, so a silent
    // member the director never shortlisted must not drag the average down
    // and inflate everyone else's deficit. Getting *them* a turn is the
    // director half of #352 (buildTurnLedgerBlock), not this half.
    assert.equal(poolAverageTurns(['a', 'b'], { a: 3, b: 1, someone_else: 0 }), 2);
    assert.equal(poolAverageTurns(['a', 'b'], null), 0);
    assert.equal(poolAverageTurns([], { a: 3 }), 0);
  });

  await t.test('an unranked (unordered) pool still sums to a valid distribution', () => {
    // Pool order is the only signal for rank — a single-member pool has no
    // rank-1+ neighbor to be discounted against, so it should draw exactly
    // as often as an unweighted pick (this is really a sanity check that the
    // rank multiplier can't zero out or distort a trivial pool).
    const share = shareOf('scholem', {
      pool: ['scholem'],
      spokenCounts: counts([]),
      lastSpeakerId: null,
      remainingBudget: 500,
    });
    assert.equal(share, 1);
  });
});

test('buildSpeakerUserMessage', async t => {
  const member = { id: 'yeats', name: 'W.B. Yeats' };

  await t.test('adds no interruption note when interruptingName is absent', () => {
    const message = buildSpeakerUserMessage({ roundPrompt: 'Discuss.', roundSoFarText: '', member });
    assert.doesNotMatch(message, /unfinished business/);
  });

  await t.test('tells the speaker they are cutting in, and leaves the choice open', () => {
    const message = buildSpeakerUserMessage({
      roundPrompt: 'Discuss.',
      roundSoFarText: 'Crowley\nSome point.',
      member,
      interruptingName: 'Aleister Crowley',
    });
    assert.match(message, /unfinished business with Aleister Crowley, who just spoke/);
    assert.match(message, /mid-stride/);
    assert.match(message, /fine to let it pass/);
  });

  // #513: the tangent/brevity nudge is off by default and only appears when
  // the caller explicitly rolls true — buildSpeakerUserMessage itself does
  // not roll the coin, shouldNudgeTangent (tested below) does.
  await t.test('adds no tangent note when tangentNudge is absent', () => {
    const message = buildSpeakerUserMessage({ roundPrompt: 'Discuss.', roundSoFarText: '', member });
    assert.doesNotMatch(message, /doesn't need to build a case/);
  });

  await t.test('invites a short/tangent/citation-free turn when tangentNudge is true', () => {
    const message = buildSpeakerUserMessage({
      roundPrompt: 'Discuss.',
      roundSoFarText: '',
      member,
      tangentNudge: true,
    });
    assert.match(message, /doesn't need to build a case or reach for a citation/);
    assert.match(message, /tangent/);
  });

  await t.test('stacks with the interruption note rather than replacing it', () => {
    const message = buildSpeakerUserMessage({
      roundPrompt: 'Discuss.',
      roundSoFarText: 'Crowley\nSome point.',
      member,
      interruptingName: 'Aleister Crowley',
      tangentNudge: true,
    });
    assert.match(message, /doesn't need to build a case/);
    assert.match(message, /unfinished business with Aleister Crowley/);
  });

  // #539: the uncrowded budget hint used to leave "how long" entirely
  // unconstrained ("as valid a turn as a long one" with no number). Names
  // TYPICAL_TURN_WORDS explicitly, same "concrete number beats vague
  // abstraction" precedent as CROWDED_WORDS_PER_VOICE's own rationale.
  await t.test('names TYPICAL_TURN_WORDS in the uncrowded budget hint', () => {
    const message = buildSpeakerUserMessage({
      roundPrompt: 'Discuss.',
      roundSoFarText: '',
      member,
      remainingBudgetWords: 900,
      unheardCount: 0,
    });
    assert.match(message, new RegExp(`Most turns land around ${TYPICAL_TURN_WORDS} words`));
  });
});

// #513: a per-beat coin flip, deliberately independent of budget/persona —
// see tuning.js's TANGENT_NUDGE_CHANCE for the rationale. Swept the same way
// pickNextSpeaker's weighted draws are above: a deterministic rng sweep
// stands in for a distribution check without seeding a real PRNG.
test('shouldNudgeTangent', async t => {
  await t.test('true below the configured chance, false at or above it', () => {
    assert.equal(shouldNudgeTangent({ rng: () => TANGENT_NUDGE_CHANCE - 0.001 }), true);
    assert.equal(shouldNudgeTangent({ rng: () => TANGENT_NUDGE_CHANCE }), false);
    assert.equal(shouldNudgeTangent({ rng: () => 0.999 }), false);
  });

  await t.test('lands true roughly TANGENT_NUDGE_CHANCE of the time across a swept range', () => {
    const samples = 1000;
    let hits = 0;
    for (let i = 0; i < samples; i++) {
      const rng = () => (i + 0.5) / samples;
      if (shouldNudgeTangent({ rng })) hits++;
    }
    assert.equal(hits / samples, TANGENT_NUDGE_CHANCE);
  });

  await t.test('defaults to Math.random when no rng is supplied', () => {
    assert.doesNotThrow(() => shouldNudgeTangent());
  });
});

test('countWords', async t => {
  await t.test('counts whitespace-separated words', () => {
    assert.equal(countWords('the room falls silent'), 4);
  });

  await t.test('empty and whitespace-only text is zero, not one', () => {
    assert.equal(countWords(''), 0);
    assert.equal(countWords('   \n\t  '), 0);
  });

  await t.test('collapses runs of whitespace and newlines', () => {
    assert.equal(countWords('  one   two\n\nthree\tfour  '), 4);
  });
});

// #362 — the detector for a passed turn: nothing but the room's existing
// action-line idiom, and nothing else.
test('isPassTurn', async t => {
  await t.test('a bare action line, alone, is a pass', () => {
    assert.equal(isPassTurn('*lets the silence sit.*'), true);
  });

  await t.test('surrounding whitespace does not defeat it', () => {
    assert.equal(isPassTurn('  \n*lets the silence sit.*\n  '), true);
  });

  await t.test('an action followed by real speech is not a pass — the member spoke', () => {
    assert.equal(isPassTurn('*leans back.*\nActually, I have quite a lot to say.'), false);
  });

  await t.test('speech with no action at all is not a pass', () => {
    assert.equal(isPassTurn('I disagree entirely.'), false);
  });

  await t.test('two action lines are not a pass — the format is exactly one, and only one', () => {
    assert.equal(isPassTurn('*shrugs.*\n*looks away.*'), false);
  });

  await t.test('an empty or whitespace-only turn is not a pass — that is a different, undiagnosed case', () => {
    assert.equal(isPassTurn(''), false);
    assert.equal(isPassTurn('   '), false);
  });

  await t.test('a bare asterisk pair with nothing inside is not a pass', () => {
    assert.equal(isPassTurn('**'), false);
    assert.equal(isPassTurn('* *'), false);
  });
});

test('stripInternalBlankLines', async t => {
  await t.test('collapses a blank line so a multi-paragraph turn does not fragment into unattributed bubbles', () => {
    assert.equal(stripInternalBlankLines('First beat.\n\nSecond beat.'), 'First beat.\nSecond beat.');
  });

  await t.test('collapses a run of blank lines, or a whitespace-only line, to one break', () => {
    assert.equal(stripInternalBlankLines('a\n\n\n\nb'), 'a\nb');
    assert.equal(stripInternalBlankLines('a\n   \nb'), 'a\nb');
    assert.equal(stripInternalBlankLines('a\n\t\nb'), 'a\nb');
  });

  await t.test('leaves single line breaks alone — those are the sanctioned pause', () => {
    assert.equal(stripInternalBlankLines('a\nb\nc'), 'a\nb\nc');
  });

  await t.test('leaves text with no blank lines untouched', () => {
    const text = '*She sets down the glass.* The point is not the ritual.';
    assert.equal(stripInternalBlankLines(text), text);
  });
});

// #187 — the voice-register exemplar. Two things are load-bearing and both
// are pinned here rather than trusted to prompt compliance: the word budget
// (this text is paid for in input tokens on every speaker beat) and the
// graceful-degradation path (12 of 33 members have no authored library
// entry, and their prompt must come out byte-identical to the pre-#187 one).

test('trimToWordBudget', async t => {
  await t.test('returns text under budget untouched, with no elision marker', () => {
    const text = 'Energy is Eternal Delight.';
    assert.equal(trimToWordBudget(text, 300), text);
  });

  await t.test('handles empty, whitespace-only, and missing input', () => {
    assert.equal(trimToWordBudget('', 300), '');
    assert.equal(trimToWordBudget('   \n\n  ', 300), '');
    assert.equal(trimToWordBudget(undefined, 300), '');
    assert.equal(trimToWordBudget(null, 300), '');
  });

  await t.test('keeps whole paragraphs and marks the elision', () => {
    const text = `${words(10)}\n\n${words(10)}\n\n${words(10)}`;
    const trimmed = trimToWordBudget(text, 25);
    assert.equal(trimmed, `${words(10)}\n\n${words(10)}\n\n[…]`);
  });

  await t.test('never exceeds the budget in words (excluding the marker)', () => {
    const text = `${words(40)}\n\n${words(40)}\n\n${words(40)}`;
    const trimmed = trimToWordBudget(text, 100).replace('[…]', '');
    assert.ok(countWords(trimmed) <= 100, `${countWords(trimmed)} words > 100`);
  });

  await t.test('falls back to whole sentences when the first paragraph alone overruns', () => {
    const text = 'One two three. Four five six. Seven eight nine.';
    assert.equal(trimToWordBudget(text, 7), 'One two three. Four five six. […]');
  });

  await t.test('hard-cuts a single sentence longer than the whole budget', () => {
    // Verse without terminal punctuation reaches this path too.
    const trimmed = trimToWordBudget(words(50), 10);
    assert.equal(trimmed, `${words(10)} […]`);
  });
});

test('buildVoiceExemplarSection', async t => {
  const exemplar = {
    id: 'blake-voice-of-the-devil-1790',
    title: 'The Voice of the Devil',
    source: 'The Marriage of Heaven and Hell',
    date: '1790',
    translated: false,
    text: 'Energy is the only life and is from the Body.',
  };

  await t.test('returns an empty string for a member with no entry', () => {
    assert.equal(buildVoiceExemplarSection(null), '');
    assert.equal(buildVoiceExemplarSection(undefined), '');
    assert.equal(buildVoiceExemplarSection({ title: 'Untitled', text: '' }), '');
    assert.equal(buildVoiceExemplarSection({ title: 'Untitled', text: '   ' }), '');
  });

  await t.test('carries the excerpt and its provenance', () => {
    const section = buildVoiceExemplarSection({ ...exemplar, source: 'Complete Writings' });
    assert.match(section, /Energy is the only life and is from the Body\./);
    assert.match(section, /The Voice of the Devil — Complete Writings — 1790/);
  });

  await t.test('does not print the source twice when the title already names it', () => {
    // True of 11 of the 21 real entries — e.g. title "The Voice of the Devil
    // — The Marriage of Heaven and Hell" over source "The Marriage of Heaven
    // and Hell".
    const section = buildVoiceExemplarSection({
      ...exemplar,
      title: 'The Voice of the Devil — The Marriage of Heaven and Hell',
    });
    assert.match(section, /The Voice of the Devil — The Marriage of Heaven and Hell — 1790/);
    assert.equal(section.match(/The Marriage of Heaven and Hell/g).length, 1);
  });

  await t.test('frames it as register, not subject matter', () => {
    const section = buildVoiceExemplarSection(exemplar);
    assert.match(section, /govern \*how\* you speak tonight, never \*what\*/);
    assert.match(section, /Do not quote it, cite it, allude to it/);
  });

  await t.test('adds the translator caveat only when the entry is a translation', () => {
    assert.doesNotMatch(buildVoiceExemplarSection(exemplar), /translator's/);
    assert.match(
      buildVoiceExemplarSection({ ...exemplar, translated: true }),
      /The English here is a translator's, not yours/
    );
  });

  await t.test('trims an over-budget excerpt to the shared budget', () => {
    const section = buildVoiceExemplarSection({ ...exemplar, text: words(VOICE_EXEMPLAR_WORD_BUDGET + 200) });
    assert.match(section, /\[…\]/);
    assert.ok(countWords(section) < VOICE_EXEMPLAR_WORD_BUDGET + 200);
  });

  // #370 wave 2 — a member can now have a secondary, "tone-tuning" entry
  // (a different-genre text) alongside the primary exemplar above.
  const secondaryExemplar = {
    id: 'blake-letter-to-butts-1803',
    title: 'Corporeal Friends Are Spiritual Enemies',
    source: 'The Letters of William Blake',
    date: '1803',
    translated: false,
    text: 'There is no medium or middle state.',
  };

  await t.test('omits the secondary block entirely when there are no secondary entries', () => {
    assert.equal(buildVoiceExemplarSection(exemplar), buildVoiceExemplarSection(exemplar, []));
    assert.doesNotMatch(buildVoiceExemplarSection(exemplar, []), /second page/);
    assert.doesNotMatch(buildVoiceExemplarSection(exemplar, undefined), /second page/);
  });

  await t.test('a member with no primary entry gets nothing, even with secondary entries present', () => {
    // Never fabricate a primary out of a secondary — see loadVoiceExemplar's
    // own contract, unchanged by this addition.
    assert.equal(buildVoiceExemplarSection(null, [secondaryExemplar]), '');
  });

  await t.test('appends the secondary excerpt and its provenance after the primary section', () => {
    const section = buildVoiceExemplarSection(exemplar, [secondaryExemplar]);
    assert.match(section, /Energy is the only life and is from the Body\./);
    assert.match(section, /There is no medium or middle state\./);
    assert.match(section, /Corporeal Friends Are Spiritual Enemies — The Letters of William Blake — 1803/);
    assert.ok(section.indexOf('Energy is the only life') < section.indexOf('There is no medium'));
  });

  await t.test('frames the secondary text as supplementary, not a competing exemplar', () => {
    const section = buildVoiceExemplarSection(exemplar, [secondaryExemplar]);
    assert.match(section, /doesn't replace the passage above/);
    assert.match(section, /Weight it lighter than the passage above/);
  });

  await t.test('trims each secondary excerpt to its own, smaller budget', () => {
    const section = buildVoiceExemplarSection(exemplar, [
      { ...secondaryExemplar, text: words(SECONDARY_VOICE_EXEMPLAR_WORD_BUDGET + 200) },
    ]);
    assert.match(section, /\[…\]/);
    assert.ok(SECONDARY_VOICE_EXEMPLAR_WORD_BUDGET < VOICE_EXEMPLAR_WORD_BUDGET);
  });

  await t.test('adds its own translator caveat, independent of the primary entry', () => {
    const untranslatedPrimary = buildVoiceExemplarSection(exemplar, [{ ...secondaryExemplar, translated: true }]);
    assert.doesNotMatch(untranslatedPrimary.split('second page')[0], /translator's/);
    assert.match(untranslatedPrimary, /The English here is a translator's, not yours/);
  });

  await t.test('renders more than one secondary entry, each with its own provenance', () => {
    const section = buildVoiceExemplarSection(exemplar, [
      secondaryExemplar,
      { ...secondaryExemplar, id: 'other', title: 'Another Page', text: 'A second secondary passage.' },
    ]);
    assert.match(section, /Corporeal Friends Are Spiritual Enemies/);
    assert.match(section, /Another Page/);
    assert.match(section, /A second secondary passage\./);
  });
});

// #166 — cross-session residue. mergeResidue is the load-bearing piece: it's
// the only thing standing between "small, capped drift" and an unbounded
// per-member file that grows for the life of the app, so its cap behaviour
// and its never-cut-mid-fragment guarantee are pinned here rather than
// trusted to review. See docs/AXES.md's Axis 4 for why the cap is deliberately
// not larger than #188's disposition cap.
test('mergeResidue', async t => {
  await t.test('starts fresh residue from a first note when there is no prior text', () => {
    assert.equal(mergeResidue('', 'Grew wary of Crowley.'), 'Grew wary of Crowley.');
    assert.equal(mergeResidue(null, 'Grew wary of Crowley.'), 'Grew wary of Crowley.');
    assert.equal(mergeResidue(undefined, 'Grew wary of Crowley.'), 'Grew wary of Crowley.');
  });

  await t.test('is a no-op that returns the prior text untouched when there is no new note', () => {
    assert.equal(mergeResidue('Grew wary of Crowley.', ''), 'Grew wary of Crowley.');
    assert.equal(mergeResidue('Grew wary of Crowley.', null), 'Grew wary of Crowley.');
    assert.equal(mergeResidue('Grew wary of Crowley.', '   '), 'Grew wary of Crowley.');
  });

  await t.test('appends a new fragment onto prior residue, separated', () => {
    const merged = mergeResidue('Grew wary of Crowley.', 'Warmed to Yeats.');
    assert.equal(merged, `Grew wary of Crowley.${RESIDUE_SEPARATOR}Warmed to Yeats.`);
  });

  await t.test('hard-truncates an over-long single note before it ever reaches the merge', () => {
    const overlong = 'x'.repeat(RESIDUE_NOTE_MAX_CHARS + 100);
    const merged = mergeResidue('', overlong);
    assert.equal(merged.length, RESIDUE_NOTE_MAX_CHARS);
  });

  await t.test('never exceeds RESIDUE_MAX_CHARS, dropping whole fragments from the oldest end', () => {
    let residue = '';
    for (let i = 0; i < 20; i++) {
      residue = mergeResidue(residue, `Fragment number ${i}, concrete and specific to that evening.`);
      assert.ok(residue.length <= RESIDUE_MAX_CHARS, `over cap at i=${i}: ${residue.length} chars`);
    }
  });

  await t.test('keeps only whole fragments — never cuts one mid-sentence to fit the cap', () => {
    let residue = '';
    for (let i = 0; i < 20; i++) {
      residue = mergeResidue(residue, `Fragment number ${i}, concrete and specific to that evening.`);
    }
    for (const fragment of residue.split(RESIDUE_SEPARATOR)) {
      assert.match(fragment, /^Fragment number \d+, concrete and specific to that evening\.$/);
    }
  });

  await t.test('keeps the most recent fragments, not the oldest, once the cap is hit', () => {
    let residue = '';
    for (let i = 0; i < 20; i++) {
      residue = mergeResidue(residue, `Fragment number ${i}, concrete and specific to that evening.`);
    }
    assert.match(residue, /Fragment number 19,/);
    assert.doesNotMatch(residue, /Fragment number 0,/);
  });
});

test('buildResidueSection', async t => {
  await t.test('returns an empty string for a member with no residue yet', () => {
    assert.equal(buildResidueSection(''), '');
    assert.equal(buildResidueSection(null), '');
    assert.equal(buildResidueSection(undefined), '');
    assert.equal(buildResidueSection('   '), '');
  });

  await t.test('carries the residue text', () => {
    const section = buildResidueSection("Grew wary of Crowley's charm.");
    assert.match(section, /Grew wary of Crowley's charm\./);
  });

  // Rung (a) of #195's ladder: no claim of recall may ever reach the
  // prompt, or this stops being residue and becomes rung (b) dream-memory.
  await t.test('frames it explicitly as not-memory, never a claim of recall', () => {
    const section = buildResidueSection('Grew wary of Crowley.');
    assert.match(section, /This is not memory\./);
    assert.match(section, /you would honestly deny remembering any of them/);
    assert.match(section, /never mention it, explain it, or gesture at where it comes from/);
  });
});

test('buildSpeakerSystemPrompt — voice exemplar wiring', async t => {
  const base = {
    lodgeContext: 'LODGE CONTEXT',
    member: { id: 'william-blake', name: 'Blake', file: 'william-blake.md' },
    artifact: null,
    notes: {},
    loadMemberFile: () => '# BLAKE\n\n## HOW YOU SPEAK\n\nAphoristic.',
  };
  const exemplar = {
    id: 'blake-voice-of-the-devil-1790',
    title: 'The Voice of the Devil',
    source: 'The Marriage of Heaven and Hell',
    date: '1790',
    translated: false,
    text: 'Energy is Eternal Delight.',
  };

  await t.test('a member without an entry gets the exact pre-#187 prompt', () => {
    const withoutArg = buildSpeakerSystemPrompt(base);
    assert.equal(buildSpeakerSystemPrompt({ ...base, voiceExemplar: null }), withoutArg);
    assert.doesNotMatch(withoutArg, /HOW YOU ACTUALLY WRITE/);
  });

  await t.test('a member with an entry gets the exemplar section', () => {
    const prompt = buildSpeakerSystemPrompt({ ...base, voiceExemplar: exemplar });
    assert.match(prompt, /HOW YOU ACTUALLY WRITE — A PAGE IN YOUR OWN HAND/);
    assert.match(prompt, /Energy is Eternal Delight\./);
  });

  // #370 wave 2 — secondaryVoiceExemplars wiring, threaded straight through
  // to buildVoiceExemplarSection (see that function's own tests for the
  // rendering behavior).
  await t.test('omitting secondaryVoiceExemplars gets the exact pre-#370-wave-2 prompt', () => {
    const withoutArg = buildSpeakerSystemPrompt({ ...base, voiceExemplar: exemplar });
    assert.equal(
      buildSpeakerSystemPrompt({ ...base, voiceExemplar: exemplar, secondaryVoiceExemplars: [] }),
      withoutArg
    );
    assert.equal(
      buildSpeakerSystemPrompt({ ...base, voiceExemplar: exemplar, secondaryVoiceExemplars: undefined }),
      withoutArg
    );
  });

  await t.test('a member with a secondary entry gets it appended inside the exemplar section', () => {
    const prompt = buildSpeakerSystemPrompt({
      ...base,
      voiceExemplar: exemplar,
      secondaryVoiceExemplars: [
        {
          id: 'blake-letter-to-butts-1803',
          title: 'Corporeal Friends Are Spiritual Enemies',
          source: 'The Letters of William Blake',
          date: '1803',
          translated: false,
          text: 'There is no medium or middle state.',
        },
      ],
    });
    assert.match(prompt, /Energy is Eternal Delight\./);
    assert.match(prompt, /There is no medium or middle state\./);
  });

  await t.test("the exemplar sits after the character file and before tonight's disposition", () => {
    const prompt = buildSpeakerSystemPrompt({
      ...base,
      voiceExemplar: exemplar,
      disposition: { text: 'Irritated by Crowley.', waitingOnMemberId: null },
    });
    assert.ok(prompt.indexOf('HOW YOU SPEAK') < prompt.indexOf('HOW YOU ACTUALLY WRITE'));
    assert.ok(prompt.indexOf('HOW YOU ACTUALLY WRITE') < prompt.indexOf('YOUR PRIVATE STATE TONIGHT'));
    assert.ok(prompt.indexOf('YOUR PRIVATE STATE TONIGHT') < prompt.indexOf('YOUR TURN RIGHT NOW'));
  });

  // #166 — residue wiring, extending the same ordering test.
  await t.test('a member without residue gets the exact pre-#166 prompt', () => {
    const withoutArg = buildSpeakerSystemPrompt(base);
    assert.equal(buildSpeakerSystemPrompt({ ...base, residue: '' }), withoutArg);
    assert.equal(buildSpeakerSystemPrompt({ ...base, residue: null }), withoutArg);
    assert.doesNotMatch(withoutArg, /WHAT LINGERS/);
  });

  await t.test('a member with residue gets the residue section', () => {
    const prompt = buildSpeakerSystemPrompt({ ...base, residue: "Grew wary of Crowley's charm." });
    assert.match(prompt, /WHAT LINGERS, THOUGH YOU COULDN'T SAY WHY/);
    assert.match(prompt, /Grew wary of Crowley's charm\./);
  });

  await t.test(
    "residue sits after the exemplar and before tonight's disposition — slower-moving evidence in between",
    () => {
      const prompt = buildSpeakerSystemPrompt({
        ...base,
        voiceExemplar: exemplar,
        residue: 'Grew wary of Crowley.',
        disposition: { text: 'Irritated by Crowley.', waitingOnMemberId: null },
      });
      assert.ok(prompt.indexOf('HOW YOU ACTUALLY WRITE') < prompt.indexOf('WHAT LINGERS'));
      assert.ok(prompt.indexOf('WHAT LINGERS') < prompt.indexOf('YOUR PRIVATE STATE TONIGHT'));
    }
  );

  // #268 — relationship-as-data layer wiring.
  await t.test('omitting the present-roster/edges args gets the exact pre-#268 prompt', () => {
    const withoutArg = buildSpeakerSystemPrompt(base);
    assert.equal(
      buildSpeakerSystemPrompt({ ...base, otherPresentMembers: undefined, relationshipEdges: undefined }),
      withoutArg
    );
    assert.doesNotMatch(withoutArg, /OTHERS IN THE ROOM TONIGHT/);
  });

  await t.test("a present member already covered by the file's own prose gets no assembled line", () => {
    const prompt = buildSpeakerSystemPrompt({
      ...base,
      loadMemberFile: () =>
        '# BLAKE\n\n## YOUR RELATIONSHIPS IN THIS ROOM\n\n**Crowley**: You find him vulgar.\n\n## HOW YOU SPEAK\n\nAphoristic.',
      otherPresentMembers: [{ id: 'crowley', name: 'Crowley' }],
      relationshipEdges: [{ source: 'william-blake', target: 'crowley', type: 'parallel', label: 'n/a' }],
    });
    assert.doesNotMatch(prompt, /OTHERS IN THE ROOM TONIGHT/);
  });

  await t.test('a present member the prose is silent on gets the assembled fallback', () => {
    const prompt = buildSpeakerSystemPrompt({
      ...base,
      otherPresentMembers: [{ id: 'sun-ra', name: 'Sun Ra' }],
      relationshipEdges: [{ source: 'william-blake', target: 'sun-ra', type: 'influence', label: 'A cosmic lineage' }],
    });
    assert.match(prompt, /OTHERS IN THE ROOM TONIGHT/);
    assert.match(prompt, /Sun Ra/);
    assert.match(prompt, /A cosmic lineage/);
  });

  await t.test('the assembled section sits inside the member section, ahead of the voice exemplar', () => {
    const prompt = buildSpeakerSystemPrompt({
      ...base,
      voiceExemplar: exemplar,
      otherPresentMembers: [{ id: 'sun-ra', name: 'Sun Ra' }],
      relationshipEdges: [{ source: 'william-blake', target: 'sun-ra', type: 'influence', label: 'A cosmic lineage' }],
    });
    assert.ok(prompt.indexOf('OTHERS IN THE ROOM TONIGHT') < prompt.indexOf('HOW YOU ACTUALLY WRITE'));
  });
});

// #539: the standing turn-length guidance used to be pure permission ("there
// is no default length... if you have a lot to say, say it") with no number
// for the model to react to — found to matter once claude-sonnet-5's higher
// baseline verbosity (#406) roughly doubled the un-nudged floor (#513 phase
// 3's re-measurement). Confirms TYPICAL_TURN_WORDS actually lands in the
// prompt and that the "long turns still allowed when earned" escape hatch
// survives alongside it.
test('buildSpeakerSystemPrompt — turn-length guidance (#539)', async t => {
  const base = {
    lodgeContext: 'LODGE CONTEXT',
    member: { id: 'william-blake', name: 'Blake', file: 'william-blake.md' },
    artifact: null,
    notes: {},
    loadMemberFile: () => '# BLAKE\n\n## HOW YOU SPEAK\n\nAphoristic.',
  };

  await t.test('names TYPICAL_TURN_WORDS as the default anchor', () => {
    const prompt = buildSpeakerSystemPrompt(base);
    assert.match(prompt, new RegExp(`Most turns are short, on the order of ${TYPICAL_TURN_WORDS} words`));
  });

  await t.test('still permits a longer turn when the moment earns it', () => {
    const prompt = buildSpeakerSystemPrompt(base);
    assert.match(prompt, /think out loud at length once something has actually engaged them/);
    assert.match(prompt, /one-line interjection is not a lesser contribution/);
  });
});
