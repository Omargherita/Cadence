import { expect, it } from "vitest";
import { runProcess } from "../server/providers/process.js";
import { config } from "../server/config.js";
it("runs Python acceptance cases with the isolated analyzer", async () => {
  const result = await runProcess(config().python, [
    "tests/analyzer_acceptance.py",
  ]);
  expect(result.stdout).toContain("exact note mismatch passed");
}, 30000);
