'use strict';

// #699: which turn does a saved margin note belong to?
//
// The transcript route and the stage replay both have to answer that from
// stored data, with no rendered record to read it off, so the rule lives here
// once. Loadable from Node and the browser, same convention as beats.js and
// record.js.
//
// A note is stored as { entryId, speaker, note, quote }. `quote` is the opening
// of the annotated bubble and is what places it: `entryId` is only a bubble
// counter, and a live sitting counts one bubble per beat (#219) where a
// restored one counts one per paragraph, so the same turn can carry two
// different ids. Notes saved before `quote` existed fall back to that counter,
// checked against the speaker's name.
const Annotations = (function () {
  const QUOTE_LENGTH = 200;

  // Letters and digits only: beat-splitting and action rendering change
  // whitespace and asterisks, never the words.
  function normalizeText(text) {
    return String(text || '')
      .replace(/[^\p{L}\p{N}]+/gu, '')
      .toLowerCase();
  }

  function quoteOf(text) {
    return String(text || '')
      .trim()
      .slice(0, QUOTE_LENGTH);
  }

  // Splits transcript lines into the same blocks, in the same order, that
  // app.js's parseAndRenderTranscript turns into numbered bubbles; keep the two
  // in step. `classify(trimmedLine)` returns { speaker } for a speaker header,
  // { divider: true } for a segment marker, or null for anything else.
  // Returns [{ speaker, text, start, end }], start/end being line indices.
  function parseBlocks(lines, classify) {
    const blocks = [];
    let speaker = null;
    let open = null;

    const flush = () => {
      if (!open) return;
      const isAction = open.lines.every(l => /^\*[^*]+\*$/.test(l));
      blocks.push({ speaker, text: open.lines.join('\n'), start: open.start, end: open.end });
      if (!isAction) speaker = null;
      open = null;
    };

    lines.forEach((line, i) => {
      const t = line.trim();
      if (!t) return flush();
      if (t === '---' || t === '—' || t === '--') return;
      const kind = classify(t);
      if (kind) {
        flush();
        speaker = kind.divider ? null : kind.speaker;
        return;
      }
      if (!speaker && /^\*[^*\n]+\*$/.test(t)) return; // unattributed action line, not a bubble
      if (!speaker) speaker = '—';
      if (!open) open = { lines: [], start: i };
      open.lines.push(t);
      open.end = i;
    });
    flush();
    return blocks;
  }

  // Returns an array parallel to `blocks`, each item the notes for that block.
  // Every note is placed at most once. One whose speaker and words appear
  // nowhere in `blocks` is left out.
  function placeNotes(blocks, annotations) {
    const placed = blocks.map(() => []);
    const texts = blocks.map(b => normalizeText(b.text));
    const pending = [];

    // The free block comes first so a line repeated word for word gets one
    // note per occurrence; a turn holding two annotated beats keeps both.
    const pick = indices => indices.find(i => !placed[i].length) ?? indices[indices.length - 1];
    const indicesWhere = test => blocks.map((_, i) => i).filter(test);

    Object.values(annotations || {}).forEach(a => {
      if (!a?.note) return;
      const quote = normalizeText(a.quote);
      if (quote) {
        const quoted = indicesWhere(i => texts[i].includes(quote));
        const own = quoted.filter(i => blocks[i].speaker === a.speaker);
        const at = pick(own.length ? own : quoted);
        if (at !== undefined) return void placed[at].push(a.note);
      }
      const nth = Number(/^entry-(\d+)$/.exec(a.entryId || '')?.[1]) - 1;
      if (blocks[nth] && blocks[nth].speaker === a.speaker) return void placed[nth].push(a.note);
      pending.push(a);
    });

    // Last resort, after every certain placement has claimed its block.
    pending.forEach(a => {
      const at = pick(indicesWhere(i => a.speaker !== '—' && blocks[i].speaker === a.speaker));
      if (at !== undefined) placed[at].push(a.note);
    });
    return placed;
  }

  return { normalizeText, quoteOf, parseBlocks, placeNotes };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Annotations;
} else {
  window.Annotations = Annotations;
}
