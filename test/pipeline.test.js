'use strict';

// What belongs to src/pipeline.js itself: the whole-loop scheduling
// simulations and the splitIntoBeats re-export. Each src/pipeline-*.js module
// has its own test file (#629), and runRound is in pipeline-run-round.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  pickNextSpeaker,
  isPoolExhausted,
  splitIntoBeats,
  BEAT_WORD_THRESHOLD,
  BREATH_BUDGET_WORDS,
  POOL_SLACK,
  WORDS_PER_BEAT_ESTIMATE,
  RECONSULT_BUDGET_FRACTION,
} = require('../src/pipeline.js');

// #352's ledger lives in lodge-prompts.js (see its own comment for why) but
// is exercised here too — the distribution test below is the only place the
// reduction and the draw it feeds are measured together.
const { turnsSoFar } = require('../src/lodge-prompts.js');
const { words } = require('./helpers/pipeline-fixtures.js');

// #352 — the whole-meeting distribution, measured rather than reasoned
// about. The issue was filed off a simulation against these exact
// functions; this pins the result so a future tuning change to
// PRIORITY_RANK_DECAY, LENGTH_WEIGHT, or the boost itself can't quietly
// reopen it.
//
// The harness is runRound's beat loop with every API call and every piece
// of I/O removed: the real pickNextSpeaker and isPoolExhausted, the real
// turnsSoFar reduction over the record each passage leaves behind, and the
// real budget/re-consult arithmetic. Two deliberate simplifications, both
// worst-case rather than flattering: every member is default 'medium'
// tendency (so LENGTH_WEIGHT can't be what moves the numbers), and a
// re-consult returns the same pool in the same order (a real director
// re-orders, which would help on its own — this measures the floor).
//
// It therefore reproduces the *shape* of the issue's table, not its exact
// figures. The gradient is the claim: rank 0 is heard far more than rank 6,
// and nothing in the loop ever notices.
test('#352 whole-meeting turn distribution', async t => {
  const POOL = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6']; // DEFAULT_POOL_SIZE 5 + POOL_SLACK 2
  const MIN_WORDS_FOR_ANOTHER_BEAT = 40;
  const MAX_TOTAL_BEATS = 16;
  const WORDS_PER_TURN = 220; // ~4.3 beats per 1000-word breath budget

  // A tiny LCG rather than Math.random — this test asserts on percentages,
  // so it has to give the same ones on every run or it's a flake generator.
  function seededRng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function runPassage(rng, meetingTurns) {
    const beats = [];
    let spokenCounts = new Map();
    let lastSpeakerId = null;
    let beatsSinceConsult = 0;
    let remainingBudget = BREATH_BUDGET_WORDS;
    while (remainingBudget >= MIN_WORDS_FOR_ANOTHER_BEAT && beats.length < MAX_TOTAL_BEATS) {
      if (isPoolExhausted(POOL, spokenCounts) || beatsSinceConsult >= POOL.length + 3) {
        spokenCounts = new Map();
        beatsSinceConsult = 0;
      }
      const memberId = pickNextSpeaker({
        pool: POOL,
        spokenCounts,
        lastSpeakerId,
        remainingBudget,
        meetingTurns,
        rng,
      });
      if (!memberId) break;
      beats.push({ memberId, text: 'a turn' });
      if (meetingTurns) meetingTurns[memberId] = (meetingTurns[memberId] || 0) + 1;
      spokenCounts.set(memberId, (spokenCounts.get(memberId) || 0) + 1);
      lastSpeakerId = memberId;
      beatsSinceConsult++;
      remainingBudget -= WORDS_PER_TURN;
    }
    return { beats };
  }

  // `withLedger: false` is the pre-#352 pipeline exactly — runRound simply
  // never built a ledger to pass down.
  function simulate({ withLedger, passages = 5, meetings = 2000 }) {
    const rng = seededRng(20260820);
    const silentAllMeeting = POOL.map(() => 0);
    const totalTurns = POOL.map(() => 0);
    for (let i = 0; i < meetings; i++) {
      const rounds = [];
      for (let p = 0; p < passages; p++) {
        rounds.push(runPassage(rng, withLedger ? turnsSoFar(rounds) : undefined));
      }
      const ledger = turnsSoFar(rounds);
      POOL.forEach((id, rank) => {
        totalTurns[rank] += ledger[id] || 0;
        if (!ledger[id]) silentAllMeeting[rank]++;
      });
    }
    return {
      silentShare: silentAllMeeting.map(n => n / meetings),
      avgTurns: totalTurns.map(n => n / meetings),
    };
  }

  const before = simulate({ withLedger: false });
  const after = simulate({ withLedger: true });

  await t.test('reproduces the defect: without a ledger, the bottom of the pool goes whole meetings unheard', () => {
    assert.ok(
      before.silentShare[6] > 0.05,
      `bottom-ranked member sat out ${(before.silentShare[6] * 100).toFixed(1)}% of whole meetings, expected >5%`
    );
    assert.ok(
      before.avgTurns[0] / before.avgTurns[6] > 2,
      `top-vs-bottom turn ratio was ${(before.avgTurns[0] / before.avgTurns[6]).toFixed(2)}, expected >2x`
    );
  });

  await t.test('the ledger all but eliminates the never-spoke-all-evening case', () => {
    assert.ok(
      after.silentShare[6] < 0.01,
      `bottom-ranked member still sat out ${(after.silentShare[6] * 100).toFixed(1)}% of whole meetings`
    );
    assert.ok(
      after.silentShare[6] < before.silentShare[6] / 5,
      `expected at least a 5x drop, got ${before.silentShare[6]} -> ${after.silentShare[6]}`
    );
  });

  await t.test("it narrows the spread rather than flattening it — the director's ranking still counts", () => {
    const ratio = after.avgTurns[0] / after.avgTurns[6];
    assert.ok(ratio < before.avgTurns[0] / before.avgTurns[6], 'the top-to-bottom spread should narrow');
    assert.ok(ratio > 1.2, `ranking should still be visible in the outcome, ratio was ${ratio.toFixed(2)}`);
    // Monotonic in rank: priority order still orders the result.
    for (let rank = 1; rank < POOL.length; rank++) {
      assert.ok(after.avgTurns[rank] < after.avgTurns[rank - 1], `rank ${rank} outdrew rank ${rank - 1}`);
    }
  });

  await t.test('a single-passage meeting is barely affected, which is the correct scope for this fix', () => {
    // Silence within one passage is a legitimate outcome and REPEAT_DECAY's
    // business, not this boost's. With no prior passages there is no
    // meeting history to weigh, so the numbers should stay close to
    // pre-#352 — if this test ever starts failing loudly, the boost has
    // grown into a within-passage rota.
    const oneBefore = simulate({ withLedger: false, passages: 1 });
    const oneAfter = simulate({ withLedger: true, passages: 1 });
    assert.ok(
      Math.abs(oneAfter.silentShare[6] - oneBefore.silentShare[6]) < 0.05,
      `single-passage silence moved from ${oneBefore.silentShare[6]} to ${oneAfter.silentShare[6]}`
    );
  });
});

// #353 — the mid-passage re-consult, measured the same way #352 was: a
// simulation against the real pickNextSpeaker/isPoolExhausted, this time
// with beat length allowed to vary (a fixed 220 words/beat, as #352's
// harness above uses, can never produce the spread that decides whether a
// budget-spent-since-consult threshold is ever crossed — only variance
// does that). The pre-#353 shape (7-seat pool, a 150-word/beat sizing
// assumption, a `beats since consult >= pool.length + 3` trigger) is
// reproduced here rather than imported, since those exact values no longer
// exist in the source once this fix lands — pinning them inline is what
// keeps this test meaningful as a regression guard rather than a tautology
// that just re-reads whatever pipeline.js currently exports.
test('#353 mid-passage re-consult reachability', async t => {
  const MIN_WORDS_FOR_ANOTHER_BEAT = 40;
  const MAX_TOTAL_BEATS = 16;

  function seededRng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  // Real beat lengths vary around a mean, not always land on it — this is
  // the whole reason the old fixed-beat-count threshold's unreachability
  // wasn't obvious from a back-of-envelope "1000 / 220 ≈ 4.3" calculation
  // alone. Irwin-Hall-ish spread, roughly [0.3x, 1.7x] of the mean.
  function beatWords(rng, mean) {
    const u = (rng() + rng() + rng()) / 3;
    return Math.max(30, Math.round(mean * (0.3 + u * 1.4)));
  }

  // One pool-sizing/trigger regime, parameterized so the same harness can
  // run both the pre-#353 shape and the shipped one.
  function runPassage(rng, { poolSize, wordsPerBeatEstimate, poolSlack, trigger }) {
    const seatIds = Array.from({ length: poolSize }, (_, i) => `m${i}`);
    let pool = seatIds.slice();
    let spokenCounts = new Map();
    let lastSpeakerId = null;
    let remainingBudget = BREATH_BUDGET_WORDS;
    let beats = 0;
    let reconsults = 0;
    const triggerState = trigger.init(remainingBudget);

    while (remainingBudget >= MIN_WORDS_FOR_ANOTHER_BEAT && beats < MAX_TOTAL_BEATS) {
      if (isPoolExhausted(pool, spokenCounts) || trigger.shouldFire(triggerState, remainingBudget, beats)) {
        reconsults++;
        const nextCount = Math.max(1, Math.min(poolSize, Math.ceil(remainingBudget / wordsPerBeatEstimate)));
        pool = seatIds.slice(0, Math.min(poolSize, nextCount + poolSlack));
        spokenCounts = new Map();
        trigger.reset(triggerState, remainingBudget, beats);
        if (!pool.length) break;
      }
      const memberId = pickNextSpeaker({ pool, spokenCounts, lastSpeakerId, remainingBudget, rng });
      if (!memberId) break;
      spokenCounts.set(memberId, (spokenCounts.get(memberId) || 0) + 1);
      lastSpeakerId = memberId;
      beats++;
      remainingBudget -= beatWords(rng, 220); // 220: the same real-observed-length figure #352's harness uses
    }
    return { beats, reconsulted: reconsults > 0 };
  }

  function simulate(cfg, passages = 20000) {
    const rng = seededRng(20260820);
    let totalBeats = 0;
    let reconsulted = 0;
    for (let i = 0; i < passages; i++) {
      const result = runPassage(rng, cfg);
      totalBeats += result.beats;
      if (result.reconsulted) reconsulted++;
    }
    return { avgBeats: totalBeats / passages, reconsultRate: reconsulted / passages };
  }

  // The pre-#353 shape: a beat-count trigger that can never fire inside a
  // budget this small, at the old 7-seat/150-word-estimate sizing. The
  // harness calls shouldFire once per loop iteration, before that
  // iteration's beat happens, so beatsSinceConsult increments there —
  // mirroring runRound's own beatsSinceConsult++ at the bottom of its loop.
  const preFixTriggerCounting = {
    init: () => ({ beatsSinceConsult: 0 }),
    shouldFire(state) {
      const fire = state.beatsSinceConsult >= 7 + 3;
      state.beatsSinceConsult++;
      return fire;
    },
    reset: state => {
      state.beatsSinceConsult = 0;
    },
  };

  const preFix = simulate({
    poolSize: 7,
    wordsPerBeatEstimate: 150,
    poolSlack: 2,
    trigger: preFixTriggerCounting,
  });

  const postFixTrigger = {
    init: remainingBudget => ({ budgetAtLastConsult: remainingBudget }),
    shouldFire: (state, remainingBudget) =>
      state.budgetAtLastConsult - remainingBudget >= BREATH_BUDGET_WORDS * RECONSULT_BUDGET_FRACTION,
    reset: (state, remainingBudget) => {
      state.budgetAtLastConsult = remainingBudget;
    },
  };
  const postFixPoolSize = Math.max(1, Math.ceil(BREATH_BUDGET_WORDS / WORDS_PER_BEAT_ESTIMATE)) + POOL_SLACK;
  const postFix = simulate({
    poolSize: postFixPoolSize,
    wordsPerBeatEstimate: WORDS_PER_BEAT_ESTIMATE,
    poolSlack: POOL_SLACK,
    trigger: postFixTrigger,
  });

  await t.test('reproduces the defect: the pre-#353 trigger never fires against a realistic budget', () => {
    assert.equal(
      preFix.reconsultRate,
      0,
      `pre-#353 shape fired in ${(preFix.reconsultRate * 100).toFixed(1)}% of passages, expected 0%`
    );
  });

  await t.test('real passages average close to the ~4.3 beats the issue measured', () => {
    assert.ok(preFix.avgBeats > 3 && preFix.avgBeats < 6, `average beats was ${preFix.avgBeats}, expected roughly 4-5`);
  });

  await t.test('the fix makes the mechanism reachable without making it the norm', () => {
    assert.ok(
      postFix.reconsultRate > 0.05,
      `shipped constants only reconsulted in ${(postFix.reconsultRate * 100).toFixed(1)}% of passages, expected >5%`
    );
    assert.ok(
      postFix.reconsultRate < 0.95,
      `shipped constants reconsulted in ${(postFix.reconsultRate * 100).toFixed(1)}% of passages — that is no longer an occasional check-in`
    );
  });
});

// #219 — the delivery-pacing split. Reuses the words(n) deterministic
// n-word-span helper in helpers/pipeline-fixtures.js so
// the threshold crossing lands exactly where each test wants it, rather
// than relying on prose that happens to be the right length.
test('splitIntoBeats', async t => {
  await t.test('empty or whitespace-only text is no beats', () => {
    assert.deepEqual(splitIntoBeats(''), []);
    assert.deepEqual(splitIntoBeats('   \n\t  '), []);
  });

  await t.test('a short turn under the threshold is a single beat, unchanged', () => {
    const text = 'A short reactive line.';
    assert.deepEqual(splitIntoBeats(text), [text]);
  });

  await t.test('multiple short lines whose combined count stays under the threshold merge into one beat', () => {
    const line1 = 'First short line.';
    const line2 = 'Second short line.';
    assert.deepEqual(splitIntoBeats(`${line1}\n${line2}`), [`${line1}\n${line2}`]);
  });

  await t.test('a beat closes at the next line break once the threshold is crossed, not mid-line', () => {
    const line1 = `${words(30)}.`; // under threshold alone
    const line2 = `${words(15)}.`; // combined with line1: 45, crosses threshold
    const line3 = `${words(5)}.`; // starts the next beat
    const beats = splitIntoBeats([line1, line2, line3].join('\n'));
    assert.deepEqual(beats, [`${line1}\n${line2}`, line3]);
  });

  await t.test(
    'a single line with no internal breaks that alone overruns the threshold falls back to sentence boundaries',
    () => {
      const s1 = `${words(20)}.`;
      const s2 = `${words(20)}.`;
      const s3 = `${words(10)}.`;
      const line = `${s1} ${s2} ${s3}`; // one line, 50 words, no \n at all
      const beats = splitIntoBeats(line);
      assert.deepEqual(beats, [`${s1} ${s2}`, s3]);
    }
  );

  await t.test('a blank line is dropped, same treatment as stripInternalBlankLines', () => {
    assert.deepEqual(splitIntoBeats('First.\n\nSecond.'), ['First.\nSecond.']);
  });

  await t.test('never loses, duplicates, or reorders a word across the split', () => {
    const s1 = `${words(20)}.`;
    const s2 = `${words(20)}.`;
    const line1 = `${words(10)}.`;
    const text = `${line1}\n${s1} ${s2} ${words(15)}.`;
    const beats = splitIntoBeats(text);
    assert.deepEqual(
      beats.flatMap(b => b.split(/\s+/)),
      text.trim().split(/\s+/)
    );
  });

  await t.test('BEAT_WORD_THRESHOLD is a sane positive tuning constant', () => {
    assert.equal(typeof BEAT_WORD_THRESHOLD, 'number');
    assert.ok(BEAT_WORD_THRESHOLD > 0);
  });
});
