import type { Coverage, Telemetry, Mutation } from "../../../shared/types.js";
export type Evidence = {
  type: "midi" | "mp3";
  comparability: string;
  coverage: Coverage;
  current: Telemetry;
  baseline: Telemetry | null;
  streak: Telemetry[];
};
const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);
export function eligibleMutation(m: Mutation, e: Evidence) {
  if (e.comparability !== "full") return false;
  const t = e.current,
    b = e.baseline;
  const percent = (key: "ioiCv" | "velocityRange", improvement = false) => {
    const bv = b?.[key],
      tv = t[key];
    return finite(bv) && bv > 0 && finite(tv)
      ? (improvement ? bv - tv : tv - bv) / bv
      : null;
  };
  const difference = (
    key: "rmsDynamicRangeDb" | "splitRegisterMeanDiff" | "pitchMatchRate",
  ) => {
    const bv = b?.[key],
      tv = t[key];
    return finite(bv) && finite(tv) ? tv - bv : null;
  };
  if (
    m.category === "Timing & Rhythm" &&
    m.facet === "timing" &&
    t.beatCount >= 8 &&
    finite(t.ioiCv) &&
    finite(t.hesitationPauseCount)
  ) {
    const p = percent("ioiCv", true);
    return m.action === "add"
      ? t.ioiCv > 0.14 || t.hesitationPauseCount >= 2
      : m.action === "update"
        ? p !== null && p >= 0.1
        : p !== null &&
          p >= 0.15 &&
          t.ioiCv <= 0.1 &&
          t.hesitationPauseCount === 0;
  }
  if (m.category === "Dynamics & Balance") {
    if (
      m.facet === "dynamics" &&
      e.type === "mp3" &&
      t.duration >= 5 &&
      finite(t.rmsDynamicRangeDb)
    ) {
      const d = difference("rmsDynamicRangeDb");
      return m.action === "add"
        ? t.rmsDynamicRangeDb < 6
        : m.action === "update"
          ? d !== null && d >= 1.5
          : e.streak.length >= 2 &&
            e.streak
              .slice(0, 2)
              .every(
                (x) =>
                  x.duration >= 5 &&
                  finite(x.rmsDynamicRangeDb) &&
                  x.rmsDynamicRangeDb >= 9,
              );
    }
    if (
      m.facet === "dynamics" &&
      e.type === "midi" &&
      t.noteCount >= 20 &&
      finite(t.velocityRange)
    ) {
      const p = percent("velocityRange");
      return m.action === "add"
        ? t.velocityRange < 20
        : m.action === "update"
          ? p !== null && p >= 0.15
          : t.velocityRange >= 32;
    }
    if (
      m.facet === "hand_balance" &&
      e.type === "midi" &&
      t.noteCount >= 20 &&
      finite(t.velocityRange) &&
      e.coverage === "full_musicxml" &&
      t.lowRegisterCount >= 8 &&
      t.highRegisterCount >= 8 &&
      finite(t.splitRegisterMeanDiff)
    ) {
      const d = difference("splitRegisterMeanDiff");
      return m.action === "add"
        ? t.splitRegisterMeanDiff < -12
        : m.action === "update"
          ? d !== null && d >= 4
          : t.splitRegisterMeanDiff >= 0;
    }
  }
  if (
    m.category === "Pitch & Accuracy" &&
    m.facet === "pitch" &&
    e.type === "midi" &&
    e.coverage === "full_musicxml" &&
    t.noteCount >= 10 &&
    finite(t.pitchMatchRate)
  ) {
    const d = difference("pitchMatchRate");
    return m.action === "add"
      ? t.pitchMatchRate < 0.9
      : m.action === "update"
        ? d !== null && d >= 0.04 && t.pitchMatchRate < 0.97
        : t.pitchMatchRate >= 0.97;
  }
  // Articulation, technique, fingering, pedal and phrasing remain observations only.
  return false;
}
