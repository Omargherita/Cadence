import { expect, it } from "vitest";
import { runProcess } from "../server/providers/process.js";
import { config } from "../server/config.js";
it("runs Python acceptance cases with the isolated analyzer", async () => {
  const result = await runProcess(config().python, [
    "tests/analyzer_acceptance.py",
  ]);
  expect(result.stdout).toContain("exact note mismatch passed");
  expect(result.stdout).toContain(
    "Optional pitch matching failures preserve core telemetry and alignment passed",
  );
  expect(result.stdout).toContain(
    "Pitch matching work budget and normal 1400-note take passed",
  );
}, 30000);
