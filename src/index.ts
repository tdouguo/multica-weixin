import http from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { DeliveryService } from "./delivery.js";
import { MulticaWsBridge } from "./multica-ws.js";
import { createOpenClawSender } from "./openclaw.js";
import { createApp } from "./server.js";
import { BindingStore } from "./store.js";

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const cfg = loadConfig();
const store = new BindingStore(cfg.DATA_FILE);

await store.init();

const sender = createOpenClawSender(cfg, logger);
let wsBridge!: MulticaWsBridge;
const delivery = new DeliveryService(store, sender, logger, cfg);
wsBridge = new MulticaWsBridge(delivery, logger);

for (const binding of await store.list()) {
  wsBridge.startBinding(binding);
}

const app = createApp({ cfg, store, delivery, wsBridge, logger });
const server = http.createServer(app);

server.listen(cfg.PORT, cfg.HOST, () => {
  logger.info({ host: cfg.HOST, port: cfg.PORT }, "multica-weixin listening");
});

function shutdown(signal: NodeJS.Signals): void {
  logger.info({ signal }, "shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
