import { buildApp } from "./app.js";
import { config } from "./config.js";
const cfg = config();
const { app } = await buildApp({ cfg });
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
try {
  await app.listen({ host: cfg.host, port: cfg.port });
} catch (error) {
  await app.close();
  throw error;
}
