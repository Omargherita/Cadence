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
const number = (v: any, fallback = 0) =>
  Number.isFinite(Number(v)) ? Number(v) : fallback;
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
  let text = data.toString("utf8");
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
    text = await boundedZipText(file);
  }
  const xml = safeXml(text);
  const score = xml["score-partwise"];
  if (!score) throw new Error("Only partwise MusicXML is supported");
  // Preserve child ordering for note/chord/backup/forward cursor semantics.
  const ordered = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    processEntities: false,
  }).parse(text) as any[];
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
        if (key === "attributes")
          divisions = number(v.divisions, divisions) || divisions;
        if (key === "backup") cursor -= number(v.duration) / divisions;
        if (key === "forward") cursor += number(v.duration) / divisions;
        if (key === "direction" || key === "barline")
          markings.push({ type: key, ...v });
        if (key === "note") {
          const rest = "rest" in v,
            chord = "chord" in v,
            duration = number(v.duration) / divisions,
            onset = chord ? lastOnset : cursor;
          const step = String(v.pitch?.step ?? ""),
            alter = number(v.pitch?.alter),
            octave = number(v.pitch?.octave, -1);
          const base: Record<string, number> = {
            C: 0,
            D: 2,
            E: 4,
            F: 5,
            G: 7,
            A: 9,
            B: 11,
          };
          const midi = rest
            ? null
            : step in base
              ? (octave + 1) * 12 + base[step]! + alter
              : null;
          if (!rest && (midi === null || midi < 0 || midi > 127))
            throw new Error("Invalid score pitch");
          if (onset < 0 || duration < 0)
            throw new Error("Invalid score timing");
          notes.push({
            voice: String(v.voice ?? "1"),
            pitch: rest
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
              voice: String(v.voice ?? "1"),
              onsetBeat: onset,
              value: v.notations,
            });
          if (!chord) {
            lastOnset = cursor;
            cursor += duration;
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
