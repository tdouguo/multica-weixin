import path from "node:path";
import express, { type ErrorRequestHandler } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import type { Logger } from "pino";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { DedupeCache, dedupeKeyFrom } from "./dedupe.js";
import type { DeliveryService } from "./delivery.js";
import { normalizeWebhookEvent } from "./formatter.js";
import type { MulticaWsBridge } from "./multica-ws.js";
import { requireAdmin, requireConsoleUser, verifyWebhookRequest, type ConsoleRequest, type RawBodyRequest } from "./security.js";
import { canViewBinding, canViewTask, type BindingStore } from "./store.js";
import { parseTaskReference } from "./tasking.js";
import { bindingSchema, deliveryTargetSchema, type ConsoleUser, type MulticaEvent } from "./types.js";

const testBodySchema = z.object({
  type: z.string().default("test.delivery"),
  payload: z.unknown().optional(),
});

const inboundMessageSchema = z.object({
  text: z.string().min(1).max(20_000),
  authorId: z.string().optional(),
  authorName: z.string().optional(),
  assignedUserIds: z.array(z.string().min(1)).optional(),
});

export function createApp(params: {
  cfg: AppConfig;
  store: BindingStore;
  delivery: DeliveryService;
  wsBridge: MulticaWsBridge;
  logger: Logger;
}) {
  const { cfg, store, delivery, wsBridge, logger } = params;
  const app = express();
  const dedupe = new DedupeCache(10 * 60 * 1000);
  const publicDir = path.resolve(process.cwd(), "public");

  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          "default-src": ["'self'"],
          "script-src": ["'self'"],
          "style-src": ["'self'"],
          "img-src": ["'self'", "data:"],
          "connect-src": ["'self'"],
          "font-src": ["'self'"],
          "object-src": ["'none'"],
          "base-uri": ["'none'"],
          "form-action": ["'self'"],
          "frame-ancestors": ["'none'"],
        },
      },
    }),
  );
  app.use(
    rateLimit({
      windowMs: cfg.RATE_LIMIT_WINDOW_MS,
      limit: cfg.RATE_LIMIT_MAX,
      standardHeaders: true,
      legacyHeaders: false,
    }),
  );
  app.use(
    express.json({
      limit: cfg.JSON_BODY_LIMIT,
      verify: (req: RawBodyRequest, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    }),
  );

  const admin = requireAdmin(cfg);
  const consoleAuth = requireConsoleUser(cfg);

  app.get(["/", "/console"], (_req, res) => {
    res.sendFile(path.join(publicDir, "console.html"));
  });

  app.use(
    "/assets",
    express.static(path.join(publicDir, "assets"), {
      dotfiles: "ignore",
      index: false,
      maxAge: cfg.NODE_ENV === "production" ? "1h" : 0,
    }),
  );

  app.get("/healthz", async (_req, res, next) => {
    try {
      res.json({
        ok: true,
        bindings: (await store.list()).length,
        websocket: wsBridge.snapshot(),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/admin/bindings", admin, async (_req, res, next) => {
    try {
      res.json({ bindings: await store.redactedList() });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/me", consoleAuth, (req: ConsoleRequest, res) => {
    res.json({ user: requireViewer(req) });
  });

  app.get("/api/bindings", consoleAuth, async (req: ConsoleRequest, res, next) => {
    try {
      res.json({ bindings: await store.redactedListForUser(requireViewer(req)) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/tasks", consoleAuth, async (req: ConsoleRequest, res, next) => {
    try {
      const bindingId = typeof req.query.bindingId === "string" ? req.query.bindingId : undefined;
      res.json({ tasks: await store.listTasksForUser(requireViewer(req), bindingId) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/tasks/:taskId", consoleAuth, async (req: ConsoleRequest, res, next) => {
    try {
      const taskId = routeParam(req.params.taskId);
      const task = await store.getTaskForUser(taskId, requireViewer(req));
      if (!task) {
        res.status(404).json({ error: "task not found" });
        return;
      }
      res.json({ task });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/messages/:bindingId", consoleAuth, async (req: ConsoleRequest, res, next) => {
    try {
      const viewer = requireViewer(req);
      const bindingId = routeParam(req.params.bindingId);
      const binding = await store.get(bindingId);
      if (!binding) {
        res.status(404).json({ error: "binding not found" });
        return;
      }
      if (!canViewBinding(binding, viewer)) {
        res.status(403).json({ error: "forbidden" });
        return;
      }

      const body = inboundMessageSchema.parse(req.body ?? {});
      const reference = parseTaskReference(body.text);
      if (reference) {
        const task = await store.getTaskForUser(reference.taskId, viewer);
        if (!task || task.bindingId !== binding.id || !canViewTask(task, binding, viewer)) {
          res.status(404).json({ error: "task not found" });
          return;
        }
      }

      const result = await store.ingestUserMessage({
        bindingId,
        text: body.text,
        authorId: body.authorId ?? viewer.id,
        authorName: body.authorName ?? viewer.name ?? viewer.id,
        assignedUserIds: viewer.role === "admin" ? body.assignedUserIds : undefined,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.put("/admin/bindings/:bindingId", admin, async (req, res, next) => {
    try {
      const bindingId = routeParam(req.params.bindingId);
      const parsed = bindingSchema.parse({ ...req.body, id: bindingId });
      const binding = await store.upsert(parsed);
      wsBridge.startBinding(binding);
      res.json({ binding: await store.get(binding.id) });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/admin/bindings/:bindingId", admin, async (req, res, next) => {
    try {
      const bindingId = routeParam(req.params.bindingId);
      const deleted = await store.delete(bindingId);
      wsBridge.stopBinding(bindingId);
      res.json({ deleted });
    } catch (error) {
      next(error);
    }
  });

  app.post("/admin/bindings/:bindingId/targets", admin, async (req, res, next) => {
    try {
      const bindingId = routeParam(req.params.bindingId);
      const target = deliveryTargetSchema.parse(req.body);
      const binding = await store.addTarget(bindingId, target);
      wsBridge.startBinding(binding);
      res.json({ binding });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/admin/bindings/:bindingId/targets/:targetId", admin, async (req, res, next) => {
    try {
      const bindingId = routeParam(req.params.bindingId);
      const targetId = routeParam(req.params.targetId);
      const binding = await store.removeTarget(bindingId, targetId);
      wsBridge.startBinding(binding);
      res.json({ binding });
    } catch (error) {
      next(error);
    }
  });

  app.post("/admin/bindings/:bindingId/test", admin, async (req, res, next) => {
    try {
      const bindingId = routeParam(req.params.bindingId);
      const body = testBodySchema.parse(req.body ?? {});
      const event: MulticaEvent = {
        type: body.type,
        payload: body.payload ?? { summary: "test message from multica-weixin" },
        source: "test",
        receivedAt: new Date().toISOString(),
      };
      res.json({ results: await delivery.deliver(bindingId, event) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/admin/openclaw/weixin", admin, (_req, res) => {
    res.json({
      channel: "openclaw-weixin",
      install: [
        "npx -y @tencent-weixin/openclaw-weixin-cli install",
        "openclaw plugins install \"@tencent-weixin/openclaw-weixin\"",
        "openclaw config set plugins.entries.openclaw-weixin.enabled true",
        "openclaw channels login --channel openclaw-weixin",
        "openclaw gateway restart",
      ],
      multiAccount: "Run openclaw channels login --channel openclaw-weixin once for each WeChat account. Credentials stay in the OpenClaw state directory, not in this middleware.",
      sessionIsolation: "Recommended OpenClaw setting: openclaw config set session.dmScope per-account-channel-peer",
    });
  });

  app.post("/webhooks/multica/:bindingId", async (req: RawBodyRequest, res, next) => {
    try {
      const bindingId = routeParam(req.params.bindingId);
      const binding = await store.get(bindingId);
      if (!binding) {
        res.status(404).json({ error: "binding not found" });
        return;
      }
      const authError = verifyWebhookRequest(req, binding, cfg);
      if (authError) {
        res.status(authError.includes("not configured") ? 503 : 401).json({ error: authError });
        return;
      }

      const dedupeKey = dedupeKeyFrom(req.headers, req.body);
      if (dedupe.check(dedupeKey)) {
        res.json({ status: "duplicate", dedupe_key: dedupeKey });
        return;
      }

      const normalized = normalizeWebhookEvent(req.body);
      const event: MulticaEvent = {
        type: normalized.type,
        payload: normalized.payload,
        source: "webhook",
        receivedAt: new Date().toISOString(),
      };
      const results = await delivery.deliver(binding.id, event);
      res.json({ status: "accepted", binding_id: binding.id, results });
    } catch (error) {
      next(error);
    }
  });

  app.use((_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    if (isPayloadTooLargeError(error)) {
      res.status(413).json({
        error: "payload too large",
        limit: cfg.JSON_BODY_LIMIT,
        hint: "Increase JSON_BODY_LIMIT or send a smaller webhook payload. Outbound WeChat/OpenClaw messages are chunked automatically after the JSON body is accepted.",
      });
      return;
    }
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: "invalid request", issues: error.issues });
      return;
    }
    logger.error({ error }, "request failed");
    res.status(500).json({ error: "internal error" });
  };
  app.use(errorHandler);

  return app;
}

function routeParam(value: string | string[] | undefined): string {
  if (typeof value !== "string" || value.length === 0) throw new Error("invalid route parameter");
  return value;
}

function requireViewer(req: ConsoleRequest): ConsoleUser {
  if (!req.consoleUser) throw new Error("console user is missing");
  return req.consoleUser;
}

function isPayloadTooLargeError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "type" in error && (error as { type?: string }).type === "entity.too.large");
}
