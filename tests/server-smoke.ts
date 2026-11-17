import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { buildApp } from "../server/app.js";
import { config } from "../server/config.js";
import { runProcess } from "../server/providers/process.js";
import { provisionTestDatabase } from "./db-provision.js";
const dir = await mkdtemp(join(tmpdir(), "cadence-server-smoke-"));
const provisioned = await provisionTestDatabase();
const cfg = config(
  {
    ...process.env,
    CADENCE_DATA_DIR: dir,
    CADENCE_PYTHON_BIN:
      "/home/omar/.local/share/cadence/v2/analyzer-venv/bin/python",
  },
  { db: provisioned.dbConfig },
);
const { app, piano, takes, takeWorker } = await buildApp({
  cfg,
  workers: false,
  probeProviders: false,
});
try {
  const midiPath = join(dir, "performance.mid");
  await runProcess(cfg.python, [
    "-c",
    `import mido,sys\nm=mido.MidiFile(type=0);t=mido.MidiTrack();m.tracks.append(t)\nfor i in range(32):\n t.append(mido.Message('note_on',note=48+i%24,velocity=50+i%30,time=240));t.append(mido.Message('note_off',note=48+i%24,velocity=0,time=240))\nm.save(sys.argv[1])`,
    midiPath,
  ]);
  const piece = await piano.create("MIDI smoke", {filename:"score.musicxml",data:Buffer.from('<score-partwise><part id="P1"><measure number="1"><note><rest/><duration>1</duration></note></measure></part></score-partwise>')});
  const data = await readFile(midiPath);
  const multipart = (buffer: Buffer) =>
    Buffer.concat([
      Buffer.from(
        '--smoke\r\nContent-Disposition: form-data; name="file"; filename="performance.mid"\r\nContent-Type: audio/midi\r\n\r\n',
      ),
      buffer,
      Buffer.from("\r\n--smoke--\r\n"),
    ]);
  const headers = {
    "content-type": "multipart/form-data; boundary=smoke",
    "x-cadence-client-version": "2",
  };
  const bad = Buffer.from(data);
  bad.writeUInt16BE(2, 8);
  const rejected = await app.inject({
    method: "POST",
    url: `/api/v2/pieces/${piece.id}/takes`,
    headers,
    payload: multipart(bad),
  });
  assert.equal(rejected.statusCode, 422);
  for (let i = 1; i <= 2; i++) {
    const response = await app.inject({
      method: "POST",
      url: `/api/v2/pieces/${piece.id}/takes`,
      headers,
      payload: multipart(data),
    });
    assert.equal(response.statusCode, 202, response.body);
    const queued = response.json();
    assert.equal(queued.take_number, i);
    await takeWorker.tick();
    const completed = (await takes.get(queued.id))!;
    assert.equal(
      completed.analysis_status,
      "succeeded",
      JSON.stringify(completed),
    );
    assert.equal(completed.comparability, i === 1 ? "baseline" : "full");
    const metrics = JSON.parse(completed.telemetry_json!);
    assert.equal(metrics.noteCount, 32);
    assert.ok(metrics.duration >= 3);
    const media = await app.inject(`/api/v2/media/${queued.asset_id}`);
    assert.equal(media.statusCode, 200);
    assert.deepEqual(media.rawPayload, data);
  }
  console.log(
    "HTTP/analyzer smoke: Type 2 -> 422; valid takes -> 202; take numbers 1,2; analysis -> baseline,full; media -> 200",
  );
} finally {
  await app.close();
  await provisioned.cleanup();
  await rm(dir, { recursive: true, force: true });
}
