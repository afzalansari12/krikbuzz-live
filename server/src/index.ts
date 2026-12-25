import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const app = await createApp(config);
app.server.listen(config.port, () => console.log(`[server] http://localhost:${config.port}`));

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    // Never hang a deploy on one slow connection.
    setTimeout(() => process.exit(1), 8000).unref();
    void app.close().then(() => process.exit(0));
  });
}
