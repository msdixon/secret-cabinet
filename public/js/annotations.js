'use strict';

// #699: which turn does a saved margin note belong to? One answer, shared by
// the transcript route (src/routes/session.js), the exports, the stage replay
// and the record restore, which each used to match on speaker name alone and
// disagreed about repeats.
//
// A note carries `text`, the words of the bubble it was written on. That is
// the only anchor that survives: entryId counts bubbles, and a live turn is
// split into several (#219) where a restored one isn't. `speaker` can also be
// '—', the record parser's fallback for a paragraph with no header.
//
// Loadable both ways, same dual export as beats.js and record.js.
const Annotations = (function () {
  // Rendering drops emphasis asterisks and line breaks, so ignore both.
  const norm = s => (s || '').replace(/[\s*]+/g, '');

  /**
   * turns: [{ speaker, parts: [text] }] in spoken order.
   * annotations: saved array, or an object keyed by entryId; in spoken order.
   * Returns [{ turn, part, annotation }]. `part` is null when only the speaker
   * matched. Notes that match nothing are left out.
   */
  function placeAnnotations(turns, annotations) {
    const full = turns.map(t => norm(t.parts.join('')));
    const used = new Set();
    const placed = [];
    let cursor = 0; // notes are in spoken order, so identical lines resolve forwards

    Object.values(annotations || {}).forEach(annotation => {
      if (!annotation?.note) return;
      const { speaker } = annotation;
      const text = norm(annotation.text);
      const find = test => {
        const hits = turns.map((_, i) => i).filter(test);
        return hits.find(i => i >= cursor) ?? hits[0] ?? -1;
      };

      let turn = -1;
      let part = null;
      if (text) {
        const mine = i => speaker === '—' || turns[i].speaker === '—' || turns[i].speaker === speaker;
        turn = find(i => mine(i) && turns[i].parts.some(p => norm(p) === text));
        if (turn < 0) turn = find(i => mine(i) && full[i].includes(text));
        if (turn >= 0) {
          const { parts } = turns[turn];
          part = parts.findIndex(p => norm(p) === text);
          // Otherwise, the part where the quoted words finish.
          if (part < 0) part = parts.findIndex((_, i) => norm(parts.slice(0, i + 1).join('')).includes(text));
        }
      }
      if (turn < 0) {
        // Saved before notes carried their text: each goes to the speaker's
        // next free turn, sharing the last one rather than being dropped.
        const own = turns.map((_, i) => i).filter(i => turns[i].speaker === speaker);
        turn = own.find(i => !used.has(i)) ?? own.at(-1) ?? -1;
      }
      if (turn < 0) return;
      used.add(turn);
      cursor = turn;
      placed.push({ turn, part, annotation });
    });
    return placed;
  }

  /** Insert each note as a "  ↳ note" line after the paragraph it annotates. */
  function weaveAnnotations(transcript, annotations) {
    const lines = transcript.split('\n');
    const turns = [];
    let open = false; // inside a paragraph
    lines.forEach((line, i) => {
      const header = line.match(/^(.+) —$/);
      if (header) {
        turns.push({ speaker: header[1], parts: [], ends: [], header: i });
        open = false;
      } else if (!line.trim()) {
        open = false;
      } else if (turns.length) {
        const turn = turns.at(-1);
        if (open) {
          turn.parts[turn.parts.length - 1] += `\n${line}`;
          turn.ends[turn.ends.length - 1] = i;
        } else {
          turn.parts.push(line);
          turn.ends.push(i);
          open = true;
        }
      }
    });

    const after = new Map();
    placeAnnotations(turns, annotations).forEach(({ turn, part, annotation }) => {
      const at = turns[turn].ends[part ?? 0] ?? turns[turn].header;
      after.set(at, [...(after.get(at) || []), `  ↳ ${annotation.note}`]);
    });
    return lines.flatMap((line, i) => [line, ...(after.get(i) || [])]).join('\n');
  }

  return { placeAnnotations, weaveAnnotations };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Annotations;
} else {
  window.Annotations = Annotations;
}
