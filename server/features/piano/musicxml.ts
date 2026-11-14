import JSZip from "jszip";
import { XMLParser, XMLValidator } from "fast-xml-parser";
export type ScoreNote = {
  voice: string;
  pitch: string | null;
  midi: number | null;
  onsetBeat: number;
  durationBeats: number;
  isRest: boolean;
};
export type ScoreMeasure = {
  parts: { partId: string; notes: ScoreNote[]; markings: unknown[] }[];
};
const list = (v: any): any[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => {
  if (v !== null && typeof v === "object" && "#text" in v)
    return text(v["#text"]);
  return typeof v === "string" || typeof v === "number"
    ? String(v).trim()
    : "";
};
const number = (v: unknown, fallback = 0): number => {
  const scalar = text(v);
  return scalar !== "" && Number.isFinite(Number(scalar))
    ? Number(scalar)
    : fallback;
};
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  processEntities: false,
});
function safeXml(text: string) {
  if (
    Buffer.byteLength(text) > 10_000_000 ||
    /<!DOCTYPE|<!ENTITY|<\s*(?:\w+:)?include\b/i.test(text)
  )
    throw new Error("Unsafe XML");
  const ok = XMLValidator.validate(text);
  if (ok !== true) throw new Error("Invalid XML");
  return parser.parse(text);
}
async function boundedZipText(
  file: JSZip.JSZipObject,
  limit = 10_000_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0,
      failed = false;
    const stream = file.nodeStream("nodebuffer");
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        failed = true;
        stream.pause();
        reject(new Error("Inflated score exceeds limit"));
      } else chunks.push(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    stream.resume();
  });
}
export async function parseScore(
  data: Buffer,
  zipped: boolean,
): Promise<ScoreMeasure[]> {
  let xmlText = data.toString("utf8");
  if (zipped) {
    const zip = await JSZip.loadAsync(data, {
      checkCRC32: false,
      createFolders: false,
    });
    let total = 0;
    for (const f of Object.values(zip.files)) {
      const raw =
        (f as unknown as { unsafeOriginalName?: string }).unsafeOriginalName ??
        f.name;
      if (
        raw.startsWith("/") ||
        raw.includes("\\") ||
        raw.split("/").includes("..") ||
        /^[a-z]:/i.test(raw)
      )
        throw new Error("Unsafe ZIP path");
      const size =
        (f as unknown as { _data?: { uncompressedSize?: number } })._data
          ?.uncompressedSize ?? 0;
      total += size;
      if (
        size > 10_000_000 ||
        total > 25_000_000 ||
        Object.keys(zip.files).length > 500
      )
        throw new Error("Score archive too large");
    }
    const container = zip.file("META-INF/container.xml");
    if (!container) throw new Error("MXL container missing");
    const manifest = safeXml(await boundedZipText(container));
    const root =
      list(manifest.container?.rootfiles?.rootfile).find(
        (f) => f["@_media-type"] === "application/vnd.recordare.musicxml+xml",
      ) ?? list(manifest.container?.rootfiles?.rootfile)[0];
    const path = root?.["@_full-path"];
    if (typeof path !== "string" || path.split("/").includes(".."))
      throw new Error("Invalid MXL root");
    const file = zip.file(path);
    if (!file) throw new Error("MXL score missing");
    xmlText = await boundedZipText(file);
  }
  const xml = safeXml(xmlText);
  const score = xml["score-partwise"];
  if (!score) throw new Error("Only partwise MusicXML is supported");
  // Preserve child ordering for note/chord/backup/forward cursor semantics.
  const ordered = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    parseTagValue: false,
    processEntities: false,
  }).parse(xmlText) as any[];
  const root =
    ordered.find((n) => n["score-partwise"])?.["score-partwise"] ?? [];
  const result: ScoreMeasure[] = [];
  const partIds = new Set<string>();
  for (const part of root.filter((n: any) => n.part)) {
    const partId = String(part[":@"]?.["@_id"] ?? "");
    if (!partId || partIds.has(partId)) throw new Error("Invalid score part");
    partIds.add(partId);
    let divisions = 1,
      measureIndex = 0;
    for (const measure of part.part.filter((n: any) => n.measure)) {
      const notes: ScoreNote[] = [],
        markings: unknown[] = [];
      let cursor = 0,
        lastOnset = 0;
      for (const entry of measure.measure) {
        const key = Object.keys(entry).find((k) => k !== ":@");
        if (!key) continue;
        // Convert this ordered fragment into an ordinary object using the original parser.
        const convert = (nodes: any[]): any => {
          const obj: any = {};
          for (const node of nodes ?? []) {
            for (const [k, v] of Object.entries(node)) {
              if (k === ":@") continue;
              if (k === "#text") {
                obj["#text"] = v;
                continue;
              }
              const children = v as any[];
              let value: any = convert(children);
              if (Object.keys(value).length === 1 && "#text" in value)
                value = value["#text"];
              else if (!Object.keys(value).length) value = "";
              if (node[":@"])
                value = {
                  ...(typeof value === "object" ? value : { "#text": value }),
                  ...node[":@"],
                };
              if (k in obj) obj[k] = [...list(obj[k]), value];
              else obj[k] = value;
            }
          }
          return obj;
        };
        const v = convert(entry[key]);
        if (key === "attributes" && "divisions" in v) {
          divisions = number(v.divisions, Number.NaN);
          if (!Number.isFinite(divisions) || divisions <= 0)
            throw new Error("Invalid score divisions");
        }
        if (key === "backup" || key === "forward") {
          const rawDuration = number(v.duration, Number.NaN);
          if (!Number.isFinite(rawDuration) || rawDuration < 0)
            throw new Error("Invalid score timing");
          const delta = (key === "backup" ? -1 : 1) * rawDuration / divisions;
          const nextCursor = cursor + delta;
          if (!Number.isFinite(delta) || !Number.isFinite(nextCursor))
            throw new Error("Invalid score timing");
          cursor = nextCursor;
        }
        if (key === "direction" || key === "barline")
          markings.push({ type: key, ...v });
        if (key === "note") {
          const unpitched = "unpitched" in v;
          const rest = "rest" in v,
            chord = "chord" in v,
            onset = chord ? lastOnset : cursor;
          if (Number(rest) + Number(unpitched) + Number("pitch" in v) > 1)
            throw new Error("Invalid score pitch");
          const rawDuration = "grace" in v && v.duration === undefined
            ? 0
            : number(v.duration, Number.NaN);
          if (!Number.isFinite(rawDuration) || rawDuration < 0)
            throw new Error("Invalid score timing");
          const duration = rawDuration / divisions;
          const step = text(v.pitch?.step),
            alter = v.pitch?.alter === undefined
              ? 0
              : number(v.pitch.alter, Number.NaN),
            octave = number(v.pitch?.octave, Number.NaN);
          const base: Record<string, number> = {
            C: 0,
            D: 2,
            E: 4,
            F: 5,
            G: 7,
            A: 9,
            B: 11,
          };
          if (!rest && !unpitched && (
            !Object.hasOwn(base, step) ||
            !Number.isInteger(octave) ||
            !Number.isFinite(alter)
          )) throw new Error("Invalid score pitch");
          const midi = rest || unpitched
            ? null
            : Object.hasOwn(base, step)
              ? (octave + 1) * 12 + base[step]! + alter
              : null;
          if (!rest && !unpitched && (midi === null || midi < 0 || midi > 127))
            throw new Error("Invalid score pitch");
          if (!Number.isFinite(onset) || !Number.isFinite(duration) || onset < 0 || duration < 0)
            throw new Error("Invalid score timing");
          notes.push({
            voice: text(v.voice) || "1",
            pitch: rest || unpitched
              ? null
              : `${step}${alter === 1 ? "#" : alter === -1 ? "b" : alter ? String(alter) : ""}${octave}`,
            midi,
            onsetBeat: onset,
            durationBeats: duration,
            isRest: rest,
          });
          if (v.notations)
            markings.push({
              type: "notations",
              voice: text(v.voice) || "1",
              onsetBeat: onset,
              value: v.notations,
            });
          if (!chord) {
            const nextCursor = cursor + duration;
            if (!Number.isFinite(nextCursor))
              throw new Error("Invalid score timing");
            lastOnset = cursor;
            cursor = nextCursor;
          }
        }
      }
      const target = result[measureIndex] ?? { parts: [] };
      target.parts.push({ partId, notes, markings });
      result[measureIndex++] = target;
    }
  }
  // Missing part/measure data makes the score incomplete and therefore unusable.
  if (result.some((m) => m.parts.length !== partIds.size))
    throw new Error("Incomplete MusicXML measures");
  return result;
}
