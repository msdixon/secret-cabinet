'use strict';

// #142: extracted from app.js's inline "Witness mode" block, following the
// script-tag/IIFE convention public/scene/scene.js already established in
// production (window.LodgeScene). window.Witness exposes a small API; app.js
// calls into it and never touches these internals directly.
//
// The reverse also holds: this module never reaches into app.js's core
// globals (MEMBERS, currentSessionId, etc.) directly. Where playback needs
// core data or logic -- member records, speaker-name resolution, markup
// escaping, restoring a session on exit -- app.js passes it in as an
// argument, the same way app.js hands scene.js activeMembers via
// updateSeats([...activeMembers]).
//
// #184 (defaults inversion, see docs/archive/DESIGN-184-STAGE-DEFAULT.md): the stage
// (#witness-stage) and the record (app.js's #transcript-content) are two
// permanent panes rendering the same conversation, never one swapped for the
// other -- the old toggleLive()/getLiveStageEl() DOM re-parenting is gone.
// A live convene mirrors each completed beat into the stage via
// liveRoundHeader/liveSpeech/liveTyping* below, called from app.js's
// existing render call sites (addRoundHeader, startStreamEntry) right after
// they write the same beat into the record. This is a second, lighter
// render -- not a DOM move -- so it deliberately does NOT carry entryId or
// dataset.speaker the way record entries do: annotation stays exclusively in
// the record (#184's decision), and the stage's .transcript-entry elements
// are presentation-only, built by renderWitnessBlock exactly like replay.
//
// Revision, post-#206 review: both panes still render live, but only one is
// ever VISIBLE -- the same streaming text showing twice at once turned out
// to be unreadable, not "linked." collapseStage()/reopenStage() toggle
// mutually exclusive classes on #stage-record: .stage-only (stage showing,
// record hidden -- the default the instant a convene starts) and .collapsed
// (record showing, stage hidden -- entered automatically once a convene
// reaches its natural pause, or any time via Exit, which still never stops
// a still-running convene). The record keeps accumulating while hidden;
// live annotation during an active convene is deferred rather than
// designed for, since a hidden pane isn't a workable annotation surface.
// See docs/archive/DESIGN-184-STAGE-DEFAULT.md's Revision section.
//
// #257 retired #202's wordless Text/Room toggle: the stage described above
// (#witness-stage's scrolling bubble column) is now the fallback for when
// the 3D scene never initializes. When it does, "the room" (#257) below
// takes over as the one stage there is, and it renders these same beats as
// DOM cards composited over the WebGL canvas -- see that section's own
// comment for the mechanism.
window.Witness = (function () {
  let deps = null; // core helpers/data -- see configure() below

  // configure() is called once at app.js's init (same pattern as
  // window.Export/window.Sessions) so deps exists before the first live
  // convene, not just once replay starts. start() also re-sets deps from its
  // own argument, in case a caller passes a fresher snapshot.
  function configure(injectedDeps) {
    deps = injectedDeps;
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  // ── Shared speaker-side tracking ─────────────────────────────────────────────
  // Used by both live mirroring and replay. Never runs concurrently with
  // either (a session is either being watched live or replayed, never both),
  // so one set of module vars is safe -- each entry point below resets it.
  let lastSpeakerId = null;
  let currentSpeakerSide = 'right';

  function getSpeakerSide(speakerId) {
    if (speakerId === '—') return currentSpeakerSide;
    if (speakerId !== lastSpeakerId) {
      currentSpeakerSide = currentSpeakerSide === 'left' ? 'right' : 'left';
      lastSpeakerId = speakerId;
    }
    return currentSpeakerSide;
  }

  function memberGlyph(memberId) {
    const m = memberId && deps.members.find(mm => mm.id === memberId);
    return m?.glyph || '';
  }

  // #333 -- roster.json's hand-set voiceGender field, for Voice.speak()'s
  // gender-aware Web Speech voice pick. deps.members is the only place this
  // data lives client-side; voice.js deliberately doesn't reach for it
  // itself (see that module's own header comment).
  function memberVoiceGender(memberId) {
    const m = memberId && deps.members.find(mm => mm.id === memberId);
    return m?.voiceGender || null;
  }

  // #338 -- same pattern for roster.json's hand-set voiceDemeanor field,
  // for Voice.speak()'s demeanor-aware pitch/rate bias.
  function memberVoiceDemeanor(memberId) {
    const m = memberId && deps.members.find(mm => mm.id === memberId);
    return m?.voiceDemeanor || null;
  }

  // ── The room (#257) ──────────────────────────────────────────────────────
  // #202 shipped a wordless Text/Room toggle -- a user choice between two
  // renderings, one of them mute. #257 retires that choice: there is one
  // stage now. Whenever the 3D scene actually initializes (app.js's
  // initSceneLayer calls enableRoom() on success), the room becomes the
  // stage and every live-mirrored or replayed beat composites into it as a
  // DOM speech card anchored to the speaking member's seat -- Vector3.Project
  // via window.LodgeScene.getSeatScreenPosition, a card positioned at that
  // screen point, layered over the WebGL canvas. #witness-stage's bubble
  // rendering survives only as the fallback for when the scene never
  // initializes (no WebGL, ?noscene, sc-scene-disabled) -- sceneAvailable
  // stays false and every render below falls through to it unchanged.
  let sceneAvailable = false;

  function enableRoom() {
    sceneAvailable = true;
    document.getElementById('stage-pane')?.classList.add('room-active');
  }

  // Round headers, lulls, and unattributed action lines aren't anchored to
  // any one member's seat -- they read into a small fixed strip at the top
  // of the room instead. In stage mode this is just #witness-stage itself,
  // same as before #257.
  function eventContainer() {
    return sceneAvailable ? document.getElementById('room-events') : document.getElementById('witness-stage');
  }

  function roomLayer() {
    return document.getElementById('room-speech-layer');
  }

  function threadLayer() {
    return document.getElementById('room-thread-layer');
  }

  // memberId -> card element currently shown, keyed so a member's typing
  // placeholder and settled bubble are the same DOM node (swapped in place,
  // not removed and recreated -- avoids a flicker between the two states).
  const roomCards = new Map();
  const roomCardFadeTimers = new Map();
  let roomRepositionHandle = null;

  // #457: the room's one piece of "these two, apart from everyone else"
  // grammar — a faint line drawn between the two seats currently trading a
  // splinter, reusing the same screen-space projection (#257's
  // getSeatScreenPosition) the cards themselves anchor to, rather than a new
  // rendering system. Deliberately not mesh/billboard rotation ("two
  // portraits turning toward each other," the issue's own image) — avatar
  // billboards always face the camera (scene.js's own comment: "avatars are
  // flat billboards... don't [independently rotate]"), and fighting that
  // invariant for a first pass risked more than it bought. A DOM connector
  // over the existing card layer gets the same "these two are linked, apart
  // from the room" read without touching scene geometry.
  //
  // threadId -> [memberId, memberId], registered by renderRoomCard whenever
  // a block carries `thread`. Never explicitly retired: a thread with no
  // live card for either participant just stops drawing (checked fresh every
  // tick in updateThreadConnectors), and clearRoom() drops the whole map
  // when a fresh convene or replay starts.
  const activeThreads = new Map();
  const threadLineEls = new Map();

  function registerThread(thread) {
    if (!thread || !thread.id || !Array.isArray(thread.participants)) return;
    // #579: a confessional's thread has one participant — nothing to connect.
    if (thread.participants.length < 2) return;
    if (!activeThreads.has(thread.id)) activeThreads.set(thread.id, thread.participants);
  }

  function updateThreadConnectors() {
    const layer = threadLayer();
    if (!layer) return;
    activeThreads.forEach((participants, threadId) => {
      const [a, b] = participants;
      const cardA = a && roomCards.get(a);
      const cardB = b && roomCards.get(b);
      let line = threadLineEls.get(threadId);
      const posA = cardA && window.LodgeScene?.getSeatScreenPosition?.(a);
      const posB = cardB && window.LodgeScene?.getSeatScreenPosition?.(b);
      if (!posA?.visible || !posB?.visible) {
        if (line) {
          line.remove();
          threadLineEls.delete(threadId);
        }
        return;
      }
      if (!line) {
        line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.setAttribute('class', 'room-thread-line');
        layer.appendChild(line);
        threadLineEls.set(threadId, line);
      }
      line.setAttribute('x1', posA.x);
      line.setAttribute('y1', posA.y);
      line.setAttribute('x2', posB.x);
      line.setAttribute('y2', posB.y);
    });
  }
  let liveTypingMemberId = null;

  // Settled cards linger long enough to read, then fade -- unlike the
  // scrolling stage, the room has no history to scroll through, so a card
  // that never left would just accumulate. Cancelled if the same member
  // speaks (or starts typing) again first.
  const ROOM_CARD_FADE_GRACE_MS = 1500;
  const ROOM_CARD_FADE_TRANSITION_MS = 550;

  function cancelCardFade(memberId) {
    const pending = roomCardFadeTimers.get(memberId);
    if (pending) {
      pending.cancel();
      roomCardFadeTimers.delete(memberId);
    }
  }

  function fadeCardNow(memberId) {
    const card = roomCards.get(memberId);
    if (!card) return;
    card.classList.add('room-card-fading');
    setTimeout(() => {
      if (roomCards.get(memberId) === card) {
        card.remove();
        roomCards.delete(memberId);
      }
    }, ROOM_CARD_FADE_TRANSITION_MS);
  }

  // #529: this used to count only witnessReadingTime(text)'s WPM estimate,
  // with no connection to whether the ElevenLabs/Web Speech audio for that
  // same text was still playing -- a card could fade and vanish mid-sentence
  // while Voice was still narrating it. `spoken`, when passed, is the same
  // Voice.speak() promise renderWitnessBlock already paces advance()/the live
  // turn queue on (#336): it resolves once audio for this beat has actually
  // finished (or errored). The grace-period countdown now only starts once
  // *both* the WPM estimate and (if something is playing) that real
  // completion have happened -- i.e. whichever is longer -- so a long clip
  // that runs past the WPM guess no longer gets cut short. `spoken` is
  // undefined for every case where nothing was spoken (voice off,
  // unsupported, or empty after stripping asides), and the WPM estimate is
  // the only signal there is then, unchanged from before.
  function scheduleCardFade(memberId, text, spoken) {
    cancelCardFade(memberId);
    const minDelayMs = witnessReadingTime(text);
    const audioPending = spoken && typeof spoken.then === 'function';
    let minElapsed = false;
    let audioDone = !audioPending;
    let cancelled = false;

    const maybeStartGrace = () => {
      if (cancelled || !minElapsed || !audioDone) return;
      const timer = setTimeout(() => fadeCardNow(memberId), ROOM_CARD_FADE_GRACE_MS);
      roomCardFadeTimers.set(memberId, { cancel: () => clearTimeout(timer) });
    };

    const minTimer = setTimeout(() => {
      minElapsed = true;
      maybeStartGrace();
    }, minDelayMs);
    roomCardFadeTimers.set(memberId, {
      cancel: () => {
        cancelled = true;
        clearTimeout(minTimer);
      },
    });

    if (audioPending) {
      spoken.then(() => {
        audioDone = true;
        maybeStartGrace();
      });
    }
  }

  // #257's other named rough edge: nudge a card down when its horizontal
  // band overlaps the previous one's, sorted left-to-right -- a simple
  // stacking heuristic, not real collision resolution, but enough for the
  // handful of seats that can plausibly be showing a card at once.
  const CARD_COLLISION_WIDTH = 280; // #291: tracks .room-speech-card's max-width (style.css)
  // #287 fix: this used to be a flat guess -- fine back when a card held one
  // beat and was rarely taller than this. Now a card's a stack that
  // routinely reaches its 320px max-height (style.css), and a flat 92px
  // offset left two nearby members' cards overlapping -- their text visibly
  // bled into each other on screen (reported live, two screenshots). The
  // fix below reads the card's own rendered height instead, so the offset
  // actually clears it; this constant survives only as the floor jsdom
  // (zero-height layout) needs to keep repositioning testable at all.
  const CARD_STACK_OFFSET = 92;
  // A card grows upward from its seat point (CSS translateY(-100%), so it
  // reads as "hovering above the portrait"), and portraits themselves sit in
  // the upper half of the room's resting shot -- a longer turn can then grow
  // tall enough to poke above the canvas into the toolbar above it. Not a
  // real collision system, just a floor on how high the anchor point itself
  // is allowed to sit, so the card has room to grow into.
  const CARD_MIN_TOP = 150;

  function repositionRoomCards() {
    const placed = [];
    roomCards.forEach((card, memberId) => {
      const pos = window.LodgeScene?.getSeatScreenPosition?.(memberId);
      if (!pos || !pos.visible) {
        card.style.display = 'none';
        return;
      }
      card.style.display = '';
      placed.push({ card, x: pos.x, y: Math.max(pos.y, CARD_MIN_TOP) });
    });
    placed.sort((a, b) => a.x - b.x);
    let prev = null;
    placed.forEach(p => {
      let y = p.y;
      if (prev && Math.abs(p.x - prev.x) < CARD_COLLISION_WIDTH) {
        // A card grows upward from its anchor (translateY(-100%) below), so
        // clearing the previous card's bottom edge (sitting at prev.y) means
        // pushing *this* card's own anchor down by *this* card's own
        // height, not the previous card's -- offsetting by the wrong
        // card's height is exactly what let two stacked cards overlap.
        const ownHeight = p.card.getBoundingClientRect().height || 0;
        y = prev.y + Math.max(ownHeight, CARD_STACK_OFFSET);
      }
      p.card.style.left = `${p.x}px`;
      p.card.style.top = `${y}px`;
      prev = { x: p.x, y };
    });
    // CARD_MIN_TOP is a floor on the anchor point, not on the card's own
    // rendered top edge -- a long turn can still grow tall enough to poke
    // above the room. Measuring the actual laid-out box and nudging it back
    // in catches that regardless of how tall the content turned out to be.
    // jsdom (module-convention/witness.test.js) lays out nothing, so every
    // rect here is zero-height and this is a no-op there -- CARD_MIN_TOP
    // above is what those tests actually exercise.
    const room = document.getElementById('witness-room');
    const roomRect = room?.getBoundingClientRect();
    if (roomRect && roomRect.height) {
      placed.forEach(p => {
        const cardRect = p.card.getBoundingClientRect();
        const overflowTop = roomRect.top - cardRect.top;
        if (overflowTop > 0) {
          p.card.style.top = `${parseFloat(p.card.style.top) + overflowTop}px`;
        }
      });
    }
    // #457: rides the same continuous tick as the cards themselves, so a
    // connector tracks the camera's easing exactly as the two cards it joins
    // do.
    updateThreadConnectors();
  }

  // The camera keeps easing toward whoever's speaking (#232) even between a
  // card's own content updates, so cards need to track it continuously, not
  // just reposition once per beat. Runs only while at least one card is
  // shown; each render call also positions immediately so a card never waits
  // a frame to appear in the right place.
  function roomRepositionTick() {
    repositionRoomCards();
    roomRepositionHandle =
      roomCards.size && typeof requestAnimationFrame === 'function' ? requestAnimationFrame(roomRepositionTick) : null;
  }

  function touchRoomLoop() {
    repositionRoomCards();
    if (roomRepositionHandle == null && roomCards.size && typeof requestAnimationFrame === 'function') {
      roomRepositionHandle = requestAnimationFrame(roomRepositionTick);
    }
  }

  function stopRoomLoop() {
    if (roomRepositionHandle != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(roomRepositionHandle);
    }
    roomRepositionHandle = null;
  }

  function clearRoom() {
    roomCardFadeTimers.forEach((_, memberId) => cancelCardFade(memberId));
    roomCards.clear();
    const layer = roomLayer();
    if (layer) layer.innerHTML = '';
    const events = document.getElementById('room-events');
    if (events) events.innerHTML = '';
    // #457: threads are scoped to one convene/replay -- a fresh one starting
    // shouldn't draw a stale connector left over from the last session's
    // splinter.
    activeThreads.clear();
    threadLineEls.clear();
    const tLayer = threadLayer();
    if (tLayer) tLayer.innerHTML = '';
    liveTypingMemberId = null;
    liveSpeechHistory = []; // #506: a fresh stage has nothing of its own to recap yet
    recapCursor = null;
    stopRoomLoop();
    resetLiveTurnQueue(); // #400: a fresh stage shouldn't inherit a queued-but-not-yet-spoken turn from whatever came before
  }

  function speakerNameHtml(memberId, speaker) {
    const nc = memberId ? `voice-${memberId}` : '';
    const glyph = memberGlyph(memberId) ? `<span class="speaker-glyph">${memberGlyph(memberId)}</span>` : '';
    return `<div class="speaker-name ${nc}">${glyph}${deps.escapeHTML(speaker)}</div>`;
  }

  // #457: `thread` (present only on a splinter's two beats — {id,
  // participants}, see pipeline.js) gets a plain-text tag here rather than
  // relying only on the container's aside styling class (renderRoomCard/
  // renderSpeechBeat below) -- color/border alone isn't a reliable enough
  // signal for "the room doesn't hear this."
  //
  // #579: a confessional's thread carries `kind: 'confessional'` (a
  // splinter's carries no kind) and gets its own tag word — see threadClass
  // below for the matching container styling.
  function isConfessional(thread) {
    return thread?.kind === 'confessional';
  }

  // The container class suffix for a threaded beat: 'aside' for a splinter,
  // 'confessional' for #579's one-member aside, null for an ordinary beat.
  function threadClass(thread) {
    if (!thread) return null;
    return isConfessional(thread) ? 'confessional' : 'aside';
  }

  function speechBodyHtml({ text, annotation, thread }) {
    let bodyHtml = '<div class="bubble-body">';
    if (thread) bodyHtml += `<div class="thread-tag">${threadClass(thread)}</div>`;
    bodyHtml += `<div class="speech-text">${deps.renderActions(text)}</div>`;
    if (annotation) bodyHtml += `<div class="witness-annotation">↳ ${deps.escapeHTML(annotation)}</div>`;
    bodyHtml += '</div>';
    return bodyHtml;
  }

  function speechHtml(block) {
    return speakerNameHtml(block.memberId, block.speaker) + speechBodyHtml(block);
  }

  // ── #287: a member's card is a short-lived stack, not one overwritten
  // beat ──────────────────────────────────────────────────────────────────
  // getOrCreateCard builds the persistent per-member shell once (speaker
  // name + an empty .room-card-entries column); every beat after that
  // appends a .room-card-entry rather than replacing the card's content, so
  // the last few turns stay on screen and -- once they outgrow the card's
  // max-height (style.css) -- scroll, the same way #291 already made one
  // overlong beat scrollable. The whole stack still fades together
  // (scheduleCardFade) on inactivity; this is backscroll for the current
  // burst of speech, not a standing history.
  function getOrCreateCard(memberId, speaker) {
    let card = roomCards.get(memberId);
    if (card) return card;
    card = document.createElement('div');
    card.className = 'room-speech-card';
    card.innerHTML = `${speakerNameHtml(memberId, speaker)}<div class="room-card-entries"></div>`;
    roomLayer()?.appendChild(card);
    roomCards.set(memberId, card);
    return card;
  }

  function cardEntries(card) {
    return card.querySelector('.room-card-entries');
  }

  // A card holds at most one open typing entry at a time -- queried rather
  // than tracked in a parallel map, since renderRoomCard settling it always
  // leaves at most one behind to find.
  function openTypingEntry(card) {
    return card.querySelector('.room-card-entry-typing');
  }

  function scrollCardToLatest(card) {
    card.scrollTop = card.scrollHeight;
  }

  // A freshly-appended entry should open showing its own opening lines, not
  // the tail of the whole card. scrollCardToLatest (still right while a
  // single entry's text is actively growing -- keeps a live-typed line in
  // view, and #287's "reader already following the stack" case) is wrong
  // for a beat that lands complete in one shot, with no typing phase
  // (replay's renderRoomCard, or a settled beat that reused nothing): a
  // passage longer than the card's max-height would open scrolled straight
  // to its end, its opening lines hidden behind the sticky .speaker-name
  // header. This scrolls just far enough that the entry's top clears the
  // header -- the browser clamps scrollTop to the valid range on its own,
  // so an entry near the top of a short card is left effectively
  // unscrolled. #476.
  function scrollCardToEntryStart(card, entry) {
    const header = card.querySelector('.speaker-name');
    const headerBottom = header ? header.getBoundingClientRect().bottom : card.getBoundingClientRect().top;
    card.scrollTop += entry.getBoundingClientRect().top - headerBottom;
  }

  // Renders one settled speech beat into a member's card, anchored to their
  // seat. A member with no seat to anchor to (interject's "a voice from
  // elsewhere", memberId null) reads into the event strip instead, same
  // markup, same as it would in stage mode. Returns { undo } so replay's
  // go-back can reverse exactly this render.
  function renderRoomCard(block) {
    const { memberId, speaker } = block;
    if (!memberId) {
      const el = document.createElement('div');
      el.className = 'transcript-entry room-event-entry';
      el.innerHTML = speechHtml(block);
      eventContainer()?.appendChild(el);
      return { undo: () => el.remove() };
    }
    cancelCardFade(memberId);
    const card = getOrCreateCard(memberId, speaker);
    const typing = openTypingEntry(card);

    // A beat that settles an already-open typing placeholder reuses that
    // same entry node (no flicker between the two states, same invariant
    // the old single-card version kept); otherwise it's a fresh entry
    // appended to the stack. Replay never opens a typing entry (it settles
    // beats directly), so this branch -- and the undo below that restores
    // typing markup -- exercises only during live mirroring, where the
    // returned undo is discarded (see liveSpeech).
    let entry;
    let restore;
    if (typing) {
      entry = typing;
      const prevHtml = entry.innerHTML;
      entry.classList.remove('room-card-entry-typing');
      restore = () => {
        entry.innerHTML = prevHtml;
        entry.classList.add('room-card-entry-typing');
      };
    } else {
      entry = document.createElement('div');
      entry.className = 'room-card-entry';
      cardEntries(card).appendChild(entry);
      restore = () => {
        entry.remove();
        if (!cardEntries(card).children.length) {
          card.remove();
          roomCards.delete(memberId);
        }
      };
    }
    // #457: the aside styling class lives on the entry, not the card shell —
    // a member's card is a stack (#287) that can hold both ordinary and
    // splinter beats across one passage, so the card itself never gets a
    // fixed "this member is asiding" state.
    entry.classList.toggle('card-entry-aside', threadClass(block.thread) === 'aside');
    entry.classList.toggle('card-entry-confessional', threadClass(block.thread) === 'confessional');
    entry.innerHTML = speechBodyHtml(block);
    registerThread(block.thread);
    // typing: this entry's tail was already being followed as its text grew
    // (setRoomTypingText below) -- keep following it. Fresh entry: it just
    // landed complete with no typing phase (replay's own path here), so
    // show its start instead of jumping to the card's tail. #476.
    if (typing) scrollCardToLatest(card);
    else scrollCardToEntryStart(card, entry);
    touchRoomLoop();
    // #529: the real fade schedule needs to know whether Voice.speak() is
    // narrating this same text, which isn't called until renderWitnessBlock
    // gets back the `undo` below -- see the scheduleCardFade call there.
    return {
      undo: () => {
        cancelCardFade(memberId);
        restore();
        touchRoomLoop();
      },
    };
  }

  function renderRoomTyping(name, memberId) {
    if (!memberId) return; // nothing to anchor a typing indicator to
    cancelCardFade(memberId);
    const card = getOrCreateCard(memberId, name);
    const entry = document.createElement('div');
    entry.className = 'room-card-entry room-card-entry-typing';
    entry.innerHTML =
      '<div class="bubble-body"><div class="speech-text typing-text transcript-stream-live"></div></div>';
    cardEntries(card).appendChild(entry);
    // A newly opened beat should show its own start, not the card's tail
    // (#476) -- setRoomTypingText below takes over tail-following once its
    // text starts growing past the card's height.
    scrollCardToEntryStart(card, entry);
    touchRoomLoop();
  }

  function setRoomTypingText(text) {
    const card = liveTypingMemberId && roomCards.get(liveTypingMemberId);
    const el = card && openTypingEntry(card)?.querySelector('.typing-text');
    if (el) el.textContent = text;
    // #291: the card now caps its own height and scrolls internally rather
    // than growing without bound, so a beat that outgrows it needs to be
    // kept scrolled to the tail as it's typed -- the stage's plain-text
    // fallback already does the equivalent (liveTypingSet's stage.scrollTop
    // = stage.scrollHeight below).
    if (card) scrollCardToLatest(card);
  }

  // A speech block reading as pure action lines (e.g. "*stands and paces*")
  // renders into the room event strip, not the speaker's own card -- see
  // renderWitnessBlock's speech branch below.
  function isAllActionText(text) {
    const nonEmptyLines = text
      .trim()
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    return nonEmptyLines.length > 0 && nonEmptyLines.every(l => /^\*[^*]+\*$/.test(l));
  }

  // ── Stage chrome: hint text, exit button, collapse/reopen ──────────────────
  let hasStageContent = false;

  function setHint(text) {
    const hint = document.getElementById('witness-hint');
    if (hint) hint.textContent = text;
  }

  function markStageActive() {
    if (hasStageContent) return;
    hasStageContent = true;
    const btn = document.getElementById('witness-exit-btn');
    if (btn) btn.style.display = '';
  }

  // Clears the stage back to idle. `reopen` distinguishes the two real
  // callers: a brand-new live convene should default to showing the
  // performance (reopen=true), while restoring a past session into the
  // record should leave the stage collapsed if the user had it that way
  // (reopen=false) -- restoring is a read-only record operation, not an
  // invitation back into the stage.
  function clearStage(reopen) {
    const stage = document.getElementById('witness-stage');
    if (stage) stage.innerHTML = '';
    clearRoom();
    const prog = document.getElementById('witness-progress');
    if (prog) prog.style.display = 'none';
    const btn = document.getElementById('witness-exit-btn');
    if (btn) btn.style.display = 'none';
    lastSpeakerId = null;
    currentSpeakerSide = 'right';
    hasStageContent = false;
    setHint('');
    if (reopen) reopenStage();
  }

  // #359: a live convene opens the stage in place -- .stage-only grows it to
  // 75vh, but the page itself never scrolls, so on a typical viewport the
  // stage renders below the fold behind the still-visible control rail.
  // scrollIntoView brings it into view the same way start() already does for
  // replay (below); prefers-reduced-motion (Principle 4, docs/PRINCIPLES.md)
  // downgrades the animated scroll to an instant jump.
  function scrollToStage() {
    document.getElementById('stage-pane')?.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
    });
  }

  function liveReset() {
    clearStage(true);
    scrollToStage();
  }
  function resetLiveStage() {
    clearStage(false);
  }

  // Enters "the record" view: stage hidden, record showing full height.
  // Called on Exit (live or replay) and automatically once the user lets a
  // meeting end at a lull -- see app.js's closeMeeting().
  function collapseStage() {
    window.Voice?.stop(); // #29: the stage that was driving speech is about to be hidden
    resetLiveTurnQueue(); // #400: don't let a turn still queued behind it start talking into a hidden stage
    const el = document.getElementById('stage-record');
    el?.classList.remove('stage-only');
    el?.classList.add('collapsed');
    // The record may have been hidden (display:none) this whole time, which
    // zeroes scrollHeight -- app.js's recordFollow() calls during that
    // window were inert. Catch up now that layout is real, so revealing it
    // lands on the latest speech, not wherever scrollTop last landed (0).
    const recordScroll = document.getElementById('record-scroll');
    if (recordScroll) recordScroll.scrollTop = recordScroll.scrollHeight;
  }

  // Enters "the stage" view: record hidden, stage showing full height --
  // the default the instant a live convene starts (via liveReset()) and
  // whenever replay begins (via start()). Mutually exclusive with
  // collapseStage() above: the two panes never render live at once.
  function reopenStage() {
    const el = document.getElementById('stage-record');
    el?.classList.remove('collapsed');
    el?.classList.add('stage-only');
    const stage = document.getElementById('witness-stage');
    if (stage) stage.scrollTop = stage.scrollHeight;
  }

  // ── Live mirroring (#184, #257) ──────────────────────────────────────────────
  // Each call renders one already-settled beat wherever the active surface is
  // (the room's cards/event strip, or #witness-stage as a fallback) via the
  // same createHeaderEl/createLullEl/renderRoomCard helpers replay's
  // renderWitnessBlock() uses below -- ignoring any returned pacing delay,
  // since live beats appear as fast as the room actually speaks, not on a
  // reading-time schedule.
  //
  // liveRoundHeader returns its element (unlike liveSpeech/liveTyping*)
  // because app.js's addRoundHeader() does the same for the record, and its
  // callers pair the two: on a failed round, they call both h.remove() (the
  // record) and this return value's .remove() (the stage/room), so a round
  // that never actually happened doesn't linger as a performed beat.
  function liveRoundHeader(label) {
    markStageActive();
    setHint('◉ Live — the room is speaking');
    return createHeaderEl(label);
  }

  // #245's live counterpart to the replayed 'lull' block above — mirrors the
  // record's divider onto the active surface when a passage reaches its pause.
  //
  // Returns its element, and app.js needs it for more than error recovery this
  // time: only one pane is ever visible (see the .stage-only/.collapsed note
  // atop this file), and during a live meeting that pane is the stage. The
  // Continue / Let it end controls have to hang off this copy, or the user
  // would be asked to decide on a divider they cannot see.
  function liveLull(note) {
    markStageActive();
    setHint('◉ Live — the room has paused');
    return createLullEl(note);
  }

  // ── Live turn queue (#400) ───────────────────────────────────────────────
  // liveTypingStart/liveTypingSet/liveSpeech get called synchronously and
  // immediately by app.js as text streams in, paced by generation speed, not
  // speech -- see the "Live mirroring" comment above. An earlier pass at
  // #400 serialized just the Voice.speak() calls (voice.js has no queue of
  // its own -- every call interrupts whatever audio is still playing) so
  // audio no longer cut itself off. That fixed the literal cutoff, but nothing
  // gated the *visual* side on that same real-world pace: typing indicators
  // kept opening and cards kept settling as fast as generation produced text,
  // while the now-fully-serialized audio could only catch up at real
  // speaking speed. In a lively multi-member round the room would race many
  // turns ahead of what was actually playing -- a member's next turn, or a
  // different member's entirely, already on screen (sometimes already
  // superseded again) before the audio for their previous line had even
  // started. The old #279 room-hold this replaces made it worse in that
  // state: it held one member's card back from clobbering *itself* too fast
  // (WPM-estimated, not real-audio-paced) but explicitly let different
  // members race independently ("different members are never held back by
  // each other"), and it coalesced a burst down to only the latest pending
  // mutation -- a member's actual last turn could be silently dropped if a
  // fresher one (or a round transition) arrived before its hold's timer
  // ever flushed it.
  //
  // Replacement: liveTypingStart/liveTypingSet/liveSpeech together describe
  // one member's "turn" on the shared spotlight. Every turn is pushed onto
  // one global FIFO in the order it was generated; only the turn at the
  // front is ever rendered. A turn's typing preview (if any) shows the
  // instant it reaches the front -- generation usually outruns speech, so by
  // then it's often already fully known -- and once it's settled (liveSpeech
  // has been called for it), it renders for real and starts Voice.speak();
  // the next turn in line only becomes visible once that resolves (or,
  // nothing spoken, WITNESS_MIN_PAUSE later -- the same floor #279 used,
  // just global and gapless instead of per-member and lossy). Nothing is
  // ever dropped: every turn gets its moment, in order, exactly as replay's
  // advance() already guarantees for a fixed session array -- this is the
  // same one-thing-at-a-time backbone, just fed by a live stream.
  let liveTurnQueue = [];
  let liveTurnGeneration = 0;
  // #506: a bounded, append-only record of live speech blocks in the order
  // they were rendered ("what did he just say," and now "what did she say
  // before that") -- pushed the instant advanceLiveTurnQueue commits to
  // rendering a turn (see there), not once it finishes, so recapBack()
  // always has something to replay even while that turn's own audio is
  // still playing. Unlike liveTurnQueue (which .shift()s a turn the moment
  // it's played -- see the comment above that var), this never drops an
  // entry on its own; only the HISTORY_LIMIT cap below trims it, from the
  // front, oldest first. Chosen over the issue's other named option --
  // continuous Roku-style rewind -- because Voice.speak() has no
  // persisted/replayable audio object (voice.js: every call is a fresh
  // synthesis), so there is no audio timeline to scrub; a discrete jump
  // between already-known turn boundaries is the only rewind this app can
  // actually do without a much bigger change to how audio is produced and
  // held. recapCursor is this history's read head: null means "at the live
  // edge, nothing recapped," otherwise an index into liveSpeechHistory.
  let liveSpeechHistory = [];
  let recapCursor = null;
  // Comfortably past any session anyone will actually want to step back
  // through by hand -- this bounds memory for a long-running live stage, not
  // real usage (see recapBack's comment for the click-count reality).
  const RECAP_HISTORY_LIMIT = 30;
  // #475: awaitLull() has nothing of its own to check the queue against -- it
  // just resolves a promise as soon as it's called, and app.js was calling it
  // (via runLullLoop) the instant streamPost resolved, which per the #400
  // comment above routinely races ahead of the queue draining. Each spot
  // below that can bring the queue to empty resolves every pending waiter, so
  // waitForLiveQueueDrain() -- the fix for #475 -- can hand runLullLoop a
  // promise that only settles once the last paced turn is actually done.
  let drainWaiters = [];

  function resolveDrainWaiters() {
    if (!drainWaiters.length) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    waiters.forEach(resolve => resolve());
  }

  function waitForLiveQueueDrain() {
    if (!liveTurnQueue.length) return Promise.resolve();
    return new Promise(resolve => drainWaiters.push(resolve));
  }

  function resetLiveTurnQueue() {
    liveTurnGeneration++;
    liveTurnQueue = [];
    if (sceneAvailable) window.LodgeScene?.setSpeaking(null);
    resolveDrainWaiters();
  }

  // typingSet/liveSpeech always target the turn most recently opened by
  // typingStart -- app.js streams exactly one speaker's turn at a time (see
  // startStreamEntry), so there is never more than one turn still being
  // typed. A turn already settled (its `block` set) before its own typing
  // ever started -- app.js's onSpeakerDone flushes any beats that hadn't
  // already closed live, with no typingStart between them -- has no "most
  // recently opened" turn to attach to, so liveSpeech pushes a fresh,
  // already-settled one instead (see liveSpeech below).
  function openLiveTurn() {
    return liveTurnQueue.length ? liveTurnQueue[liveTurnQueue.length - 1] : null;
  }

  // #527: the turn one behind the front of the queue -- if generation has
  // already outrun speech enough that its block is settled, kick off its
  // ElevenLabs fetch now, while the front turn is still speaking, rather
  // than only once it reaches the front and renders. Deliberately looks
  // only one turn ahead, matching Voice.prefetch()'s single-slot cache (see
  // that module's own comment for why prefetching further ahead isn't worth
  // it). Called both when the front turn starts settling (queue shape
  // unchanged, but the turn behind it may now be prefetchable) and from
  // liveSpeech() (a turn's block can settle after it's already sitting in
  // this position, since app.js streams one turn at a time).
  function maybePrefetchUpcoming() {
    const upcoming = liveTurnQueue[1];
    if (upcoming?.block?.type === 'speech') window.Voice?.prefetch?.(upcoming.block.text, upcoming.block.memberId);
  }

  // Renders whatever's known so far for the turn now at the front of the
  // queue -- a typing preview if its text isn't fully settled yet, or (far
  // more often in practice, since generation outruns speech) straight to
  // its final render + Voice.speak() if it is. Called every time a turn is
  // pushed, settled, or the previous front turn's pacing delay resolves.
  function advanceLiveTurnQueue() {
    const turn = liveTurnQueue[0];
    if (!turn || turn.settling) return;
    if (!turn.started) {
      turn.started = true;
      markStageActive();
      setHint('◉ Live — the room is speaking');
      // #413: camera framing rides the same paced front-of-queue signal as
      // everything else here, not the raw SSE arrival (app.js's onSpeaking
      // fires the instant generation starts, which -- per the #400 comment
      // above -- routinely races ahead of what's actually on screen for a
      // long or multi-beat turn). Framing it here means the camera only
      // moves once this turn is actually the one being shown.
      if (sceneAvailable) window.LodgeScene?.setSpeaking(turn.memberId);
      if (!turn.block) openLiveTurnTyping(turn);
    }
    if (!turn.block) return; // still being typed -- liveTypingSet/liveSpeech will call back in
    turn.settling = true;
    maybePrefetchUpcoming();
    // #506: record this turn in the recap history before capping it -- see
    // that array's own comment above for why this is append-only and bounded
    // rather than the single slot the v1 recap shipped with.
    liveSpeechHistory.push(turn.block);
    if (liveSpeechHistory.length > RECAP_HISTORY_LIMIT) {
      liveSpeechHistory.shift();
      // Everything the cursor could be pointing at just shifted down one.
      if (recapCursor !== null) recapCursor = recapCursor === 0 ? null : recapCursor - 1;
    }
    const myGeneration = liveTurnGeneration;
    const { delay } = renderWitnessBlock(turn.block);
    // Same two-step as replay's advance(): Promise.resolve(delay) is
    // already-resolved for the plain-ms-number case (voice off/unsupported),
    // so the .then() below fires on the next microtask either way -- the
    // *real* wait for that case is the setTimeout scheduled with the
    // resolved value, not the promise settling itself.
    Promise.resolve(delay).then(resolvedDelay => {
      if (myGeneration !== liveTurnGeneration) return; // stage reset mid-flight -- this queue is abandoned
      setTimeout(() => {
        if (myGeneration !== liveTurnGeneration) return;
        liveTurnQueue.shift();
        // #413: only ease the camera back to the resting shot if nothing is
        // queued up behind this turn -- if the next speaker's already
        // waiting, advanceLiveTurnQueue below reframes straight to them, so
        // this avoids a needless resting-shot flicker between back-to-back
        // turns.
        if (!liveTurnQueue.length) {
          if (sceneAvailable) window.LodgeScene?.setSpeaking(null);
          resolveDrainWaiters();
        }
        advanceLiveTurnQueue();
      }, resolvedDelay);
    });
  }

  function openLiveTurnTyping(turn) {
    liveTypingMemberId = turn.memberId;
    if (sceneAvailable) {
      renderRoomTyping(turn.name, turn.memberId);
      if (turn.typedText) setRoomTypingText(turn.typedText);
      return;
    }
    const stage = document.getElementById('witness-stage');
    if (!stage) return;
    liveTypingEl = document.createElement('div');
    liveTypingEl.className = 'transcript-typing';
    liveTypingEl.innerHTML = `<div class="speaker-name">${deps.escapeHTML(turn.name)}</div><div class="typing-text transcript-stream-live"></div>`;
    stage.appendChild(liveTypingEl);
    stage.scrollTop = stage.scrollHeight;
    if (turn.typedText) {
      liveTypingEl.querySelector('.typing-text').textContent = turn.typedText;
    }
  }

  function liveSpeech({ speaker, text, memberId, annotation, thread }) {
    const block = {
      type: 'speech',
      speaker,
      text,
      memberId: memberId || null,
      annotation: annotation || null,
      thread: thread || null,
    };
    const turn = openLiveTurn();
    if (turn && !turn.block) {
      turn.block = block;
    } else {
      liveTurnQueue.push({
        name: speaker,
        memberId: memberId || null,
        typedText: text,
        block,
        started: false,
        settling: false,
      });
    }
    advanceLiveTurnQueue();
    // #527: advanceLiveTurnQueue() above only reaches maybePrefetchUpcoming()
    // when the *front* turn is the one starting to settle -- if the front
    // turn is already mid-playback (turn.settling already true), it returns
    // immediately without looking at what's now behind it. This is exactly
    // the case where this liveSpeech() call just settled the block for the
    // turn sitting one behind the one currently playing, so call it
    // explicitly here too.
    maybePrefetchUpcoming();
  }

  // Mirrors the record's "typing" placeholder (#115) so the active surface
  // keeps its theatrical, someone-is-speaking-right-now feel rather than
  // going dark between beats. Growing raw text, not a real block -- swapped
  // for the settled bubble once liveSpeech() settles this same turn, same
  // lifecycle as the record's own typing element in app.js's
  // startStreamEntry(). In room mode this reuses (and is later overwritten
  // by) the speaking member's own card, per
  // renderRoomTyping/renderRoomCard's shared getOrCreateCard.
  let liveTypingEl = null;

  function liveTypingStart(name, memberId) {
    // #521: pipeline.js now re-fires onSpeakerStart (-> here, via app.js's
    // onSpeaking) before a retry's own attempt, not just once before the
    // first -- the reset signal the client needs to stop gluing an
    // abandoned attempt's text to the retry's. But the abandoned attempt's
    // own queue entry, if its `block` never got set (liveSpeech never
    // settled it, because the failure struck before onSpeakerEnd), would
    // otherwise still be sitting in the queue right where this call is
    // about to push a fresh one -- and advanceLiveTurnQueue's `if
    // (!turn.block) return` guard means nothing pushed after it, including
    // this retry, would ever get its moment. It's always the most recently
    // pushed entry (app.js streams exactly one turn at a time -- see the
    // comment above liveTurnQueue), so evict it the same way a whole-round
    // failure does via liveAbortTurn.
    const stale = liveTurnQueue[liveTurnQueue.length - 1];
    if (stale && !stale.block) evictUnsettledTurn(stale);
    liveTurnQueue.push({
      name,
      memberId: memberId || null,
      typedText: '',
      block: null,
      started: false,
      settling: false,
    });
    advanceLiveTurnQueue();
  }

  // #219: replaces (not appends) the typing text with the current beat's
  // full text so far. app.js recomputes the whole open beat via
  // splitIntoBeats on every chunk rather than tracking a raw delta, and
  // hands that over here -- see startStreamEntry's append().
  function liveTypingSet(text) {
    const turn = openLiveTurn();
    if (!turn) return;
    turn.typedText = text;
    if (turn !== liveTurnQueue[0] || !turn.started || turn.block) return; // not yet on screen, or already settled
    if (sceneAvailable) {
      setRoomTypingText(text);
      return;
    }
    if (!liveTypingEl) return;
    liveTypingEl.querySelector('.typing-text').textContent = text;
    const stage = document.getElementById('witness-stage');
    if (stage) stage.scrollTop = stage.scrollHeight;
  }

  function liveClearTyping() {
    // Room mode: nothing to remove -- the next liveSpeech()/renderRoomCard
    // overwrites the same card in place (see getOrCreateCard). Clearing the
    // tracked member here would just make setRoomTypingText a no-op between
    // clear and the settled render, so it's left for renderRoomCard to reset.
    if (sceneAvailable) return;
    if (liveTypingEl) {
      liveTypingEl.remove();
      liveTypingEl = null;
    }
  }

  // #506: "what did he just say" -- and, on repeated presses, "...and what
  // did she say before that." A discrete previous-turn jump (DVD-chapter-
  // style) through liveSpeechHistory, not a continuous Roku-style rewind --
  // see that array's own comment above for why: there's no persisted audio
  // to scrub, only turn boundaries to jump between. Each press steps the
  // read head (recapCursor) one turn further from the live edge; recapForward
  // walks it back. Reuses renderWitnessBlock -- the same seam live mirroring
  // and replay both already render through -- so every jump gets a fresh
  // room-card entry (or stage bubble), a fresh Voice.speak() call, and
  // correct fade scheduling for free, with no new rendering path.
  //
  // Deliberately doesn't pause or rewind the live queue itself -- a recap is
  // a glance backward, not a mode switch, matching the issue's "without
  // derailing the session" framing. In practice this is expected to be
  // pressed once or twice, not walked deep into a long session's history;
  // RECAP_HISTORY_LIMIT bounds memory for that, not the UX.
  //
  // Both no-op during replay (goBack() already covers that surface). Known
  // rough edge, unchanged from the v1 recap and left as-is rather than
  // engineered around: if a new live turn starts speaking while a recap is
  // still narrating, Voice.speak()'s single-slot playback (every call
  // interrupts whatever is currently playing -- see voice.js) means the live
  // turn wins and cuts the recap short.
  function recapBack() {
    if (witnessActive || !liveSpeechHistory.length) return;
    if (recapCursor === null) {
      recapCursor = liveSpeechHistory.length - 1;
    } else if (recapCursor > 0) {
      recapCursor--;
    } else {
      return; // already at the oldest turn this history still holds
    }
    renderWitnessBlock(liveSpeechHistory[recapCursor]);
  }

  function recapForward() {
    if (witnessActive || recapCursor === null) return; // nothing to step forward from
    if (recapCursor < liveSpeechHistory.length - 1) {
      recapCursor++;
      renderWitnessBlock(liveSpeechHistory[recapCursor]);
    } else {
      recapCursor = null; // back at the live edge -- nothing further forward to show
    }
  }

  // Discards `turn`'s own queue entry and, if it had reached the front and
  // rendered a scene-mode typing entry, that too -- shared by liveAbortTurn
  // (a whole-round rejection) and liveTypingStart's #521 stale-turn check
  // below (a mid-stream failure the server papers over with a retry, so the
  // round never rejects at all). Room mode's own typing entry for `turn` was
  // never settled or reused (liveClearTyping() is deliberately a no-op
  // there, since it assumes this same turn's liveSpeech() will reuse the
  // entry -- an assumption that doesn't hold for a turn being evicted
  // instead). Left alone, it would sit orphaned in the card, and
  // openTypingEntry's querySelector would hand a later turn's settled text
  // to this stale entry instead of the fresh one that turn actually opens.
  // A no-op if `turn` isn't queued at all (already spliced out, or never
  // pushed).
  function evictUnsettledTurn(turn) {
    const idx = liveTurnQueue.indexOf(turn);
    if (idx === -1) return;
    liveTurnQueue.splice(idx, 1);
    if (sceneAvailable && turn.memberId) {
      const card = roomCards.get(turn.memberId);
      const typing = card && openTypingEntry(card);
      if (typing) {
        typing.remove();
        if (!cardEntries(card).children.length) {
          card.remove();
          roomCards.delete(turn.memberId);
        }
      }
    }
    if (!liveTurnQueue.length) {
      if (sceneAvailable) window.LodgeScene?.setSpeaking(null);
      resolveDrainWaiters();
    }
  }

  // #423: a thrown mid-stream error (streamPost failing before onSpeakerDone
  // fires) means the turn app.js opened via liveTypingStart never reaches
  // liveSpeech -- its `block` stays null forever. advanceLiveTurnQueue's
  // guard (`if (!turn.block) return`) means nothing after it in the queue,
  // not even a successful retry, would ever get its moment again -- the
  // stage/camera would stay frozen on that turn until a full
  // resetLiveTurnQueue() (fresh convene or collapseStage). Called from
  // app.js's abort() on the error path: if the turn at the front of the
  // queue is still unsettled, evict it and let the next one (typically the
  // retry) advance. A no-op if the front turn already settled (or there is
  // no front turn) -- advanceLiveTurnQueue already owns that case.
  function liveAbortTurn() {
    const turn = liveTurnQueue[0];
    if (!turn || turn.block) return;
    evictUnsettledTurn(turn);
    advanceLiveTurnQueue();
  }

  // The shared panel's Exit button serves both live and replay -- dispatch to
  // whichever is actually active. Live: collapse only, the convene (and the
  // record) keep going underneath. Replay: stop the paced playback, then
  // collapse -- #184's "exit the stage" is how the record gets full height
  // back for a real reading/annotation pass, reusing this one control rather
  // than adding a new one.
  function exitClicked() {
    if (witnessActive) exit();
    else collapseStage();
  }

  // ── Replay mode ────────────────────────────────────────────────────────────
  let witnessBlocks = []; // parsed sequence of blocks to play
  let witnessIndex = 0; // current block position (next block to render)
  let witnessTimer = null; // auto-advance timer
  let witnessActive = false;
  let witnessSourceSessionId = null; // session being witnessed (for restore on exit)
  let onExitRestore = null; // app.js's restoreSession, captured from deps at start()

  // Go-back support (#90): parallel arrays over witnessIndex so we can
  // undo any rendered block without a full re-render.
  //   witnessUndos[i]           — the undo callback renderWitnessBlock returned
  //                               for block i (#257: a room card mutated in
  //                               place needs a content-restoring undo, not a
  //                               node-removal one, so this stores whatever
  //                               callback the render actually produced rather
  //                               than assuming appended nodes).
  //   witnessSideSnapshots[i]   — { lastSpeakerId, currentSpeakerSide } captured
  //                               *before* block i was rendered, so restoring it
  //                               makes getSpeakerSide() behave identically on a
  //                               re-render of the same block.
  // Both are reset in start() and maintained in advance() / goBack().
  let witnessUndos = [];
  let witnessSideSnapshots = [];
  // #336: bumped on every advance()/goBack() call. renderWitnessBlock's
  // speech branch can return a promise (real speech duration) instead of a
  // plain ms number, and that promise may resolve late or never (a
  // superseded utterance's 'end' event isn't guaranteed to fire -- see
  // voice.js). Capturing the generation at the top of advance() and
  // checking it again once the delay settles means a stale beat's pacing
  // signal can't schedule a phantom advance after the user has already gone
  // back or moved on.
  let witnessGeneration = 0;
  // End-of-session state: tracked separately so clicking/arrowing at the end
  // doesn't stack up multiple "The room falls silent." markers.
  let witnessEnded = false;
  let witnessEndEl = null;
  // Touch-swipe tracking (mobile go-back, #90).
  let _touchStartX = null;
  let _touchStartY = null;

  const WITNESS_WPM = 180; // reading speed for auto-advance pacing
  const WITNESS_PAUSE_AFTER_HEADER = 1800; // ms pause after round headers
  const WITNESS_MIN_PAUSE = 1200; // minimum ms between blocks
  const WITNESS_MAX_PAUSE = 12000; // cap on auto-advance delay

  /**
   * Parse a session's rounds + annotations into a flat sequence of playback blocks.
   * Block types: { type: 'header', label }
   *              { type: 'speech', speaker, text, memberId, annotation }
   *              { type: 'action', text }
   */
  // #457: formatSplinterBlock's exact bracket text (pipeline-splinter.js) --
  // neither a recognized action line nor a recognized speaker header, so
  // left unhandled the two delimiter lines leaked as literal text glued onto
  // whichever speaker's block happened to be open (traced, not shipped: no
  // replay of a real splinter exercised this path before now). Matched
  // structurally against the bracket text itself rather than correlated
  // against round.beats' own `thread` tag -- this parser's beats (further
  // split for UI pacing via splitIntoBeats) don't line up 1:1 with
  // pipeline.js's beats, but both sides agree on the bracket text.
  const ASIDE_START_RE = /^\[Aside — .+ and .+, apart from the room\]$/;
  const ASIDE_END = '[/Aside]';
  // #579: formatConfessionalBlock's bracket text (pipeline-confessional.js),
  // handled the same way — one participant, filled in as the speaker line
  // below it resolves.
  const CONFESSIONAL_START_RE = /^\[Confessional — .+, apart from the room\]$/;
  const CONFESSIONAL_END = '[/Confessional]';

  function isSpeakerHeader(line) {
    return (
      deps.isKnownSpeakerHeader(line, deps.members) || (!line.includes(' ') && line.endsWith(':') && line.length < 30)
    );
  }

  // #699: the notes for each round, as a Map from the line a noted block starts
  // on to its notes. Placed across the whole session at once, since a note's
  // entryId counts bubbles from the start of the sitting, not of the round.
  function notesByRoundLine(session) {
    const rounds = session.rounds || [];
    const blocks = rounds.flatMap((round, roundIdx) =>
      deps
        .parseBlocks((round.text || '').split('\n'), line =>
          isSpeakerHeader(line) ? { speaker: line.replace(/:$/, '') } : null
        )
        .map(block => ({ ...block, roundIdx }))
    );
    const byLine = rounds.map(() => new Map());
    deps.placeNotes(blocks, session.annotations).forEach((notes, i) => {
      if (notes.length) byLine[blocks[i].roundIdx].set(blocks[i].start, notes);
    });
    return byLine;
  }

  function parseWitnessBlocks(session) {
    const blocks = [];
    const notesByLine = notesByRoundLine(session);
    let threadSeq = 0;

    (session.rounds || []).forEach((round, roundIdx) => {
      // #245/#354: a segment's label either opens it (an old round header,
      // or an interjection announcing itself) or plays after the passage,
      // where the room actually drew breath (a lull note). Same shared rule
      // sessions.js's restore uses -- injected as deps.labelOpensSegment,
      // per this module's own "never reach into a sibling module" convention.
      if (deps.labelOpensSegment(round)) blocks.push({ type: 'header', label: round.label });

      const lines = (round.text || '').split('\n');
      let speaker = null,
        textLines = [],
        notes = [];
      // #457: set while the line cursor is between a [Aside...] and its
      // [/Aside] -- the replay-side equivalent of pipeline.js's `thread`,
      // reconstructed from the bracket text rather than carried forward from
      // round.beats. `participants` fills in as each side's speaker line
      // resolves to a roster id, below.
      let thread = null;

      const flush = (keepSpeaker = false) => {
        if (!speaker || !textLines.length) return;
        const m = deps.resolveMember(speaker, deps.members);
        if (thread && m?.id && !thread.participants.includes(m.id)) thread.participants.push(m.id);
        const annotation = notes.join(' · ') || null;
        // #219: one turn, several bubbles -- same split app.js's live
        // streaming uses, so a replayed turn paces the same way it did the
        // night it was generated. The annotation goes on the last beat, the
        // natural "end of turn" position, rather than repeating across every
        // fragment.
        const beats = deps.splitIntoBeats(textLines.join('\n').trim());
        beats.forEach((beatText, i) => {
          blocks.push({
            type: 'speech',
            speaker,
            text: beatText,
            memberId: m?.id || null,
            annotation: i === beats.length - 1 ? annotation : null,
            thread,
          });
        });
        // Keep speaker across blank lines so multi-paragraph speeches aren't dropped
        if (!keepSpeaker) speaker = null;
        textLines = [];
        notes = [];
      };

      lines.forEach((line, lineIdx) => {
        const t = line.trim();
        if (!t) {
          flush(true);
          return;
        } // keepSpeaker=true: blank line is paragraph break, not speaker change
        if (t === '---' || t === '—' || t === '--') return;
        if (ASIDE_START_RE.test(t)) {
          flush();
          thread = { id: `replay-aside-${threadSeq++}`, participants: [] };
          return;
        }
        if (CONFESSIONAL_START_RE.test(t)) {
          flush();
          thread = { id: `replay-confessional-${threadSeq++}`, kind: 'confessional', participants: [] };
          return;
        }
        if (t === ASIDE_END || t === CONFESSIONAL_END) {
          flush(); // settles the second participant's buffered text under the still-live thread
          thread = null;
          return;
        }
        const isActionLine = /^\*[^*\n]+\*$/.test(t);
        if (isActionLine && !speaker) {
          flush();
          blocks.push({ type: 'action', text: t.slice(1, -1) });
          return;
        }
        if (isSpeakerHeader(t)) {
          flush();
          speaker = t.replace(/:$/, '');
          textLines = [];
          notes = [];
        } else if (speaker) {
          textLines.push(t);
          notes.push(...(notesByLine[roundIdx].get(lineIdx) || []));
        }
      });
      flush();
      if (!deps.labelOpensSegment(round)) blocks.push({ type: 'lull', label: round.label });
    });

    return blocks;
  }

  // ── Playback speed (#288) ─────────────────────────────────────────────────
  // #279 (PR #283) introduced a fixed per-member reading hold with no
  // user-facing control; the decision on #288 was to make one speed control
  // cover it plus replay and the old stage's pacing, rather than three
  // separate knobs. Since all three already funnel through
  // witnessReadingTime() (room-mode's setRoomHold above calls it directly;
  // replay's renderWitnessBlock below calls it for both the room's cards and
  // the old #witness-stage bubbles, which share that one function), a single
  // multiplier applied at the end of witnessReadingTime -- plus the same
  // divisor on the fixed header/lull pause below -- reaches every surface
  // from one place.
  //
  // A cycling button, not a slider: #257's and #279's own notes already flag
  // the room's chrome as tight on space, and a handful of preset speeds is
  // both simpler to hit precisely and cheaper to fit than a drag control.
  const WITNESS_SPEED_KEY = 'sc-witness-speed';
  const WITNESS_SPEEDS = [0.75, 1, 1.5, 2];

  function loadSpeed() {
    const v = parseFloat(localStorage.getItem(WITNESS_SPEED_KEY));
    return WITNESS_SPEEDS.includes(v) ? v : 1;
  }

  let witnessSpeed = loadSpeed();

  function updateSpeedButton() {
    const btn = document.getElementById('witness-speed-btn');
    if (btn) btn.textContent = `${witnessSpeed}×`;
  }
  updateSpeedButton();

  function setSpeed(v) {
    if (!WITNESS_SPEEDS.includes(v)) return;
    witnessSpeed = v;
    try {
      localStorage.setItem(WITNESS_SPEED_KEY, String(v));
    } catch (_) {} // a blocked/full localStorage should cost persistence, not the setting itself
    updateSpeedButton();
    // #477: re-pace whatever ElevenLabs clip is already playing, not just the
    // next beat -- see voice.js's updateSpeed() for why this can't reach an
    // in-flight Web Speech utterance the same way.
    window.Voice?.updateSpeed(v);
  }

  function cycleSpeed() {
    const i = WITNESS_SPEEDS.indexOf(witnessSpeed);
    setSpeed(WITNESS_SPEEDS[(i + 1) % WITNESS_SPEEDS.length]);
  }

  function witnessReadingTime(text) {
    const words = text.trim().split(/\s+/).length;
    const ms = (words / WITNESS_WPM) * 60 * 1000;
    return Math.min(Math.max(ms, WITNESS_MIN_PAUSE), WITNESS_MAX_PAUSE) / witnessSpeed;
  }

  // Shared by liveRoundHeader/liveLull above and renderWitnessBlock's replay
  // branches below, so both surfaces (room event strip or #witness-stage
  // fallback) render headers/lulls identically whichever one is live.
  function createHeaderEl(label) {
    const el = document.createElement('div');
    el.className = 'witness-round-header';
    el.innerHTML = `<div class="witness-rule"></div><span class="witness-round-label">${deps.escapeHTML(label)}</span><div class="witness-rule"></div>`;
    const c = eventContainer();
    c?.appendChild(el);
    if (!sceneAvailable && c) c.scrollTop = c.scrollHeight;
    return el;
  }

  function createLullEl(note) {
    const el = document.createElement('div');
    el.className = 'transcript-lull';
    el.innerHTML = `<div class="lull-rule"></div><span class="lull-note">${deps.escapeHTML(note)}</span><div class="lull-rule"></div>`;
    const c = eventContainer();
    c?.appendChild(el);
    if (!sceneAvailable && c) c.scrollTop = c.scrollHeight;
    return el;
  }

  // `lines` are already-stripped action text (asterisks removed). Returns
  // every element created, since an all-action speech turn can produce more
  // than one.
  function createActionLines(lines) {
    const c = eventContainer();
    const els = lines.map(text => {
      const el = document.createElement('div');
      el.className = 'action-line';
      el.textContent = text;
      c?.appendChild(el);
      return el;
    });
    if (!sceneAvailable && c) c.scrollTop = c.scrollHeight;
    return els;
  }

  // Renders one settled speech beat wherever the active surface is: the
  // room's per-member card (renderRoomCard) when the scene is available, or
  // a #witness-stage bubble otherwise -- the pre-#257 rendering, unchanged.
  function renderSpeechBeat(block) {
    if (sceneAvailable) return renderRoomCard(block);
    const side = getSpeakerSide(block.memberId || block.speaker);
    const e = document.createElement('div');
    // #457: the #witness-stage fallback has no seat geometry to connect, so
    // it gets only the distinct bubble styling (dashed border, muted/italic
    // text, the "aside" tag from speechBodyHtml) — no connector line.
    e.className = `transcript-entry bubble-${side}${block.thread ? ` bubble-${threadClass(block.thread)}` : ''}`;
    e.innerHTML = speechHtml(block);
    const stage = document.getElementById('witness-stage');
    stage.appendChild(e);
    stage.scrollTop = stage.scrollHeight;
    return { undo: () => e.remove() };
  }

  // Renders one block onto the active surface. Used by both replay's
  // advance() (which uses the returned pacing delay) and live mirroring
  // above (which ignores it). Returns { delay, undo } -- undo reverses
  // exactly this call's effect, which goBack() uses to step replay backward
  // without assuming every render appended a fresh, independently-removable
  // node (a room card is mutated in place across renders, not recreated).
  function renderWitnessBlock(block) {
    if (block.type === 'header') {
      const el = createHeaderEl(block.label);
      return { delay: WITNESS_PAUSE_AFTER_HEADER / witnessSpeed, undo: () => el.remove() };
    }

    if (block.type === 'lull') {
      const el = createLullEl(block.label);
      return { delay: WITNESS_PAUSE_AFTER_HEADER / witnessSpeed, undo: () => el.remove() };
    }

    if (block.type === 'action') {
      const els = createActionLines([block.text]);
      return { delay: witnessReadingTime(block.text), undo: () => els.forEach(el => el.remove()) };
    }

    if (block.type === 'speech') {
      if (isAllActionText(block.text)) {
        const nonEmptyLines = block.text
          .trim()
          .split('\n')
          .map(l => l.trim())
          .filter(Boolean);
        const els = createActionLines(nonEmptyLines.map(l => l.slice(1, -1)));
        return { delay: witnessReadingTime(block.text), undo: () => els.forEach(el => el.remove()) };
      }
      const { undo } = renderSpeechBeat(block);
      // #29: speak what's now on screen. This is the one seam every
      // rendering path (stage/room, live/replay) already funnels through --
      // see voice.js's own comment for why it's a no-op unless the user has
      // opted in. Live mode reaches this via advanceLiveTurnQueue above,
      // which only calls in once it's this turn's moment at the front of
      // the queue -- so the immediate call here is already correctly
      // serialized, same as replay's advance() always was.
      //
      // #336: when something was actually spoken, Voice.speak() hands back
      // a promise that resolves once that audio/utterance really finishes --
      // pace on that instead of the WPM guess, so a line that runs long
      // relative to WITNESS_WPM's estimate is never cut off mid-sentence.
      // Voice.speak() returns undefined for every case where nothing was
      // spoken (voice off, unsupported, or nothing left after stripping
      // asides), and the WPM estimate is exactly what should drive pacing
      // there -- it's the only signal there is. advance() (the only place
      // that reads a speech block's `delay`) already treats a plain number
      // and a promise uniformly via Promise.resolve(delay).then(...).
      const spoken = window.Voice?.speak(
        block.text,
        block.memberId,
        witnessSpeed,
        memberVoiceGender(block.memberId),
        memberVoiceDemeanor(block.memberId)
      );
      // #529: reschedule the room card's own fade now that `spoken` is
      // known, so it waits on the same real-audio signal `delay` below
      // paces advancing on, not just the WPM estimate renderRoomCard had to
      // guess with before this was available. Only the room surface has a
      // card to fade -- the #witness-stage bubble fallback has no
      // auto-dismiss at all.
      if (sceneAvailable && block.memberId) {
        scheduleCardFade(block.memberId, block.text, spoken);
      }
      const delay =
        spoken && typeof spoken.then === 'function'
          ? spoken.then(() => WITNESS_MIN_PAUSE / witnessSpeed) // a short beat-to-beat breath, same floor pacing uses elsewhere
          : witnessReadingTime(block.text);
      return { delay, undo };
    }

    return { delay: WITNESS_MIN_PAUSE, undo: () => {} };
  }

  // Shared helper: update hint and progress bar to reflect the current state.
  function _updateControls() {
    const hint = document.getElementById('witness-hint');
    const prog = document.getElementById('witness-progress');
    if (witnessEnded) {
      if (hint) hint.textContent = '← back · Exit to leave';
      if (prog) prog.style.width = '100%';
    } else if (witnessIndex === 0) {
      if (hint) hint.textContent = 'Space or click to advance';
      if (prog) prog.style.width = '0%';
    } else {
      const pct = (witnessIndex / witnessBlocks.length) * 100;
      if (hint) hint.textContent = `${witnessIndex} / ${witnessBlocks.length} — ← back · space or click`;
      if (prog) prog.style.width = `${pct}%`;
    }
  }

  function advance() {
    if (!witnessActive) return;
    clearTimeout(witnessTimer);
    const myGeneration = ++witnessGeneration;

    // At the end: add the closing marker exactly once, then stop.
    if (witnessIndex >= witnessBlocks.length) {
      if (!witnessEnded) {
        const el = document.createElement('div');
        el.className = 'witness-end';
        el.textContent = 'The room falls silent.';
        const c = eventContainer();
        c?.appendChild(el);
        if (!sceneAvailable && c) c.scrollTop = c.scrollHeight;
        witnessEndEl = el;
        witnessEnded = true;
      }
      _updateControls();
      return;
    }

    // Snapshot speaker-side state so goBack() can restore it for this block.
    witnessSideSnapshots[witnessIndex] = { lastSpeakerId, currentSpeakerSide };

    const { delay, undo } = renderWitnessBlock(witnessBlocks[witnessIndex]);
    witnessUndos[witnessIndex] = undo;

    witnessIndex++;
    _updateControls();

    // #527: replay already knows every block ahead of time, so kick off the
    // *next* speech beat's ElevenLabs fetch now, while this beat's audio/
    // pacing delay is still running, instead of only starting that fetch
    // once the next beat is already on screen. Voice.prefetch() applies the
    // same stripForSpeech()+empty-text no-op speak() does, so passing a
    // non-speech or all-action block's text through unfiltered is harmless.
    const upcoming = witnessBlocks[witnessIndex];
    if (upcoming?.type === 'speech') window.Voice?.prefetch?.(upcoming.text, upcoming.memberId);

    // Schedule auto-advance. `delay` is a plain ms number for every block
    // except a spoken speech beat with voice actually on, where it's a
    // promise instead (#336) -- Promise.resolve(delay) is already-resolved
    // for the plain-number case, so this one path covers both without a
    // branch here. The generation check discards a late-arriving speech
    // promise if the user has since gone back or exited.
    Promise.resolve(delay).then(resolvedDelay => {
      if (!witnessActive || myGeneration !== witnessGeneration) return;
      witnessTimer = setTimeout(advance, resolvedDelay);
    });
  }

  // Step back one block (#90). Reverses the last rendered block's effect via
  // the undo it returned (a fresh node removal in stage mode; a room card's
  // content reverting to its pre-block snapshot, or being removed outright if
  // the block created it -- see renderRoomCard) and restores the speaker-side
  // state that was in effect before it rendered, so re-advancing reproduces
  // the exact same output.
  function goBack() {
    if (!witnessActive) return;
    clearTimeout(witnessTimer);
    // #336: the block being undone may have a pacing promise still in
    // flight (see advance()) -- bump the generation so it can't schedule an
    // advance once we've already stepped back past it.
    witnessGeneration++;
    // #29: the block being undone may still be mid-utterance -- don't leave
    // it talking about a beat that's no longer on screen.
    window.Voice?.stop();

    // Remove the end-of-session marker and its flag first, so the state
    // machine is in sync with the DOM regardless of whether we go further back.
    if (witnessEnded) {
      if (witnessEndEl) {
        witnessEndEl.remove();
        witnessEndEl = null;
      }
      witnessEnded = false;
    }

    // Nothing left to undo.
    if (witnessIndex <= 0) {
      _updateControls();
      return;
    }

    witnessIndex--;

    witnessUndos[witnessIndex]?.();
    witnessUndos[witnessIndex] = null;

    // Restore speaker-side state to what it was before the block rendered.
    const snap = witnessSideSnapshots[witnessIndex];
    if (snap) {
      lastSpeakerId = snap.lastSpeakerId;
      currentSpeakerSide = snap.currentSpeakerSide;
    }

    if (!sceneAvailable) {
      const stage = document.getElementById('witness-stage');
      stage.scrollTop = stage.scrollHeight;
    }
    _updateControls();

    // Resume auto-advance from the stepped-back position after a short pause
    // so the user has time to read what they returned to.
    witnessTimer = setTimeout(advance, (WITNESS_MIN_PAUSE * 2) / witnessSpeed);
  }

  // ── Touch / swipe support (#90) ────────────────────────────────────────────
  // Swipe left = advance (next), swipe right = go back. Registered on the
  // stage element only (start() / exit()) -- scoped so a swipe inside the
  // record (#184) scrolls the record instead of driving the stage.
  function _onTouchStart(e) {
    _touchStartX = e.touches[0].clientX;
    _touchStartY = e.touches[0].clientY;
  }

  function _onTouchEnd(e) {
    if (_touchStartX === null) return;
    const dx = e.changedTouches[0].clientX - _touchStartX;
    const dy = e.changedTouches[0].clientY - _touchStartY;
    _touchStartX = null;
    _touchStartY = null;
    // Require a clear horizontal intent: |dx| > 40px and horizontal dominates.
    if (Math.abs(dx) < 40 || Math.abs(dx) <= Math.abs(dy) * 1.5) return;
    // Suppress the synthetic click that would otherwise fire advance() via onclick.
    e.preventDefault();
    if (dx < 0) advance();
    else goBack();
  }

  // Begins replay of a fully-resolved session. `session` is { rounds,
  // annotations, id } -- app.js is responsible for fetching/assembling it
  // (including merging in any live, not-yet-saved annotations) before
  // calling in, same as scene.js's updateSeats([...activeMembers]) receives
  // a ready-made snapshot rather than reaching for activeMembers itself.
  //
  // `injectedDeps` is { members, resolveMember, isKnownSpeakerHeader,
  // escapeHTML, renderActions, restoreSession } -- the handful of core
  // app.js helpers playback needs. Before rendering, this awaits
  // deps.restoreSession(session.id) so the record shows the same session the
  // stage is about to play (a no-op if it already does) -- #184: both panes
  // are the same conversation, not stage-then-record-on-exit like before.
  async function start(session, injectedDeps) {
    if (!session || !session.rounds) return;
    if (injectedDeps) deps = injectedDeps;
    onExitRestore = deps?.restoreSession || null;
    witnessSourceSessionId = session.id || null;

    // Sync the record BEFORE touching the stage -- restoreSession() (via
    // resetLiveStage()) also clears the stage, so awaiting first avoids a
    // race where that clear would wipe out this replay's own render. Only
    // when the session has an id: an ephemeral/unsaved session (no id) has
    // nothing in the record to sync to.
    if (onExitRestore && witnessSourceSessionId) await onExitRestore(witnessSourceSessionId);

    witnessBlocks = parseWitnessBlocks(session);
    witnessIndex = 0;
    witnessActive = true;

    // Reset side map and go-back state for a clean Witness run.
    lastSpeakerId = null;
    currentSpeakerSide = 'right';
    witnessUndos = [];
    witnessSideSnapshots = [];
    witnessEnded = false;
    witnessEndEl = null;
    witnessGeneration++; // #336: a stale pacing promise from a prior replay must not reach into this one

    window.Voice?.stop(); // #29: a fresh replay shouldn't inherit a leftover utterance
    const stage = document.getElementById('witness-stage');
    stage.innerHTML = '';
    clearRoom();
    hasStageContent = true;
    document.getElementById('witness-progress').style.display = '';
    document.getElementById('witness-exit-btn').style.display = '';

    reopenStage();
    scrollToStage();
    document.getElementById('witness-progress').style.width = '0%';
    document.getElementById('witness-hint').textContent = 'Space or click to advance';

    // Keyboard handler (arrow keys + space for go-back / advance, Esc to exit)
    document.addEventListener('keydown', witnessKeyHandler);

    // Touch-swipe handler for mobile go-back (#90), bound to both surfaces --
    // whichever one is actually visible, only one ever is (see #257's
    // room-active note atop this file). passive:false on touchend so
    // e.preventDefault() can suppress the synthetic click.
    const room = document.getElementById('witness-room');
    [stage, room].forEach(el => {
      el?.addEventListener('touchstart', _onTouchStart, { passive: true });
      el?.addEventListener('touchend', _onTouchEnd, { passive: false });
    });

    advance();
  }

  function witnessKeyHandler(e) {
    if (!witnessActive) return;
    if (e.code === 'Space' || e.code === 'ArrowRight' || e.code === 'ArrowDown') {
      e.preventDefault();
      advance();
    } else if (e.code === 'ArrowLeft' || e.code === 'ArrowUp') {
      e.preventDefault();
      goBack();
    } else if (e.code === 'Escape') {
      exit();
    }
  }

  // Stops replay entirely (no "resume where you left off" -- a fresh ◎ Watch
  // click always restarts from block 0, unchanged from before #184). Unlike
  // the pre-#184 version, this no longer needs to restore the record: start()
  // already synced it, and it was never replaced during playback.
  function exit() {
    witnessActive = false;
    witnessSourceSessionId = null;
    witnessEnded = false;
    witnessEndEl = null;
    clearTimeout(witnessTimer);
    window.Voice?.stop(); // #29: leaving the stage shouldn't leave a voice still talking
    document.removeEventListener('keydown', witnessKeyHandler);
    const stage = document.getElementById('witness-stage');
    const room = document.getElementById('witness-room');
    [stage, room].forEach(el => {
      el?.removeEventListener('touchstart', _onTouchStart);
      el?.removeEventListener('touchend', _onTouchEnd);
    });
    stage.innerHTML = '';
    clearRoom();
    document.getElementById('witness-progress').style.display = 'none';
    document.getElementById('witness-exit-btn').style.display = 'none';
    hasStageContent = false;
    collapseStage();
  }

  return {
    configure,
    enableRoom,
    liveReset,
    resetLiveStage,
    liveRoundHeader,
    liveLull,
    liveSpeech,
    liveTypingStart,
    liveTypingSet,
    liveClearTyping,
    liveAbortTurn,
    recapBack,
    recapForward,
    waitForLiveQueueDrain,
    collapseStage,
    reopenStage,
    exitClicked,
    advance,
    start,
    cycleSpeed,
  };
})();
