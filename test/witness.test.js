'use strict';

// #137 — Witness mode. The seam mapping on #142 named this the natural first
// target for both extraction and tests ("the smallest, most isolated thing to
// write first tests against"), so it is where the frontend suite starts.
//
// #184 (defaults inversion, see docs/archive/DESIGN-184-STAGE-DEFAULT.md) reshaped this
// module significantly: the stage and the record are now two permanent
// panes rendering the same conversation, never one swapped for the other,
// so the old toggleLive()/getLiveStageEl() DOM-move tests are gone and
// replaced with tests for the new live-mirroring API (liveRoundHeader,
// liveSpeech, liveTyping*) and the collapse/reopen affordance that replaces
// the old show/hide panel.
//
// Everything here goes through the module's real public API and its real
// deps bag — start(session, deps), configure(deps) — and asserts on the DOM
// it produces. The block parser (parseWitnessBlocks) is module-private by
// design; it is exercised through start(), which is also how app.js reaches
// it.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadPublicModule, assertIdsExistInIndexHtml } = require('./helpers/dom.js');
const { splitIntoBeats } = require('../public/js/beats.js');
const { labelOpensSegment } = require('../public/js/record.js');
const { anchorOldNotes, placeAnnotations } = require('../public/js/annotations.js');

// The elements witness.js reaches for by id. Kept in one place so the drift
// guard below and the fixture can't disagree with each other.
const WITNESS_IDS = [
  'stage-record',
  'stage-pane',
  'witness-hint',
  'witness-speed-btn',
  'witness-exit-btn',
  'witness-stage',
  'witness-progress',
  'stage-collapsed-bar',
  'transcript-panel',
  'transcript-content',
  'record-scroll',
  'witness-room',
  'room-thread-layer',
  'room-speech-layer',
  'room-events',
];

const FIXTURE = `
  <div id="stage-record">
    <div id="stage-pane">
      <div id="witness-hint"></div>
      <button id="witness-speed-btn">1×</button>
      <button id="witness-exit-btn" style="display:none"></button>
      <div id="witness-stage"></div>
      <div id="witness-room">
        <svg id="room-thread-layer"></svg>
        <div id="room-speech-layer"></div>
        <div id="room-events"></div>
      </div>
      <div id="witness-progress" style="display:none"></div>
    </div>
    <button id="stage-collapsed-bar"></button>
    <div id="transcript-panel">
      <div id="record-scroll">
        <div id="transcript-content"></div>
      </div>
    </div>
  </div>
`;

// #257: stubs window.LodgeScene.getSeatScreenPosition, the only surface the
// room's card positioning reads. `positions` maps memberId -> { x, y,
// visible } (see scene.js's own getSeatScreenPosition for the real shape);
// an omitted memberId resolves to null, same as a member who isn't seated.
// #413: also stubs setSpeaking, now called by advanceLiveTurnQueue to drive
// camera framing off the same paced front-of-queue signal as everything
// else in this file -- a no-op here since these tests assert on rendered
// markup, not scene.js's camera/glow state.
function stubScene(window, positions = {}) {
  window.LodgeScene = { getSeatScreenPosition: memberId => positions[memberId] || null, setSpeaking: () => {} };
}

// #287: a member's card is a short-lived stack of .room-card-entry nodes,
// not one overwritten node -- these read the *latest* entry, the one most
// assertions below actually care about, without asserting on the whole
// stack's shape.
function latestEntry(card) {
  return card.querySelector('.room-card-entries').lastElementChild;
}
function latestEntryText(card, selector = '.speech-text') {
  return latestEntry(card)?.querySelector(selector)?.textContent;
}

const MEMBERS = [
  { id: 'crowley', name: 'Crowley', glyph: '☿' },
  { id: 'blavatsky', name: 'Blavatsky', glyph: '✹' },
];

// Stand-ins for the core app.js helpers witness.js is handed. Deliberately
// dumb: the point is to observe what Witness does with them, not to re-test
// app.js's escaping.
function makeDeps(overrides = {}) {
  return {
    members: MEMBERS,
    resolveMember: (name, members) => members.find(m => m.name === name) || null,
    isKnownSpeakerHeader: (line, members) => members.some(m => line.replace(/:$/, '') === m.name),
    escapeHTML: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    renderActions: s => String(s),
    // #219: the real implementation, not a stand-in -- replay's beat
    // splitting is exactly the thing under test in the block below, so a
    // dumb stub would test nothing.
    splitIntoBeats,
    // #354: same reasoning -- the real rule, not a stand-in.
    labelOpensSegment,
    placeAnnotations,
    anchorOldNotes: session => anchorOldNotes(session, line => MEMBERS.some(m => m.name === line)),
    ...overrides,
  };
}

function boot(t) {
  const loaded = loadPublicModule('witness.js', FIXTURE);
  // start() schedules an auto-advance timer; closing the window cancels it so
  // nothing outlives the test.
  t.after(loaded.cleanup);
  return loaded;
}

// start() renders one block and schedules the rest on a reading-speed timer.
// Tests drive playback by hand rather than waiting on wall-clock delays of up
// to WITNESS_MAX_PAUSE — advance() is the same entry point the space bar and
// the auto-advance timer both use.
function playToEnd(Witness, document) {
  for (let i = 0; i < 200; i++) {
    if (document.querySelector('#witness-stage .witness-end')) return;
    Witness.advance();
  }
  throw new Error('playback did not reach the end after 200 advances');
}

// #400: the live turn queue schedules its own next step via
// Promise.resolve(delay).then(resolvedDelay => setTimeout(...)) -- same
// two-hop shape replay's advance() already used. A microtask flush is
// needed between triggering a turn and ticking fake timers, or the
// setTimeout that tick() is meant to fast-forward hasn't been registered yet.
async function flushMicrotasks(n = 4) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

// Advances the live turn queue past one WPM-paced turn (voice off/unmocked,
// so its delay is the plain WITNESS_MIN_PAUSE floor at 1x speed) -- flush,
// tick, flush again so both the scheduling microtask and the timer callback
// have actually run before the next assertion or liveSpeech() call.
async function advancePastLiveTurn(t2) {
  await flushMicrotasks();
  t2.mock.timers.tick(1200); // WITNESS_MIN_PAUSE at 1x speed
  await flushMicrotasks();
}

test('the Witness fixture matches the ids index.html actually ships', () => {
  assertIdsExistInIndexHtml(WITNESS_IDS);
});

test('replay: parsing a stored session into playback blocks', async t => {
  await t.test('renders a round header, then a speech bubble per speaker', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        id: 's1',
        rounds: [
          { label: 'Round I', text: 'Crowley:\nThe book is not the point.\n\nBlavatsky:\nIt is exactly the point.' },
        ],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const stage = document.getElementById('witness-stage');
    assert.equal(stage.querySelectorAll('.witness-round-header').length, 1);
    assert.match(stage.querySelector('.witness-round-label').textContent, /Round I/);

    const entries = [...stage.querySelectorAll('.transcript-entry')];
    assert.equal(entries.length, 2);
    assert.match(entries[0].querySelector('.speaker-name').textContent, /Crowley/);
    assert.match(entries[0].querySelector('.speech-text').textContent, /not the point/);
    assert.match(entries[1].querySelector('.speaker-name').textContent, /Blavatsky/);
  });

  // #245: same label-placement rule as the record and the reading room — a
  // post-#244 segment's label is the lull that ended it, so on replay it plays
  // after the passage, where the room actually drew breath.
  await t.test('plays a post-#244 segment label as a lull after its passage', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        id: 's1',
        rounds: [{ label: 'The room draws breath.', text: 'Crowley:\nOne.', endedBy: 'lull' }],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const stage = document.getElementById('witness-stage');
    assert.equal(stage.querySelectorAll('.witness-round-header').length, 0, 'no round header survives');
    const lull = stage.querySelector('.transcript-lull .lull-note');
    assert.match(lull.textContent, /The room draws breath\./);

    const order = [...stage.children];
    assert.ok(
      order.indexOf(stage.querySelector('.transcript-entry')) < order.indexOf(stage.querySelector('.transcript-lull')),
      'the passage plays before the lull that ended it'
    );
  });

  await t.test('#219: a long turn renders as multiple sequential bubbles for the same speaker, not one', async t2 => {
    const { document, module: Witness } = boot(t2);
    const w = n => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    const sentence1 = `${w(20)}.`;
    const sentence2 = `${w(20)}.`;
    const sentence3 = `${w(10)}.`;
    // One line, no internal breaks -- three sentences totalling 50 words,
    // so the running count actually crosses BEAT_WORD_THRESHOLD (40) with
    // more content still to come, forcing a real split rather than just
    // ending exactly at the crossing point.
    const longTurn = `${sentence1} ${sentence2} ${sentence3}`;
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: `Crowley:\n${longTurn}` }],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const entries = [...document.querySelectorAll('#witness-stage .transcript-entry')];
    assert.ok(entries.length > 1, 'a long turn should split into more than one bubble');
    entries.forEach(e => assert.match(e.querySelector('.speaker-name').textContent, /Crowley/));

    // Every beat stays on the same side -- only an actual speaker change flips it.
    const sides = entries.map(e => [...e.classList].find(c => c.startsWith('bubble-')));
    assert.ok(
      sides.every(s => s === sides[0]),
      'beats of the same turn should not alternate sides'
    );

    // No words lost, duplicated, or reordered across the split.
    const combinedText = entries.map(e => e.querySelector('.speech-text').textContent).join(' ');
    assert.deepEqual(combinedText.trim().split(/\s+/), longTurn.split(/\s+/));
  });

  await t.test('keeps a multi-paragraph speech as one block instead of dropping the trailing paragraph', async t2 => {
    // The blank line inside a turn is a paragraph break, not a speaker change
    // (keepSpeaker=true in flush) — the same distinction pipeline.js's
    // stripInternalBlankLines defends on the way in.
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: 'Crowley:\nFirst paragraph.\n\nSecond paragraph.' }],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const entries = [...document.querySelectorAll('#witness-stage .transcript-entry')];
    assert.equal(entries.length, 2, 'both paragraphs should stay attributed to Crowley');
    for (const e of entries) {
      assert.match(e.querySelector('.speaker-name').textContent, /Crowley/);
    }
  });

  await t.test('renders an unattributed action line as an action, not a speech bubble', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: '*The fire gutters.*\n\nCrowley:\nAs I was saying.' }],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const stage = document.getElementById('witness-stage');
    const actions = [...stage.querySelectorAll('.action-line')];
    assert.equal(actions.length, 1);
    assert.equal(actions[0].textContent, 'The fire gutters.', 'the asterisks should be stripped');
    assert.equal(stage.querySelectorAll('.transcript-entry').length, 1);
  });

  await t.test('a speech consisting only of actions renders as action lines', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: 'Crowley:\n*He says nothing at all.*' }],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const stage = document.getElementById('witness-stage');
    assert.equal(stage.querySelectorAll('.transcript-entry').length, 0);
    assert.equal(stage.querySelector('.action-line').textContent, 'He says nothing at all.');
  });

  await t.test('drops divider lines rather than attributing them to anyone', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: 'Crowley:\nA line.\n---\n—\n--' }],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const text = document.querySelector('#witness-stage .speech-text').textContent;
    assert.equal(text.trim(), 'A line.');
  });

  await t.test('attaches a stored annotation to its speaker’s bubble', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: 'Crowley:\nA claim about Dee.' }],
        annotations: { e1: { speaker: 'Crowley', note: 'Cross-check against the Sloane MSS.' } },
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const note = document.querySelector('#witness-stage .witness-annotation');
    assert.ok(note, 'annotation should render');
    assert.match(note.textContent, /Sloane MSS/);
  });

  await t.test('#699: two notes on one speaker each land once, on their own turn', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: 'Crowley:\nFirst turn.\n\nBlavatsky:\nReply.\n\nCrowley:\nSecond turn.' }],
        annotations: [
          { entryId: 'entry-1', speaker: 'Crowley', text: 'First turn.', note: 'note one' },
          { entryId: 'entry-3', speaker: 'Crowley', text: 'Second turn.', note: 'note two' },
        ],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const notes = [...document.querySelectorAll('#witness-stage .transcript-entry')].map(
      e => e.querySelector('.witness-annotation')?.textContent || ''
    );
    assert.deepEqual(notes, ['↳ note one', '', '↳ note two']);
  });

  await t.test('places a note saved without its text by its bubble number across rounds', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [
          { label: 'Round I', text: 'Crowley:\nFirst turn.\n\nBlavatsky:\nReply.' },
          { label: 'Round II', text: 'Crowley:\nSecond turn.' },
        ],
        annotations: [{ entryId: 'entry-3', speaker: 'Crowley', note: 'old note' }],
      },
      makeDeps()
    );
    playToEnd(Witness, document);
    const notes = [...document.querySelectorAll('#witness-stage .transcript-entry')].map(
      e => e.querySelector('.witness-annotation')?.textContent || ''
    );
    assert.deepEqual(notes, ['', '', '↳ old note']);
  });

  await t.test('alternates bubble sides as the speaker changes, and holds the side when it does not', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [
          {
            label: 'Round I',
            text: 'Crowley:\nOne.\n\nBlavatsky:\nTwo.\n\nBlavatsky:\nStill me.',
          },
        ],
      },
      makeDeps()
    );
    playToEnd(Witness, document);

    const sides = [...document.querySelectorAll('#witness-stage .transcript-entry')].map(e =>
      e.classList.contains('bubble-left') ? 'left' : 'right'
    );
    assert.equal(sides.length, 3);
    assert.notEqual(sides[0], sides[1], 'a new speaker should switch sides');
    assert.equal(sides[1], sides[2], 'the same speaker twice should stay put');
  });

  await t.test('uses the glyph the deps bag supplied, and escapes speaker names through it', async t2 => {
    const escaped = [];
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: 'Crowley:\nA line.' }],
      },
      makeDeps({
        escapeHTML: s => {
          escaped.push(s);
          return String(s);
        },
      })
    );
    playToEnd(Witness, document);

    assert.equal(document.querySelector('#witness-stage .speaker-glyph').textContent, '☿');
    assert.ok(escaped.includes('Crowley'), 'the speaker name should go through the injected escapeHTML');
  });

  // #457: formatSplinterBlock's (pipeline-splinter.js) exact bracket shape --
  // a real segment.text a splinter produces, main-thread beats on either
  // side of it.
  await t.test(
    '#457: an [Aside — ...] block tags both speakers as an aside and its bracket lines never leak as text',
    async t2 => {
      const { document, module: Witness } = boot(t2);
      await Witness.start(
        {
          rounds: [
            {
              label: 'Round I',
              text:
                'Crowley\nA claim for the whole table.\n\n' +
                '[Aside — Crowley and Blavatsky, apart from the room]\n' +
                'Crowley\nBetween us, I doubt half of that.\n\n' +
                'Blavatsky\nSo did I, when I said it.\n' +
                '[/Aside]\n\n' +
                'Blavatsky\nAnd for the room, I stand by it.',
            },
          ],
        },
        makeDeps()
      );
      playToEnd(Witness, document);

      const stage = document.getElementById('witness-stage');
      const entries = [...stage.querySelectorAll('.transcript-entry')];
      assert.equal(entries.length, 4);
      assert.deepEqual(
        entries.map(e => e.classList.contains('bubble-aside')),
        [false, true, true, false],
        'only the two beats inside the Aside block are tagged'
      );
      // The delimiter lines themselves never surface as visible text on
      // either neighboring bubble or the aside's own two bubbles.
      const allText = entries.map(e => e.querySelector('.speech-text').textContent).join(' | ');
      assert.doesNotMatch(allText, /\[Aside|\[\/Aside\]/);
      assert.match(entries[1].querySelector('.speech-text').textContent, /doubt half of that/);
      assert.match(entries[2].querySelector('.speech-text').textContent, /when I said it/);
      assert.match(entries[3].querySelector('.speech-text').textContent, /stand by it/);
      // Each aside bubble also carries the plain-text "aside" tag.
      assert.ok(entries[1].querySelector('.thread-tag'));
      assert.ok(entries[2].querySelector('.thread-tag'));
      assert.equal(entries[0].querySelector('.thread-tag'), null);
      assert.equal(entries[3].querySelector('.thread-tag'), null);
    }
  );

  // #579: formatConfessionalBlock's (pipeline-confessional.js) shape — one
  // speaker, set apart from the room with its own bubble class and tag.
  await t.test(
    '#579: a [Confessional — ...] block tags its one beat as a confessional, distinct from an aside',
    async t2 => {
      const { document, module: Witness } = boot(t2);
      await Witness.start(
        {
          rounds: [
            {
              label: 'Round I',
              text:
                'Crowley\nA claim for the whole table.\n\n' +
                '[Confessional — Crowley, apart from the room]\n' +
                'Crowley\nWhat I could not say there, taken the long way round.\n' +
                '[/Confessional]\n\n' +
                'Blavatsky\nAnd for the room, I stand by it.',
            },
          ],
        },
        makeDeps()
      );
      playToEnd(Witness, document);

      const entries = [...document.getElementById('witness-stage').querySelectorAll('.transcript-entry')];
      assert.equal(entries.length, 3);
      assert.deepEqual(
        entries.map(e => e.classList.contains('bubble-confessional')),
        [false, true, false]
      );
      assert.ok(entries.every(e => !e.classList.contains('bubble-aside')));
      const allText = entries.map(e => e.querySelector('.speech-text').textContent).join(' | ');
      assert.doesNotMatch(allText, /\[Confessional|\[\/Confessional\]/);
      assert.match(entries[1].querySelector('.speech-text').textContent, /the long way round/);
      assert.match(entries[1].querySelector('.thread-tag').textContent, /confessional/);
      assert.equal(entries[2].querySelector('.thread-tag'), null);
    }
  );

  await t.test('ignores a session with no rounds instead of opening an empty stage', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(null, makeDeps());
    await Witness.start({}, makeDeps());
    assert.equal(document.getElementById('witness-stage').innerHTML, '');
    assert.equal(document.getElementById('witness-exit-btn').style.display, 'none');
  });
});

test('replay: advancing and progress', async t => {
  await t.test('reports position and reaches a terminal state at the end', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start(
      {
        rounds: [{ label: 'Round I', text: 'Crowley:\nOne.\n\nBlavatsky:\nTwo.' }],
      },
      makeDeps()
    );

    // start() renders block 1 of 3 (header, speech, speech).
    assert.match(document.getElementById('witness-hint').textContent, /^1 \/ 3/);
    Witness.advance();
    Witness.advance();
    assert.match(document.getElementById('witness-hint').textContent, /^3 \/ 3/);
    assert.equal(document.getElementById('witness-progress').style.width, '100%');

    Witness.advance(); // one past the end
    assert.equal(document.querySelector('#witness-stage .witness-end').textContent, 'The room falls silent.');
    assert.match(document.getElementById('witness-hint').textContent, /Exit to leave/);
  });

  await t.test('advance() is inert when no replay is running', t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.advance();
    assert.equal(document.getElementById('witness-stage').innerHTML, '');
  });
});

// #336: auto-advance used to pace every speech beat off a fixed WPM guess,
// even when voice was on and the actual utterance/audio ran longer than
// that guess predicted -- cutting a member off mid-sentence. When
// window.Voice.speak() hands back a promise (real speech in flight),
// advance() must wait for it instead of the WPM estimate.
test('replay: auto-advance paces off real speech duration when Voice reports it', async t => {
  // Flushes enough microtask ticks for the promise chain renderWitnessBlock
  // builds (Voice.speak()'s promise -> its own .then() -> advance()'s
  // Promise.resolve(delay).then()) to fully settle once the underlying
  // speech promise resolves.
  async function flushMicrotasks(n = 6) {
    for (let i = 0; i < n; i++) await Promise.resolve();
  }

  await t.test(
    'a beat that talks past the WPM estimate is not cut off — advance waits for Voice.speak() to resolve',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      let resolveSpeech;
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: () =>
            new Promise(resolve => {
              resolveSpeech = resolve;
            }),
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { document, module: Witness } = loaded;

      await Witness.start({ rounds: [{ label: 'Round I', text: 'Crowley:\nOne.' }] }, makeDeps());
      Witness.advance(); // renders "One." and calls Voice.speak(), whose promise is still pending

      // "One." 's WPM estimate is far under a second, floored at
      // WITNESS_MIN_PAUSE (1200ms) -- if pacing still used that estimate,
      // this tick would already have advanced past the end.
      t2.mock.timers.tick(10000);
      assert.equal(
        document.querySelectorAll('#witness-stage .witness-end').length,
        0,
        'should still be waiting on the unresolved speech promise, not the WPM guess'
      );

      resolveSpeech();
      await flushMicrotasks();
      assert.equal(
        document.querySelectorAll('#witness-stage .witness-end').length,
        0,
        'the post-speech breath has not elapsed yet'
      );

      t2.mock.timers.tick(1200); // WITNESS_MIN_PAUSE at 1x speed
      assert.equal(
        document.querySelector('#witness-stage .witness-end')?.textContent,
        'The room falls silent.',
        'once Voice reports the beat actually finished, advance should proceed'
      );
    }
  );

  await t.test('a beat with voice off paces on the WPM estimate exactly as before', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.Voice = { speak: () => undefined, stop: () => {} }; // disabled/unsupported: no-op, same as no Voice at all
    });
    t2.after(loaded.cleanup);
    const { document, module: Witness } = loaded;

    await Witness.start({ rounds: [{ label: 'Round I', text: 'Crowley:\nOne.' }] }, makeDeps());
    Witness.advance(); // renders "One."
    // advance() schedules the actual setTimeout inside a Promise.resolve()
    // .then() (uniform handling for both a plain ms number and a speech
    // promise, see advance()'s own comment) -- flush that one microtask hop
    // before ticking, or the timer isn't registered yet.
    await flushMicrotasks();

    // "One." floors to WITNESS_MIN_PAUSE (1200ms) -- unchanged WPM pacing.
    t2.mock.timers.tick(1199);
    assert.equal(document.querySelectorAll('#witness-stage .witness-end').length, 0);
    t2.mock.timers.tick(1);
    assert.equal(document.querySelector('#witness-stage .witness-end')?.textContent, 'The room falls silent.');
  });

  await t.test(
    'going back while a speech promise is still pending discards it — no phantom early advance',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      let resolveSpeech;
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: () =>
            new Promise(resolve => {
              resolveSpeech = resolve;
            }),
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { document, window, module: Witness } = loaded;

      await Witness.start({ rounds: [{ label: 'Round I', text: 'Crowley:\nOne.\n\nBlavatsky:\nTwo.' }] }, makeDeps());
      Witness.advance(); // renders "One." (Crowley), Voice.speak() pending
      window.document.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'ArrowLeft' })); // goBack()
      assert.equal(
        document.querySelectorAll('#witness-stage .transcript-entry').length,
        0,
        'goBack() should have undone the "One." render'
      );

      // "One." 's speech promise finally resolves after the user already
      // stepped back past it. Without the generation guard this would
      // schedule its own setTimeout(advance, ~1200ms) alongside goBack()'s
      // legitimate resume timer (scheduled for 2400ms) -- a phantom advance
      // 1200ms early, re-rendering "One." well before the real resume fires.
      resolveSpeech();
      await flushMicrotasks();

      t2.mock.timers.tick(1200);
      assert.equal(
        document.querySelectorAll('#witness-stage .transcript-entry').length,
        0,
        'the stale promise must not have scheduled an early phantom advance'
      );

      t2.mock.timers.tick(1200); // completes goBack()'s real 2400ms resume pause
      assert.equal(
        document.querySelectorAll('#witness-stage .transcript-entry').length,
        1,
        'the legitimate resume should still fire on its own schedule'
      );
      assert.match(document.querySelector('#witness-stage .speaker-name').textContent, /Crowley/);
    }
  );
});

// #527: renderWitnessBlock used to render a speech beat's text and only
// afterward call Voice.speak(), which for the ElevenLabs backend is a fresh
// fetch->blob->play chain -- a live-measured 650-1150ms gap between text and
// audio, since nothing had started that fetch any earlier. advance() now
// also kicks off Voice.prefetch() for the *next* block the moment the
// current one renders, while replay already knows the whole block list
// ahead of time.
test('replay: prefetch (#527) — the next speech beat starts loading while this one plays', async t => {
  await t.test('start() prefetches the first speech beat, and each advance() prefetches the one after', async t2 => {
    const calls = [];
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.Voice = {
        speak: () => undefined,
        prefetch: (text, memberId) => calls.push({ text, memberId }),
        stop: () => {},
      };
    });
    t2.after(loaded.cleanup);
    const { module: Witness } = loaded;

    await Witness.start({ rounds: [{ label: 'Round I', text: 'Crowley:\nOne.\n\nBlavatsky:\nTwo.' }] }, makeDeps());
    // start() renders block 0 (the "Round I" header) and, per advance()'s own
    // #527 comment, immediately prefetches block 1 -- the header is on
    // screen well before Crowley's line is due.
    assert.deepEqual(calls, [{ text: 'One.', memberId: 'crowley' }]);

    Witness.advance(); // renders "One.", prefetches "Two." while it plays
    assert.deepEqual(calls, [
      { text: 'One.', memberId: 'crowley' },
      { text: 'Two.', memberId: 'blavatsky' },
    ]);

    Witness.advance(); // renders "Two." -- nothing left to look ahead to
    assert.deepEqual(
      calls,
      [
        { text: 'One.', memberId: 'crowley' },
        { text: 'Two.', memberId: 'blavatsky' },
      ],
      'no further prefetch once the last block is on screen'
    );
  });

  await t.test('a non-speech block (a round header) coming up next is not passed to prefetch()', async t2 => {
    const calls = [];
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.Voice = {
        speak: () => undefined,
        prefetch: (text, memberId) => calls.push({ text, memberId }),
        stop: () => {},
      };
    });
    t2.after(loaded.cleanup);
    const { module: Witness } = loaded;

    await Witness.start(
      {
        rounds: [
          { label: 'Round I', text: 'Crowley:\nOne.' },
          { label: 'Round II', text: 'Blavatsky:\nTwo.' },
        ],
      },
      makeDeps()
    );
    // Blocks: 0 header "Round I", 1 speech "One.", 2 header "Round II", 3
    // speech "Two.". start() already prefetched block 1.
    assert.deepEqual(calls, [{ text: 'One.', memberId: 'crowley' }]);

    Witness.advance(); // renders "One.", upcoming block 2 is a header -- skipped
    assert.deepEqual(calls, [{ text: 'One.', memberId: 'crowley' }], 'a header block must not reach Voice.prefetch()');

    Witness.advance(); // renders "Round II" header, upcoming block 3 is speech
    assert.deepEqual(calls, [
      { text: 'One.', memberId: 'crowley' },
      { text: 'Two.', memberId: 'blavatsky' },
    ]);
  });
});

test('replay: start syncs the record, exit stops playback and collapses the stage', async t => {
  // #184: restoreSession now fires when replay STARTS, not when it exits —
  // both panes show the same session as soon as playback begins, rather
  // than the record only catching up once the user leaves the stage.
  await t.test('start() awaits the injected restoreSession before rendering', async t2 => {
    const order = [];
    const { module: Witness } = boot(t2);
    await Witness.start(
      { id: 'sess-42', rounds: [{ label: 'Round I', text: 'Crowley:\nA line.' }] },
      makeDeps({
        restoreSession: async id => {
          order.push(`restore:${id}`);
        },
      })
    );
    order.push('rendered');
    assert.deepEqual(order, ['restore:sess-42', 'rendered']);
  });

  await t.test('a session with no id starts without calling restoreSession', async t2 => {
    let called = false;
    const { module: Witness } = boot(t2);
    await Witness.start(
      { rounds: [{ label: 'Round I', text: 'Crowley:\nA line.' }] },
      makeDeps({
        restoreSession: () => {
          called = true;
        },
      })
    );
    assert.equal(called, false);
  });

  await t.test(
    'exit stops playback, clears the stage, and collapses it — restoreSession is not called again',
    async t2 => {
      const restored = [];
      const { document, window, module: Witness } = boot(t2);
      await Witness.start(
        { id: 'sess-42', rounds: [{ label: 'Round I', text: 'Crowley:\nA line.' }] },
        makeDeps({ restoreSession: id => restored.push(id) })
      );
      assert.deepEqual(restored, ['sess-42']);

      window.document.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'Escape' }));

      assert.deepEqual(restored, ['sess-42'], 'exit must not call restoreSession a second time');
      assert.equal(document.getElementById('witness-stage').innerHTML, '');
      assert.equal(document.getElementById('witness-exit-btn').style.display, 'none');
      const classes = document.getElementById('stage-record').classList;
      assert.ok(classes.contains('collapsed'), 'exit collapses the stage');
      assert.equal(classes.contains('stage-only'), false, 'exiting must leave stage-only behind, not carry both');
    }
  );

  await t.test('a fresh replay reopens a collapsed stage', async t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.collapseStage();
    assert.ok(document.getElementById('stage-record').classList.contains('collapsed'));

    await Witness.start({ rounds: [{ label: 'Round I', text: 'Crowley:\nA line.' }] }, makeDeps());

    const classes = document.getElementById('stage-record').classList;
    assert.equal(classes.contains('collapsed'), false);
    assert.ok(classes.contains('stage-only'), 'starting a replay hides the record, not just un-hides the stage');
  });
});

test('live mirroring (#184): the stage renders its own copy, independent of the record', async t => {
  await t.test('liveRoundHeader and liveSpeech render into the stage only, never touching the record', t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());

    Witness.liveRoundHeader('First Movement');
    Witness.liveSpeech({ speaker: 'Crowley', text: 'The book is not the point.', memberId: 'crowley' });

    const stage = document.getElementById('witness-stage');
    assert.equal(stage.querySelectorAll('.witness-round-header').length, 1);
    assert.match(stage.querySelector('.witness-round-label').textContent, /First Movement/);
    const entry = stage.querySelector('.transcript-entry');
    assert.match(entry.querySelector('.speaker-name').textContent, /Crowley/);
    assert.match(entry.querySelector('.speech-text').textContent, /not the point/);

    assert.equal(
      document.getElementById('transcript-content').children.length,
      0,
      "the record is app.js's to fill, not witness.js's"
    );
  });

  await t.test('stage entries carry no entryId/dataset.speaker — annotation stays exclusively in the record', t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());
    Witness.liveSpeech({ speaker: 'Crowley', text: 'A claim.', memberId: 'crowley' });

    const entry = document.querySelector('#witness-stage .transcript-entry');
    assert.equal(entry.dataset.entryId, undefined);
    assert.equal(entry.dataset.speaker, undefined);
  });

  await t.test(
    'liveRoundHeader shows the exit button and a live hint, and returns a removable element for error recovery',
    t2 => {
      const { document, module: Witness } = boot(t2);
      Witness.configure(makeDeps());

      const header = Witness.liveRoundHeader('First Movement');
      assert.equal(document.getElementById('witness-exit-btn').style.display, '');
      assert.match(document.getElementById('witness-hint').textContent, /Live/);

      // Mirrors app.js's error-recovery path: a failed round removes both the
      // record's header (h.remove()) and the stage's mirror (this return value).
      header.remove();
      assert.equal(document.querySelectorAll('#witness-stage .witness-round-header').length, 0);
    }
  );

  await t.test(
    'liveTypingStart/Set/liveClearTyping manage a growing placeholder, swapped by the next liveSpeech',
    t2 => {
      const { document, module: Witness } = boot(t2);
      Witness.configure(makeDeps());

      Witness.liveTypingStart('Crowley');
      let typing = document.querySelector('#witness-stage .transcript-typing');
      assert.ok(typing, 'a typing placeholder should appear');
      assert.match(typing.querySelector('.speaker-name').textContent, /Crowley/);

      // #219: liveTypingSet replaces the whole open-beat text each call
      // (app.js recomputes it from the growing buffer via splitIntoBeats)
      // rather than appending a raw delta.
      Witness.liveTypingSet('The book');
      Witness.liveTypingSet('The book is not the point.');
      assert.equal(document.querySelector('#witness-stage .typing-text').textContent, 'The book is not the point.');

      Witness.liveClearTyping();
      assert.equal(document.querySelectorAll('#witness-stage .transcript-typing').length, 0);

      Witness.liveSpeech({ speaker: 'Crowley', text: 'The book is not the point.', memberId: 'crowley' });
      assert.equal(document.querySelectorAll('#witness-stage .transcript-entry').length, 1);
    }
  );

  // #400: liveSpeech() used to call window.Voice.speak() synchronously and
  // discard whatever promise it returned, so nothing gated a second beat's
  // speak() call on the first beat's audio actually finishing -- voice.js's
  // own speak() interrupts whatever is still playing the instant it's
  // called again, which cut a member off mid-sentence on nearly every beat
  // once live convene started streaming beats faster than anyone could
  // actually talk. A first pass serialized just the Voice.speak() calls;
  // real-world testing showed that wasn't enough on its own -- the *visual*
  // side (typing indicators, settled cards) kept advancing unpaced, so the
  // room still raced far ahead of what was actually playing. The live turn
  // queue below gates both together: a second beat doesn't even become
  // visible until the first beat's full turn -- speech plus the same
  // WITNESS_MIN_PAUSE breathing pause replay's advance() uses -- is done.
  await t.test(
    '#400: a second live beat does not speak (or become visible) until the first beat is fully done',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      async function flushMicrotasks(n = 4) {
        for (let i = 0; i < n; i++) await Promise.resolve();
      }

      const calls = [];
      const resolvers = [];
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: text => {
            calls.push(text);
            return new Promise(resolve => resolvers.push(resolve));
          },
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { document, module: Witness } = loaded;
      Witness.configure(makeDeps());

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' });
      await flushMicrotasks();
      assert.deepEqual(calls, ['One.'], 'the second beat must not have spoken while the first is still in flight');
      assert.equal(
        document.querySelectorAll('#witness-stage .transcript-entry').length,
        1,
        "Blavatsky's turn must not be visible yet either -- it is queued, not just its audio"
      );

      resolvers[0](); // "One." finishes
      await flushMicrotasks();
      assert.deepEqual(
        calls,
        ['One.'],
        'a short breathing pause (WITNESS_MIN_PAUSE) still separates beats, same as replay'
      );
      assert.equal(document.querySelectorAll('#witness-stage .transcript-entry').length, 1);

      t2.mock.timers.tick(1200); // WITNESS_MIN_PAUSE at 1x speed
      await flushMicrotasks();
      assert.deepEqual(calls, ['One.', 'Two.'], 'once the pause elapses, the second beat should start speaking');
      assert.equal(document.querySelectorAll('#witness-stage .transcript-entry').length, 2);
    }
  );

  // #400: a beat still queued behind a still-playing one must not start
  // talking after the live session that queued it has already ended (stage
  // reset, or the stage collapsed to show the record) -- resetLiveSpeechQueue
  // (called from clearRoom/collapseStage) must orphan it.
  await t.test(
    '#400: resetting the stage discards a still-queued live beat rather than letting it speak later',
    async t2 => {
      async function flushMicrotasks(n = 4) {
        for (let i = 0; i < n; i++) await Promise.resolve();
      }

      const calls = [];
      const resolvers = [];
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: text => {
            calls.push(text);
            return new Promise(resolve => resolvers.push(resolve));
          },
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { module: Witness } = loaded;
      Witness.configure(makeDeps());

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' });
      await flushMicrotasks();
      assert.deepEqual(calls, ['One.']);

      Witness.resetLiveStage(); // clears the stage mid-flight, orphaning the queued "Two."
      resolvers[0](); // "One." (already superseded) finishes
      await flushMicrotasks();
      assert.deepEqual(
        calls,
        ['One.'],
        'the queued second beat must not speak into a stage that has already been reset'
      );
    }
  );

  await t.test('liveReset clears the stage and reopens it; resetLiveStage clears without forcing it open', t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());
    Witness.liveRoundHeader('Round I');
    Witness.collapseStage();
    let classes = document.getElementById('stage-record').classList;
    assert.ok(classes.contains('collapsed'));
    assert.equal(classes.contains('stage-only'), false);

    Witness.resetLiveStage();
    assert.equal(document.getElementById('witness-stage').innerHTML, '');
    classes = document.getElementById('stage-record').classList;
    assert.ok(classes.contains('collapsed'), 'resetLiveStage must not reopen a collapsed stage');
    assert.equal(classes.contains('stage-only'), false);

    Witness.liveRoundHeader('Round II');
    Witness.liveReset();
    assert.equal(document.getElementById('witness-stage').innerHTML, '');
    classes = document.getElementById('stage-record').classList;
    assert.equal(classes.contains('collapsed'), false, 'liveReset reopens for a fresh convene');
    assert.ok(classes.contains('stage-only'), 'a fresh convene defaults to stage-only, hiding the record');
  });
});

test('collapse/reopen: exitClicked dispatches to whichever mode is active, never touching the record', async t => {
  await t.test('with no replay running, exitClicked just collapses the stage', t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());
    Witness.liveRoundHeader('Round I');

    Witness.exitClicked();

    const classes = document.getElementById('stage-record').classList;
    assert.ok(classes.contains('collapsed'));
    assert.equal(classes.contains('stage-only'), false);
    // Live mirroring is not a replay -- exitClicked() must not clear stage
    // content the way ending a replay does; the convene (and its mirrored
    // beats) keep going underneath a collapsed stage.
    assert.equal(document.querySelectorAll('#witness-stage .witness-round-header').length, 1);
  });

  await t.test('reopenStage scrolls the stage to its latest content', t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());
    Witness.collapseStage();

    Witness.reopenStage();

    const classes = document.getElementById('stage-record').classList;
    assert.equal(classes.contains('collapsed'), false);
    assert.ok(classes.contains('stage-only'));
  });

  await t.test('collapseStage and reopenStage are mutually exclusive across repeated calls', t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());
    const classes = document.getElementById('stage-record').classList;

    Witness.reopenStage();
    assert.ok(classes.contains('stage-only'));
    assert.equal(classes.contains('collapsed'), false);

    Witness.collapseStage();
    assert.ok(classes.contains('collapsed'));
    assert.equal(classes.contains('stage-only'), false);

    Witness.reopenStage();
    assert.ok(classes.contains('stage-only'));
    assert.equal(classes.contains('collapsed'), false);
  });

  await t.test("collapseStage catches up the record's scroll position, which was inert while hidden", t2 => {
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());
    const recordScroll = document.getElementById('record-scroll');
    // Simulate what a hidden (display:none) element's real layout would be
    // once revealed -- jsdom gives every element scrollHeight 0, which is
    // exactly the "still hidden" case this test needs to distinguish from.
    Object.defineProperty(recordScroll, 'scrollHeight', { value: 640, configurable: true });
    recordScroll.scrollTop = 0;

    Witness.collapseStage();

    assert.equal(recordScroll.scrollTop, 640, 'revealing the record should land on its latest content, not the top');
  });
});

test('the room (#257): dialogue composited onto the scene, replacing the #202 toggle', async t => {
  await t.test(
    'before enableRoom(), everything still renders into the text stage — the unmodified pre-#257 fallback',
    t2 => {
      const { document, module: Witness } = boot(t2);
      Witness.configure(makeDeps());
      Witness.liveSpeech({ speaker: 'Crowley', text: 'A line.', memberId: 'crowley' });

      assert.equal(document.getElementById('stage-pane').classList.contains('room-active'), false);
      assert.ok(document.querySelector('#witness-stage .transcript-entry'));
      assert.equal(document.querySelectorAll('#room-speech-layer .room-speech-card').length, 0);
    }
  );

  await t.test(
    'enableRoom() marks the stage pane active and routes live speech into a member-anchored card, not the text stage',
    t2 => {
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, { crowley: { x: 120, y: 200, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      assert.ok(document.getElementById('stage-pane').classList.contains('room-active'));

      Witness.liveSpeech({ speaker: 'Crowley', text: 'The book is not the point.', memberId: 'crowley' });

      assert.equal(
        document.getElementById('witness-stage').innerHTML,
        '',
        'room mode should not also write into the text stage'
      );
      const card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.ok(card, 'a card should appear in the room layer');
      assert.match(card.querySelector('.speaker-name').textContent, /Crowley/);
      assert.match(card.querySelector('.speech-text').textContent, /not the point/);
      assert.equal(card.style.left, '120px');
      assert.equal(card.style.top, '200px');
    }
  );

  await t.test('a card projected near the top of the room is floored, not left to grow off the top edge', t2 => {
    // Cards grow upward from their anchor (translateY(-100%)) and portraits
    // sit in the upper half of the resting shot -- verified live: a
    // realistic multi-sentence beat anchored near the actual projected y
    // rendered its top lines under the toolbar above the canvas. Manual
    // browser check confirmed the floor below fixes it.
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 100, y: 20, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'Near the top.', memberId: 'crowley' });

    const card = document.querySelector('#room-speech-layer .room-speech-card');
    assert.equal(
      parseInt(card.style.top, 10) >= 150,
      true,
      'a card anchored high on screen should be floored, not left at its raw projected y'
    );
  });

  await t.test("a card hides rather than render off-canvas when the member's seat isn't currently visible", t2 => {
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 50, y: 50, visible: false } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'Unseen.', memberId: 'crowley' });

    const card = document.querySelector('#room-speech-layer .room-speech-card');
    assert.equal(card.style.display, 'none');
  });

  await t.test(
    'a speaker with no seat to anchor to (e.g. an interjection) reads into the room event strip, not a card',
    t2 => {
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, {});
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: '— a voice from elsewhere —', text: 'A knock.', memberId: null });

      assert.equal(document.querySelectorAll('#room-speech-layer .room-speech-card').length, 0);
      const entry = document.querySelector('#room-events .room-event-entry');
      assert.ok(entry);
      assert.match(entry.textContent, /A knock\./);
    }
  );

  await t.test('liveTypingStart/Set grow the same card liveSpeech later settles, never a second element', t2 => {
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveTypingStart('Crowley', 'crowley');
    let card = document.querySelector('#room-speech-layer .room-speech-card');
    assert.ok(card, 'typing should open a card');
    assert.ok(latestEntry(card).classList.contains('room-card-entry-typing'));

    Witness.liveTypingSet('The book');
    Witness.liveTypingSet('The book is not the point.');
    assert.equal(latestEntryText(card, '.typing-text'), 'The book is not the point.');

    Witness.liveClearTyping();
    Witness.liveSpeech({ speaker: 'Crowley', text: 'The book is not the point.', memberId: 'crowley' });

    assert.equal(
      document.querySelectorAll('#room-speech-layer .room-speech-card').length,
      1,
      'typing and settled states share one card, not two'
    );
    card = document.querySelector('#room-speech-layer .room-speech-card');
    assert.equal(
      document.querySelectorAll('#room-speech-layer .room-card-entry').length,
      1,
      'the typing entry settles in place -- still one entry, not a second'
    );
    assert.equal(latestEntry(card).classList.contains('room-card-entry-typing'), false);
    assert.match(latestEntryText(card), /not the point/);
  });

  await t.test('two seats close together on screen get stacked instead of overlapping', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, {
      crowley: { x: 100, y: 50, visible: true },
      blavatsky: { x: 110, y: 50, visible: true },
    });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    // #400: only one turn is ever live at a time now -- Blavatsky's card
    // doesn't exist until Crowley's turn has fully played out.
    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    await advancePastLiveTurn(t2);
    Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' });

    const tops = [...document.querySelectorAll('#room-speech-layer .room-speech-card')].map(c =>
      parseInt(c.style.top, 10)
    );
    assert.equal(tops.length, 2);
    assert.notEqual(tops[0], tops[1], 'seats projected close together in x should not land at the same y');
  });

  await t.test(
    'round headers read into the room event strip, and liveLull still returns a real, appendable element for the Continue/Let it end controls',
    t2 => {
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, {});
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveRoundHeader('First Movement');
      assert.equal(document.querySelectorAll('#room-events .witness-round-header').length, 1);
      assert.equal(document.querySelectorAll('#witness-stage .witness-round-header').length, 0);

      // app.js's awaitLull() appends a live lull's Continue/Let it end buttons
      // directly into whatever liveLull() returns -- it has to be a real node,
      // not a stand-in, wherever it's actually visible.
      const lullEl = Witness.liveLull('The room draws breath.');
      assert.ok(document.querySelectorAll('#room-events .transcript-lull').length, 1);
      const btn = document.createElement('button');
      lullEl.appendChild(btn);
      assert.equal(lullEl.querySelector('button'), btn);
    }
  );

  await t.test(
    'replay composites into the room exactly like live mirroring, and go-back removes the last entry rather than the whole card',
    async t2 => {
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.enableRoom();
      await Witness.start(
        {
          rounds: [{ label: 'Round I', text: 'Crowley:\nFirst thing.\n\nCrowley:\nSecond thing.' }],
        },
        makeDeps()
      );
      // start() already rendered block 0 (the header) via its own advance().

      Witness.advance(); // "First thing."
      let card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.match(latestEntryText(card), /First thing/);
      assert.equal(document.querySelectorAll('#room-speech-layer .room-speech-card').length, 1);
      assert.equal(document.querySelectorAll('#room-speech-layer .room-card-entry').length, 1);

      Witness.advance(); // "Second thing." -- same card, a second entry stacked on top (#287)
      card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.match(latestEntryText(card), /Second thing/);
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-speech-card').length,
        1,
        'still one card, not a second'
      );
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry').length,
        2,
        'the second beat stacks a new entry rather than overwriting the first'
      );

      // goBack() isn't part of the public API -- driven the same way the
      // left-arrow key does in the real page.
      window.document.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'ArrowLeft' }));
      card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry').length,
        1,
        'going back should remove the entry it added, not the whole card'
      );
      assert.match(latestEntryText(card), /First thing/, 'going back should leave the card showing its prior turn');
    }
  );

  await t.test('exit clears the room the same way it clears the text stage', async t2 => {
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.enableRoom();
    await Witness.start({ rounds: [{ label: 'Round I', text: 'Crowley:\nA line.' }] }, makeDeps());
    Witness.advance();
    assert.ok(document.querySelector('#room-speech-layer .room-speech-card'));

    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'Escape' }));

    assert.equal(document.getElementById('room-speech-layer').innerHTML, '');
    assert.equal(document.getElementById('room-events').innerHTML, '');
  });

  // #457: the room's visual grammar for a splinter — both participants'
  // entries dimmed/tagged as an aside, and a connector line drawn between
  // their two seat anchors once both cards are up.
  await t.test(
    'a splinter (`thread`) tags both participants as an aside and draws a connector between their seats',
    async t2 => {
      // #400: only one member's turn is ever on screen at a time -- each
      // liveSpeech below needs its predecessor's pacing delay to clear
      // before it renders, same as the scrollback (#287) tests below.
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, {
        crowley: { x: 100, y: 200, visible: true },
        blavatsky: { x: 300, y: 200, visible: true },
      });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      const thread = { id: 'splinter-1-0', participants: ['crowley', 'blavatsky'] };
      // Kept to 3 words or fewer -- witnessReadingTime floors at
      // WITNESS_MIN_PAUSE (1200ms) only below that, which is what
      // advancePastLiveTurn's single 1200ms tick assumes (same convention
      // the scrollback (#287) tests below use, e.g. "One."/"Two.").
      // An ordinary beat first, to confirm it stays untagged and draws nothing.
      Witness.liveSpeech({ speaker: 'Crowley', text: 'For the table.', memberId: 'crowley' });
      await advancePastLiveTurn(t2);
      assert.equal(document.querySelectorAll('#room-thread-layer .room-thread-line').length, 0);

      Witness.liveSpeech({ speaker: 'Crowley', text: 'I doubt it.', memberId: 'crowley', thread });
      await advancePastLiveTurn(t2);
      // Still only one participant's card up -- no line to draw yet.
      assert.equal(document.querySelectorAll('#room-thread-layer .room-thread-line').length, 0);

      // Renders synchronously (the queue was empty going in, per liveSpeech's
      // own comment above) -- asserting right away, rather than awaiting
      // another pacing tick first, matters here: ticking further would sweep
      // past Crowley's own fade timer (scheduled fresh by the aside beat's
      // renderRoomCard, above) and remove his card before this check runs.
      Witness.liveSpeech({ speaker: 'Blavatsky', text: 'So did I.', memberId: 'blavatsky', thread });

      const cards = [...document.querySelectorAll('#room-speech-layer .room-speech-card')];
      assert.equal(cards.length, 2);
      const crowleyEntries = [...cards[0].querySelectorAll('.room-card-entry')];
      assert.equal(
        crowleyEntries[0].classList.contains('card-entry-aside'),
        false,
        'the main-thread beat stays untagged'
      );
      assert.ok(crowleyEntries[1].classList.contains('card-entry-aside'), "Crowley's aside beat is tagged");
      assert.ok(
        cards[1].querySelector('.room-card-entry').classList.contains('card-entry-aside'),
        "Blavatsky's aside beat is tagged"
      );

      const lines = document.querySelectorAll('#room-thread-layer .room-thread-line');
      assert.equal(lines.length, 1, 'a connector is drawn once both participants have a card up');
      assert.equal(lines[0].getAttribute('x1'), '100');
      assert.equal(lines[0].getAttribute('x2'), '300');
    }
  );

  // #579: a confessional is a one-participant thread — its own card
  // treatment, and no connector (there's no second seat to draw to).
  await t.test('a confessional (`thread.kind`) tags its entry distinctly and draws no connector', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, {
      crowley: { x: 100, y: 200, visible: true },
      blavatsky: { x: 300, y: 200, visible: true },
    });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    const thread = { id: 'confessional-1-0', kind: 'confessional', participants: ['crowley'] };
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Alone with it.', memberId: 'crowley', thread });

    const entry = document.querySelector('#room-speech-layer .room-speech-card .room-card-entry');
    assert.ok(entry.classList.contains('card-entry-confessional'));
    assert.equal(entry.classList.contains('card-entry-aside'), false);
    assert.equal(document.querySelectorAll('#room-thread-layer .room-thread-line').length, 0);
  });
});

test("scrollback (#287): a member's card is a short-lived stack of recent beats, not just the latest", async t => {
  await t.test('consecutive beats from the same member accumulate as separate entries, oldest first', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    await advancePastLiveTurn(t2); // clear #400's live turn queue between beats
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Two.', memberId: 'crowley' });
    await advancePastLiveTurn(t2);
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Three.', memberId: 'crowley' });

    assert.equal(
      document.querySelectorAll('#room-speech-layer .room-speech-card').length,
      1,
      'three beats from one member still share a single card, not three'
    );
    const card = document.querySelector('#room-speech-layer .room-speech-card');
    const entries = [...document.querySelectorAll('#room-speech-layer .room-card-entry')];
    assert.equal(entries.length, 3, 'three beats should stack as three entries on that card');
    assert.deepEqual(
      entries.map(e => e.querySelector('.speech-text').textContent),
      ['One.', 'Two.', 'Three.'],
      'entries stay in speaking order, oldest first, so scrolling up reads backward through the turn'
    );
    assert.match(
      latestEntryText(card),
      /Three\./,
      'the newest beat is the one left in view without the reader having to scroll'
    );
  });

  await t.test('a typing placeholder settles into a new entry, not a rewrite of the whole stack', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    await advancePastLiveTurn(t2);
    Witness.liveTypingStart('Crowley', 'crowley');
    Witness.liveTypingSet('Two');
    Witness.liveClearTyping();
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Two.', memberId: 'crowley' });

    const entries = [...document.querySelectorAll('#room-speech-layer .room-card-entry')];
    assert.equal(entries.length, 2, "the settled typing beat is the stack's second entry, not a third node");
    assert.equal(entries[0].querySelector('.speech-text').textContent, 'One.');
    assert.equal(entries[1].querySelector('.speech-text').textContent, 'Two.');
  });

  await t.test('the whole stack fades together once the newest entry has had its reading time', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    await advancePastLiveTurn(t2);
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Two.', memberId: 'crowley' });

    // Fading resets on every new beat (scheduleCardFade), so the two-entry
    // stack should still be intact well past "One."'s own reading time.
    t2.mock.timers.tick(1200);
    assert.ok(
      document.querySelector('#room-speech-layer .room-speech-card'),
      'a new beat should reset the fade clock for the whole stack, not just its own entry'
    );

    // "Two."'s own reading time (WITNESS_MIN_PAUSE) + the fade grace marks
    // the card fading; the fade-out transition then removes it. Two ticks,
    // not one -- the second setTimeout is only scheduled once the first
    // actually fires, so mock timers need a separate tick to reach it.
    t2.mock.timers.tick(1200 + 1500);
    t2.mock.timers.tick(550);
    assert.equal(
      document.querySelectorAll('#room-speech-layer .room-speech-card').length,
      0,
      'once nothing new arrives, the whole stack -- every entry -- fades away together'
    );
  });

  await t.test(
    "a nearby card's stacking offset clears its own rendered height, not a flat guess (regression: two members' stacks bled into each other on screen)",
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, {
        crowley: { x: 100, y: 200, visible: true },
        blavatsky: { x: 110, y: 200, visible: true },
      });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      await advancePastLiveTurn(t2); // #400: Blavatsky's turn can't render until Crowley's has fully played
      Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' });

      const [crowleyCard, blavatskyCard] = document.querySelectorAll('#room-speech-layer .room-speech-card');
      // jsdom never lays anything out (every rect comes back zero-height),
      // so stub a realistic stacked-card height -- taller than the old flat
      // 92px offset (style.css's CARD_STACK_OFFSET), the same as a card
      // that has accumulated a few beats really would be.
      blavatskyCard.getBoundingClientRect = () => ({
        height: 260,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        x: 0,
        y: 0,
      });

      // Trigger another reposition pass now that the stub is in place --
      // Crowley's own third beat, clear of the live turn queue, does it for
      // both cards (repositionRoomCards always repositions everything at
      // once). Blavatsky's fade timer (scheduleCardFade) has well over a
      // second left at this point, so her card is still on screen to offset
      // against.
      await advancePastLiveTurn(t2);
      Witness.liveSpeech({ speaker: 'Crowley', text: 'Three.', memberId: 'crowley' });

      const crowleyTop = parseInt(crowleyCard.style.top, 10);
      const blavatskyTop = parseInt(blavatskyCard.style.top, 10);
      assert.equal(
        blavatskyTop - crowleyTop,
        260,
        "the offset should equal the nearby card's own rendered height, not the old flat 92px guess that let taller stacks overlap"
      );
    }
  );
});

// #529: scheduleCardFade used to count only witnessReadingTime(text)'s WPM
// estimate, with no connection to whether Voice.speak()'s promise (real
// ElevenLabs/Web Speech audio for that same beat) had actually resolved -- a
// card could fade and be removed while audio was still narrating it. The
// fade now waits for whichever finishes later -- the WPM estimate or real
// audio completion -- before starting its grace-period countdown.
test('room card fade (#529): a card does not fade while its own audio is still playing', async t => {
  await t.test(
    'a short beat is kept on screen well past its WPM estimate until Voice.speak() resolves, then the grace period',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      let resolveSpeech;
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: () =>
            new Promise(resolve => {
              resolveSpeech = resolve;
            }),
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { document, window, module: Witness } = loaded;
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      await flushMicrotasks();

      // "One." floors to WITNESS_MIN_PAUSE (1200ms) -- if the fade still
      // counted only that WPM estimate, this tick would already be well past
      // it plus the 1500ms grace, and the card would be long gone.
      t2.mock.timers.tick(10000);
      assert.ok(
        document.querySelector('#room-speech-layer .room-speech-card'),
        'the card should still be on screen -- Voice.speak() has not resolved yet'
      );

      resolveSpeech();
      await flushMicrotasks();
      t2.mock.timers.tick(1499); // ROOM_CARD_FADE_GRACE_MS - 1
      assert.ok(
        document.querySelector('#room-speech-layer .room-speech-card'),
        'the grace period has not fully elapsed since audio actually finished'
      );
      t2.mock.timers.tick(1);
      t2.mock.timers.tick(550); // ROOM_CARD_FADE_TRANSITION_MS
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-speech-card').length,
        0,
        'once audio has actually finished and the grace period elapses, the card fades'
      );
    }
  );

  await t.test('a beat whose audio finishes fast is still held for the WPM estimate before fading', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.Voice = { speak: () => Promise.resolve(), stop: () => {} }; // audio "finishes" on the next microtask
    });
    t2.after(loaded.cleanup);
    const { document, window, module: Witness } = loaded;
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    // Long enough that its WPM estimate (words / 180wpm) clears the 1200ms
    // floor by a comfortable, assertable margin -- 15 words is ~5000ms.
    const text = 'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.';
    Witness.liveSpeech({ speaker: 'Crowley', text, memberId: 'crowley' });
    await flushMicrotasks(); // lets Voice's already-resolved promise settle

    t2.mock.timers.tick(4999);
    assert.ok(
      document.querySelector('#room-speech-layer .room-speech-card'),
      "audio finished immediately, but the card must still wait out the beat's own reading-time estimate"
    );
    t2.mock.timers.tick(1); // reading-time estimate now elapsed
    t2.mock.timers.tick(1500); // grace period
    t2.mock.timers.tick(550); // fade-out transition
    assert.equal(
      document.querySelectorAll('#room-speech-layer .room-speech-card').length,
      0,
      'once the longer of the two estimates has elapsed plus the grace period, the card fades'
    );
  });
});

test('recap (#506): "what did he just say" steps backward/forward through already-spoken live turns', async t => {
  await t.test('is a no-op before anything has been said', t2 => {
    const { module: Witness } = boot(t2);
    assert.doesNotThrow(() => Witness.recapBack());
    assert.doesNotThrow(() => Witness.recapForward());
  });

  await t.test(
    're-renders the most recently spoken turn as a fresh card entry and re-triggers Voice.speak()',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      let speakCalls = 0;
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: () => {
            speakCalls++;
            return Promise.resolve();
          },
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { document, window, module: Witness } = loaded;
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: 'Crowley', text: 'The book is not the point.', memberId: 'crowley' });
      await flushMicrotasks();
      assert.equal(speakCalls, 1);

      Witness.recapBack();
      assert.equal(speakCalls, 2, 'recap re-triggers Voice.speak() for the same block');

      const card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.equal(
        card.querySelectorAll('.room-card-entry').length,
        2,
        'recap appends a fresh entry (#287 stack) rather than mutating the original'
      );
      assert.match(latestEntryText(card), /not the point/);
    }
  );

  await t.test('repeated recapBack() presses walk further back through multi-turn history', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.Voice = { speak: () => Promise.resolve(), stop: () => {} };
    });
    t2.after(loaded.cleanup);
    const { document, window, module: Witness } = loaded;
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'First turn.', memberId: 'crowley' });
    await advancePastLiveTurn(t2);
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Second turn.', memberId: 'crowley' });
    await advancePastLiveTurn(t2);
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Third turn.', memberId: 'crowley' });
    await advancePastLiveTurn(t2);

    const card = () => document.querySelector('#room-speech-layer .room-speech-card');

    Witness.recapBack();
    assert.match(latestEntryText(card()), /Third turn/, 'first press recaps the most recent turn');

    Witness.recapBack();
    assert.match(latestEntryText(card()), /Second turn/, 'second press steps one turn further back');

    Witness.recapBack();
    assert.match(latestEntryText(card()), /First turn/, 'third press reaches the oldest turn in history');

    Witness.recapBack();
    assert.match(latestEntryText(card()), /First turn/, 'pressing back again at the oldest turn is a no-op');

    Witness.recapForward();
    assert.match(latestEntryText(card()), /Second turn/, 'forward steps back toward the live edge');

    Witness.recapForward();
    assert.match(latestEntryText(card()), /Third turn/, 'forward reaches the most recent turn');

    const entriesBefore = card().querySelectorAll('.room-card-entry').length;
    Witness.recapForward();
    assert.equal(
      card().querySelectorAll('.room-card-entry').length,
      entriesBefore,
      'forward past the most recent turn returns to the live edge without rendering anything'
    );
  });

  await t.test('is a no-op while replay is active -- goBack() already covers that surface', async t2 => {
    const { document, module: Witness } = boot(t2);
    await Witness.start({ id: 's1', rounds: [{ label: 'Round I', text: 'Crowley:\nOne.' }] }, makeDeps());
    const before = document.getElementById('witness-stage').innerHTML;

    Witness.recapBack();
    Witness.recapForward();
    assert.equal(
      document.getElementById('witness-stage').innerHTML,
      before,
      'replay owns the stage; recap must not render into it'
    );
  });

  await t.test('clearing the room (liveReset) drops what there was to recap', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    let speakCalls = 0;
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.Voice = {
        speak: () => {
          speakCalls++;
          return Promise.resolve();
        },
        stop: () => {},
      };
    });
    t2.after(loaded.cleanup);
    const { window, module: Witness } = loaded;
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    await flushMicrotasks();
    assert.equal(speakCalls, 1);

    Witness.liveReset();
    Witness.recapBack();
    assert.equal(speakCalls, 1, 'a fresh stage has nothing left to recap');
  });
});

// #279's original per-member, WPM-only room hold is gone -- superseded by
// #400's global live turn queue (see that section's own comment in
// witness.js). #279 held one member's card back from clobbering *itself*
// too fast but explicitly let different members race independently, and it
// coalesced a burst down to only the latest pending mutation, silently
// dropping an intermediate beat if a fresher one (or a round transition)
// arrived first. Real-world testing after #400's first pass showed that
// wasn't enough on its own -- serializing only the audio, not the visuals,
// let the room race many turns ahead of what was actually playing. This
// suite now exercises the replacement: everything is global (any member can
// hold anyone else back), real-audio-paced when voice is on and WPM-paced
// otherwise (exactly replay's own model), extends to stage mode (previously
// entirely unpaced live), and never drops a turn -- every one gets its
// moment, in order.
test("live turn queue (#400): only one member's turn is ever on screen at a time, in order, nothing dropped", async t => {
  await t.test(
    'a second beat from the same member is held, not shown, until the first has had its reading time',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      let card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.match(latestEntryText(card), /One\./);

      Witness.liveSpeech({ speaker: 'Crowley', text: 'Two.', memberId: 'crowley' });
      card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.match(
        latestEntryText(card),
        /One\./,
        'the second beat must not clobber the first before its reading time is up'
      );
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry').length,
        1,
        'still one entry, the second beat is queued, not appended'
      );

      // WITNESS_MIN_PAUSE -- the reading-time floor for a beat this short.
      await advancePastLiveTurn(t2);
      card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.match(
        latestEntryText(card),
        /Two\./,
        'once the first turn is done, the queued beat takes its place as the next entry'
      );
    }
  );

  await t.test(
    'a typing indicator opened right after a beat closes does not clobber the just-shown card mid-turn',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      // app.js's startStreamEntry opens a fresh typing placeholder in the same
      // synchronous call that just closed a beat -- reproduce that here.
      Witness.liveTypingStart('Crowley', 'crowley');
      let card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry-typing').length,
        0,
        'typing must not overwrite the settled entry before the previous turn is done'
      );
      assert.match(latestEntryText(card), /One\./);

      // Chunks keep streaming in while the previous turn still holds the
      // floor -- every one is buffered on the queued turn, not lost.
      Witness.liveTypingSet('T');
      Witness.liveTypingSet('Two');

      await advancePastLiveTurn(t2);
      card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry-typing').length,
        1,
        'once the previous turn is done, the queued typing indicator takes over as the next entry'
      );
      assert.equal(
        latestEntryText(card, '.typing-text'),
        'Two',
        'the latest typing text buffered while queued is shown the instant it takes the floor'
      );
    }
  );

  await t.test(
    'a beat that settles before its own typing indicator ever became visible still renders — nothing is dropped',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      Witness.liveTypingStart('Crowley', 'crowley'); // queued behind "One."
      Witness.liveSpeech({ speaker: 'Crowley', text: 'Two.', memberId: 'crowley' }); // settles that same queued turn

      await advancePastLiveTurn(t2);
      const card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry-typing').length,
        0,
        'the turn was already fully settled by the time it took the floor -- no stray typing entry left behind'
      );
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry').length,
        2,
        '#279 used to coalesce/drop a beat in this exact shape -- #400 keeps both'
      );
      assert.match(latestEntryText(card), /Two\./);
    }
  );

  await t.test(
    'a different member is held back exactly like the same member would be -- the floor is shared',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, {
        crowley: { x: 10, y: 10, visible: true },
        blavatsky: { x: 200, y: 10, visible: true },
      });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' });

      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-speech-card').length,
        1,
        "#400: Blavatsky's card must not appear until Crowley's turn is done -- a different member is not a loophole"
      );

      await advancePastLiveTurn(t2);
      const cards = [...document.querySelectorAll('#room-speech-layer .room-speech-card')];
      assert.equal(cards.length, 2, "Blavatsky's turn takes the floor once Crowley's is done");
      assert.match(cards[1].querySelector('.speech-text').textContent, /Two\./);
    }
  );

  await t.test('stage mode (no scene) is paced too -- #400 extended the floor beyond the room', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());

    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Two.', memberId: 'crowley' });

    assert.equal(
      document.querySelectorAll('#witness-stage .transcript-entry').length,
      1,
      'the second beat must wait, same as the room -- #279 left stage mode entirely unpaced, which #400 fixes too'
    );

    await advancePastLiveTurn(t2);
    assert.equal(document.querySelectorAll('#witness-stage .transcript-entry').length, 2);
  });

  await t.test(
    '#423: a mid-turn generation error must not wedge the queue -- liveAbortTurn evicts the stuck turn so a retry renders',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      // app.js's onSpeaking -> liveTypingStart opens a turn, then generation
      // throws before onSpeakerDone/liveSpeech ever settles it -- the turn
      // sits at the front of the queue with block: null. app.js's abort()
      // calls liveClearTyping() (a no-op in room mode) and, as of #423,
      // liveAbortTurn().
      Witness.liveTypingStart('Crowley', 'crowley');
      Witness.liveClearTyping();
      Witness.liveAbortTurn();

      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-speech-card').length,
        0,
        "the stuck turn's orphaned typing entry must be cleaned up, not left behind for the retry to collide with"
      );

      // Retry: a fresh streamPost succeeds.
      Witness.liveTypingStart('Crowley', 'crowley');
      Witness.liveSpeech({ speaker: 'Crowley', text: 'Retried line.', memberId: 'crowley' });

      const card = document.querySelector('#room-speech-layer .room-speech-card');
      assert.match(
        latestEntryText(card),
        /Retried line\./,
        "without evicting the stuck turn, advanceLiveTurnQueue's guard would block the retry forever"
      );
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry-typing').length,
        0,
        'no stray typing entry left over from the aborted turn'
      );
    }
  );

  await t.test('#423: liveAbortTurn also unwedges stage mode (no scene)', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());

    Witness.liveTypingStart('Crowley', 'crowley');
    Witness.liveClearTyping();
    Witness.liveAbortTurn();

    Witness.liveTypingStart('Crowley', 'crowley');
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Retried line.', memberId: 'crowley' });

    assert.match(
      document.querySelector('#witness-stage .transcript-entry .speech-text')?.textContent || '',
      /Retried line\./
    );
  });

  await t.test('#423: liveAbortTurn is a no-op once the front turn has already settled', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();

    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    // Nothing stuck -- an abort firing after the turn already settled (e.g.
    // a race with a later, unrelated error) must not touch the queue.
    Witness.liveAbortTurn();

    const card = document.querySelector('#room-speech-layer .room-speech-card');
    assert.match(
      latestEntryText(card),
      /One\./,
      'the settled turn must survive an abort that arrives too late to matter'
    );
  });

  await t.test(
    '#521: liveTypingStart itself evicts a stale unsettled turn, unlike #423 which needed an explicit liveAbortTurn call',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const { document, window, module: Witness } = boot(t2);
      stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
      Witness.configure(makeDeps());
      Witness.enableRoom();

      // pipeline.js's fix for #521 re-fires onSpeakerStart before a retry
      // attempt -- app.js's onSpeaking handler turns that into another
      // liveTypingStart call for the same member, with no error and no
      // liveAbortTurn in between (the round never rejects; the server retry
      // is invisible to the client except for this second `speaking`
      // event). The first attempt's turn never reached liveSpeech, so its
      // `block` is still null when the second liveTypingStart arrives.
      Witness.liveTypingStart('Crowley', 'crowley');
      Witness.liveTypingStart('Crowley', 'crowley');
      Witness.liveSpeech({ speaker: 'Crowley', text: 'Retried line.', memberId: 'crowley' });

      const cards = document.querySelectorAll('#room-speech-layer .room-speech-card');
      assert.equal(cards.length, 1, 'the abandoned first attempt must not leave a second, stuck card behind');
      assert.match(
        latestEntryText(cards[0]),
        /Retried line\./,
        "without self-eviction, advanceLiveTurnQueue's guard on the abandoned attempt's turn would block the retry forever"
      );
      assert.equal(
        document.querySelectorAll('#room-speech-layer .room-card-entry-typing').length,
        0,
        'no stray typing entry left over from the abandoned first attempt'
      );
    }
  );

  await t.test('#521: the same self-eviction unwedges stage mode (no scene)', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());

    Witness.liveTypingStart('Crowley', 'crowley');
    Witness.liveTypingStart('Crowley', 'crowley');
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Retried line.', memberId: 'crowley' });

    assert.match(
      document.querySelector('#witness-stage .transcript-entry .speech-text')?.textContent || '',
      /Retried line\./
    );
    assert.equal(document.querySelectorAll('#witness-stage .transcript-entry').length, 1);
  });

  await t.test('#521: liveTypingStart does not evict a prior turn that already settled', async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, module: Witness } = boot(t2);
    Witness.configure(makeDeps());

    // Ordinary back-to-back beats: the first settles via liveSpeech before
    // the second's liveTypingStart ever arrives -- nothing stale to evict.
    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    Witness.liveTypingStart('Blavatsky', 'blavatsky');
    Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' });

    await advancePastLiveTurn(t2);
    const entries = document.querySelectorAll('#witness-stage .transcript-entry .speech-text');
    assert.equal(entries.length, 2, "a settled turn must survive a later, unrelated speaker's liveTypingStart");
    assert.match(entries[0].textContent, /One\./);
    assert.match(entries[1].textContent, /Two\./);
  });
});

// #527: the live turn queue very often knows a turn's block before it
// reaches the front (generation outruns speech) -- maybePrefetchUpcoming()
// takes advantage of that by kicking off Voice.prefetch() for whichever turn
// sits one behind the one currently playing, so its ElevenLabs audio is
// already loading by the time it's needed.
test('live prefetch (#527): the turn one behind the one now playing starts loading early', async t => {
  await t.test(
    'liveSpeech() for a later turn prefetches it the moment it lands one behind the one playing',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const calls = [];
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: () => undefined,
          prefetch: (text, memberId) => calls.push({ text, memberId }),
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { module: Witness } = loaded;
      Witness.configure(makeDeps());

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
      assert.deepEqual(calls, [], 'nothing queued behind the only turn yet -- no prefetch target');

      // Blavatsky's turn lands right behind Crowley's while Crowley is still
      // playing (paced on the WPM floor, unresolved) -- this is exactly the
      // "generation outran speech" case the comment above describes.
      Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' });
      assert.deepEqual(
        calls,
        [{ text: 'Two.', memberId: 'blavatsky' }],
        "Blavatsky's turn is one behind the one now playing -- prefetch it immediately, not once it's on screen"
      );
    }
  );

  await t.test(
    'the look-ahead also fires when the queue shifts and a new turn starts playing, not only from liveSpeech()',
    async t2 => {
      t2.mock.timers.enable({ apis: ['setTimeout'] });
      const calls = [];
      const loaded = loadPublicModule('witness.js', FIXTURE, window => {
        window.Voice = {
          speak: () => undefined,
          prefetch: (text, memberId) => calls.push({ text, memberId }),
          stop: () => {},
        };
      });
      t2.after(loaded.cleanup);
      const { document, module: Witness } = loaded;
      Witness.configure(makeDeps());

      Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' }); // playing
      Witness.liveSpeech({ speaker: 'Blavatsky', text: 'Two.', memberId: 'blavatsky' }); // one behind -- prefetched above
      Witness.liveSpeech({ speaker: 'Crowley', text: 'Three.', memberId: 'crowley' }); // two behind -- not yet

      calls.length = 0; // isolate what the upcoming shift itself triggers
      await advancePastLiveTurn(t2); // "One." finishes and shifts out -- "Two." becomes the one playing
      assert.deepEqual(
        calls,
        [{ text: 'Three.', memberId: 'crowley' }],
        'once "Two." takes the floor, "Three." is now one behind it and should start loading -- this happens inside ' +
          'advanceLiveTurnQueue() as the queue shifts, with no liveSpeech() call of its own to trigger it'
      );
      const entries = document.querySelectorAll('#witness-stage .transcript-entry .speech-text');
      assert.match(
        entries[entries.length - 1]?.textContent || '',
        /Two\./,
        'sanity check: "Two." is in fact the one now on screen'
      );
    }
  );
});

test('playback speed (#288): one multiplier reaches room-mode holds, replay, and the old stage alike', async t => {
  await t.test('defaults to 1x, cycles through the preset speeds, and persists the choice', t2 => {
    const { document, window, module: Witness } = boot(t2);
    const btn = () => document.getElementById('witness-speed-btn').textContent;

    assert.equal(btn(), '1×');

    Witness.cycleSpeed();
    assert.equal(btn(), '1.5×');
    assert.equal(window.localStorage.getItem('sc-witness-speed'), '1.5');

    Witness.cycleSpeed();
    assert.equal(btn(), '2×');
    Witness.cycleSpeed();
    assert.equal(btn(), '0.75×', 'cycling past the fastest preset wraps to the slowest');
    Witness.cycleSpeed();
    assert.equal(btn(), '1×', 'and back to the default completes the cycle');
  });

  // #477: the speed control used to only reach the *next* Voice.speak() call
  // -- a mid-utterance change had no effect on the line currently playing.
  // setSpeed() now also tells voice.js to re-pace whatever's already in
  // flight; window.Voice may be absent entirely (unsupported browser), so
  // this must not throw when it's undefined.
  await t.test('cycling speed calls Voice.updateSpeed() with the new multiplier, to re-pace the in-flight line', t2 => {
    const updateSpeedCalls = [];
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.Voice = { speak: () => undefined, stop: () => {}, updateSpeed: v => updateSpeedCalls.push(v) };
    });
    t2.after(loaded.cleanup);
    const { module: Witness } = loaded;

    Witness.cycleSpeed(); // 1x -> 1.5x
    assert.deepEqual(updateSpeedCalls, [1.5]);

    Witness.cycleSpeed(); // 1.5x -> 2x
    assert.deepEqual(updateSpeedCalls, [1.5, 2]);
  });

  await t.test('cycling speed with no window.Voice at all does not throw', t2 => {
    const loaded = loadPublicModule('witness.js', FIXTURE); // no window.Voice stub
    t2.after(loaded.cleanup);
    assert.doesNotThrow(() => loaded.module.cycleSpeed());
  });

  await t.test('a speed persisted from a prior session is honored on the next load', t2 => {
    const { document } = boot2WithSpeed(t2, '2');
    assert.equal(document.getElementById('witness-speed-btn').textContent, '2×');
  });

  await t.test('an invalid persisted value falls back to 1x rather than breaking pacing', t2 => {
    const { document } = boot2WithSpeed(t2, 'not-a-number');
    assert.equal(document.getElementById('witness-speed-btn').textContent, '1×');
  });

  function boot2WithSpeed(t2, storedValue) {
    const loaded = loadPublicModule('witness.js', FIXTURE, window => {
      window.localStorage.setItem('sc-witness-speed', storedValue);
    });
    t2.after(loaded.cleanup);
    return loaded;
  }

  await t.test("2x halves a room card's #400 live-turn-queue floor", async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, window, module: Witness } = boot(t2);
    stubScene(window, { crowley: { x: 10, y: 10, visible: true } });
    Witness.configure(makeDeps());
    Witness.enableRoom();
    Witness.cycleSpeed(); // 1x -> 1.5x
    Witness.cycleSpeed(); // 1.5x -> 2x

    Witness.liveSpeech({ speaker: 'Crowley', text: 'One.', memberId: 'crowley' });
    Witness.liveSpeech({ speaker: 'Crowley', text: 'Two.', memberId: 'crowley' });

    // At 1x this floor is WITNESS_MIN_PAUSE (1200ms, see the #400 tests
    // above); at 2x it should flush at half that.
    await Promise.resolve();
    t2.mock.timers.tick(600);
    const card = document.querySelector('#room-speech-layer .room-speech-card');
    assert.match(latestEntryText(card), /Two\./, 'the queued turn should already have taken over at twice the speed');
  });

  await t.test("0.75x slows replay's header pause proportionally", async t2 => {
    t2.mock.timers.enable({ apis: ['setTimeout'] });
    const { document, module: Witness } = boot(t2);
    Witness.cycleSpeed(); // 1x -> 1.5x
    Witness.cycleSpeed(); // 1.5x -> 2x
    Witness.cycleSpeed(); // 2x -> 0.75x

    await Witness.start({ rounds: [{ label: 'Round I', text: 'Crowley:\nA line.' }] }, makeDeps());
    // advance() has already rendered the header block synchronously and
    // scheduled the next advance after WITNESS_PAUSE_AFTER_HEADER / 0.75.
    // At full speed (1800ms) the speech block would not yet be rendered at
    // 1800ms; at 0.75x (2400ms) it should still be pending here.
    t2.mock.timers.tick(1800);
    assert.equal(
      document.querySelectorAll('#witness-stage .transcript-entry').length,
      0,
      'the slowed-down header pause should not have elapsed yet'
    );
    t2.mock.timers.tick(600); // completes the full 2400ms
    assert.equal(document.querySelectorAll('#witness-stage .transcript-entry').length, 1);
  });
});
