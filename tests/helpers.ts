import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../server/db/index.js";
import { MediaStore } from "../server/features/piano/media-store.js";
import { PreviewService } from "../server/features/piano/previews.js";
import { PianoService } from "../server/features/piano/service.js";
import { TakeService } from "../server/features/takes/service.js";
import {
  passageSchema,
  type Telemetry,
  type Analysis,
} from "../shared/types.js";
import { provisionTestDatabase } from "./db-provision.js";
export const xml = Buffer.from(
  '<score-partwise version="4.0"><work><work-title>Study</work-title></work><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure></part></score-partwise>',
);
export const midi = Buffer.from(
  "4d546864000000060000000101e04d54726b0000000400ff2f00",
  "hex",
);
export const passage = passageSchema.parse({});
export const telemetry: Telemetry = {
  duration: 10,
  ioiCv: 0.2,
  hesitationPauseCount: 2,
  beatCount: 16,
  noteCount: 32,
  rmsDynamicRangeDb: 5,
  velocityRange: 18,
  splitRegisterMeanDiff: -16,
  pitchMatchRate: 0.8,
  lowRegisterCount: 16,
  highRegisterCount: 16,
};
export const analysis: Analysis = {
  telemetry,
  comparability: "full",
  alignment: { similarity: 1, durationRatio: 1, reason: "aligned" },
};
export async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "cadence-acceptance-"));
  const provisioned = await provisionTestDatabase();
  try {
    const db = await openDb(provisioned.dbConfig);
    const media = new MediaStore(db, dir);
    await media.init();
    const previews = new PreviewService(db, media),
      piano = new PianoService(db, media, previews),
      takes = new TakeService(db, media);
    return {
      dir,
      db,
      dbConfig: provisioned.dbConfig,
      database: provisioned.database,
      media,
      previews,
      piano,
      takes,
      piece: () =>
        piano.create("Study", { filename: "score.musicxml", data: xml }),
      close: async () => {
        try {
          if (db.open) await db.close();
        } finally {
          await provisioned.cleanup();
          await rm(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    await provisioned.cleanup().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
export function pdf(count: number) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${count} >>`,
  ];
  for (let i = 0; i < count; i++)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents ${4 + i * 2} 0 R >>`,
      "<< /Length 0 >>\nstream\n\nendstream",
    );
  let text = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(text));
    text += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    text += `${String(offset).padStart(10, "0")} 00000 n \n`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}
