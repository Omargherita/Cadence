import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { config } from "./config.js";
const cfg = config();
let app: FastifyInstance | undefined;
let lockLost = false;
try {
  ({ app } = await buildApp({
    cfg,
    onLockLost() {
      lockLost = true;
      process.exitCode = 1;
      if (app) void app.close().finally(() => process.exit(1));
    },
  }));
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      void app!.close().then(() => process.exit(lockLost ? 1 : 0));
    });
  await app.listen({ host: cfg.host, port: cfg.port });
} catch (error) {
  await app?.close();
  if (lockLost) process.exit(1);
  throw error;
}
