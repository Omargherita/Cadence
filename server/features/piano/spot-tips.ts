import { createHash } from "node:crypto";
import type { Coverage, PieceProgressInput } from "../../../shared/types.js";
import type { ScoreContext } from "./coverage.js";
import type { ScoreNote } from "./musicxml.js";
import type { Piece } from "./previews.js";

export function buildTipsCacheKey(
  piece: Piece,
  spot: PieceProgressInput,
  coverage: Coverage,
  providers: readonly string[],
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        piece.id,
        piece.sheet_asset_id,
        piece.file_type,
        piece.total_measures,
        piece.page_count,
        spot.currentSection,
        spot.currentMeasureStart,
        spot.currentMeasureEnd,
        spot.currentPage,
        spot.statusNote,
        coverage,
        providers,
      ]),
    )
    .digest("hex");
}

type Note = ScoreNote & { midi: number; pitch: string };
function group<K>(notes: Note[], key: (note: Note) => K) {
  const groups = new Map<K, Note[]>();
  for (const note of notes) {
    const k = key(note);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(note);
  }
  return [...groups.values()];
}
const beat = (note: ScoreNote) => Number((note.onsetBeat + 1).toFixed(3));

export function extractMusicXmlSpotTips(
  measures: ScoreContext["measures"],
  sectionLabel: string,
) {
  // Keep one example per technique, even for long sections.
  const fingering = new Map<string, string>(),
    timing = new Map<string, string>(),
    pedal = new Map<string, string>(),
    hands = new Map<string, string>();
  let bass: Note | undefined,
    shortest = Infinity,
    previousCount = 0;
  const lastByVoice = new Map<string, Note>();
  for (const { measureNumber, parts } of measures) {
    const m = `m. ${measureNumber}`;
    const add = (tips: Map<string, string>, key: string, text: string) => {
      if (!tips.has(key)) tips.set(key, `${m} — ${text}`);
    };
    const lines: Note[][] = [];
    for (const part of parts) {
      const notes = part.notes
        .filter(
          (n): n is Note => !n.isRest && n.midi !== null && n.pitch !== null,
        )
        .sort((a, b) => a.onsetBeat - b.onsetBeat || a.midi - b.midi);
      for (const line of group(notes, (n) => n.voice)) {
        lines.push(line);
        const key = JSON.stringify([part.partId, line[0]!.voice]);
        for (const chord of group(line, (n) => n.onsetBeat)) {
          const low = chord[0]!,
            high = chord.at(-1)!,
            prev = lastByVoice.get(key);
          if (high.midi - low.midi >= 9)
            add(
              fingering,
              "span",
              `Prepare the wide chord ${low.pitch}–${high.pitch} silently before beat ${beat(low)}.`,
            );
          if (prev && Math.abs(high.midi - prev.midi) >= 7)
            add(
              fingering,
              "leap",
              `Look ahead and land the ${prev.pitch} to ${high.pitch} leap silently before sounding it.`,
            );
          if (prev?.midi === high.midi)
            add(
              fingering,
              "repeat",
              `Test alternating fingers for repeated ${high.pitch} without lifting far.`,
            );
          lastByVoice.set(key, high);
        }
      }
      const rest = part.notes.find((n) => n.isRest);
      if (rest) {
        const entry = notes.find(
          (n) =>
            n.voice === rest.voice &&
            n.onsetBeat >= rest.onsetBeat + rest.durationBeats,
        );
        add(
          timing,
          "rest",
          `Count the rest at beat ${beat(rest)}${entry ? " into " + entry.pitch + " on beat " + beat(entry) : " through its release"}.`,
        );
      }
      const marks = JSON.stringify(part.markings);
      if (/"(?:pedal|@_damper-pedal)":/i.test(marks))
        add(
          pedal,
          "explicit",
          "Rehearse the marked pedal changes separately before adding both hands.",
        );
      if (/"(?:slur|tied?)":/i.test(marks))
        add(
          pedal,
          "legato",
          "Keep slurred or tied notes connected with the fingers through pedal changes.",
        );
      if (/"(?:@_tempo|tempo|metronome)":/i.test(marks))
        add(timing, "tempo", "Count in at the indicated tempo before playing.");
      if (/"fermata":/i.test(marks))
        add(
          timing,
          "fermata",
          "Plan the fermata release and count the next entrance aloud.",
        );
    }
    const notes = lines
      .flat()
      .sort((a, b) => a.onsetBeat - b.onsetBeat || a.midi - b.midi);
    for (const n of notes) {
      if (n.durationBeats > 0 && n.durationBeats < shortest) {
        shortest = n.durationBeats;
        timing.set(
          "unit",
          `${m} — Count in units of ${Number(shortest.toPrecision(4))} beat at ${n.pitch}.`,
        );
        if (shortest <= 0.25)
          fingering.set(
            "fast",
            `${m} — Group the fast subdivisions around ${n.pitch} and keep fingertips near the keys.`,
          );
      }
      if (!Number.isInteger(n.onsetBeat))
        add(
          timing,
          "off",
          `Clap the off-beat ${n.pitch} at beat ${beat(n)} against a steady pulse.`,
        );
    }
    const altered = notes.filter((n) => /[#b]/.test(n.pitch));
    if (altered.length >= 3)
      add(
        fingering,
        "alter",
        `Map the altered notes ${altered
          .slice(0, 3)
          .map((n) => n.pitch)
          .join(", ")} slowly before choosing finger positions.`,
      );
    if (previousCount && notes.length >= previousCount * 2)
      add(
        timing,
        "density",
        `Keep the same pulse as the note count rises from ${previousCount} in m. ${measureNumber - 1} to ${notes.length}.`,
      );
    previousCount = notes.length;
    for (const chord of group(notes, (n) => n.onsetBeat)) {
      const low = chord[0]!;
      if (low.midi >= 60) continue;
      if (bass && bass.midi !== low.midi)
        add(
          pedal,
          "change",
          `Clear ${bass.pitch} and catch ${low.pitch} just after beat ${beat(low)} to avoid mixing bass notes.`,
        );
      bass = low;
    }
    if (notes.filter((n) => n.midi < 48).length >= 3)
      add(
        pedal,
        "low",
        "Try shallow pedal through the dense bass below C3 and listen for blur.",
      );
    const textures =
      lines.length > 1 ? lines : group(notes, (n) => n.midi < 60);
    if (textures.length > 1) {
      const first = textures[0]![0]!;
      for (const line of textures.slice(1)) {
        const other = line[0]!;
        if (first.onsetBeat !== other.onsetBeat)
          add(
            hands,
            "entry",
            `Tap the staggered entries of ${first.pitch} on beat ${beat(first)} and ${other.pitch} on beat ${beat(other)}.`,
          );
        if (
          first.durationBeats !== other.durationBeats ||
          line.length !== textures[0]!.length
        )
          add(
            hands,
            "split",
            `Tap the rhythms starting on ${first.pitch} and ${other.pitch} separately, then align their subdivisions.`,
          );
      }
      const chords = textures.map((line) =>
        group(line, (n) => n.onsetBeat).some((c) => c.length > 1),
      );
      if (chords.includes(true) && chords.includes(false))
        add(
          hands,
          "chord",
          "Block the chords quietly while singing the separate line, then combine hands.",
        );
      add(
        hands,
        "layers",
        "Play each layer alone, then match the attacks that share a beat.",
      );
    }
  }
  const start = `m. ${measures[0]?.measureNumber}`;
  const render = (tips: Map<string, string>, fallback: string) =>
    [...tips.values()].join(" ") || `${start} — ${fallback}`;
  return {
    spotSummary: sectionLabel,
    fingering: render(
      fingering,
      "Test a relaxed starting position before playing through.",
    ),
    timing: render(timing, "Count the written rests aloud."),
    pedal: render(
      pedal,
      "Play without pedal first and listen to the releases.",
    ),
    handCoordination: render(
      hands,
      "Tap the pulse with the free hand while rehearsing the line.",
    ),
  };
}
