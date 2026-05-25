import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import type { Binding, ConsoleUser } from "./types.js";

export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export interface ConsoleRequest extends RawBodyRequest {
  consoleUser?: ConsoleUser;
}

const userTokenSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    token: z.string().min(1),
  }),
);

export function verifyHubSignature(secret: string, signatureHeader: string | undefined, rawBody: Buffer): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const received = signatureHeader.slice("sha256=".length);
  if (!/^[a-fA-F0-9]{64}$/.test(received)) return false;

  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return timingSafeEqualHex(received, expected);
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function bearerMatches(header: string | undefined, secret: string): boolean {
  const prefix = "Bearer ";
  if (!header?.startsWith(prefix)) return false;
  const token = header.slice(prefix.length);
  const a = Buffer.from(token);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function webhookSecretFor(binding: Binding, cfg: AppConfig): string | undefined {
  if (binding.webhookSecretEnv) return process.env[binding.webhookSecretEnv];
  return cfg.WEBHOOK_SHARED_SECRET;
}

export function requireAdmin(cfg: AppConfig) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!cfg.ADMIN_TOKEN) {
      res.status(503).json({ error: "ADMIN_TOKEN is not configured" });
      return;
    }
    if (!bearerMatches(req.get("authorization"), cfg.ADMIN_TOKEN)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    next();
  };
}

export function requireConsoleUser(cfg: AppConfig) {
  return (req: ConsoleRequest, res: Response, next: NextFunction) => {
    const user = authenticateConsoleUser(req, cfg);
    if (!user) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    req.consoleUser = user;
    next();
  };
}

export function authenticateConsoleUser(req: Request, cfg: AppConfig): ConsoleUser | null {
  if (cfg.ADMIN_TOKEN && bearerMatches(req.get("authorization"), cfg.ADMIN_TOKEN)) {
    return { id: "admin", name: "Administrator", role: "admin" };
  }

  const users = parseUserTokens(cfg.USER_TOKENS_JSON);
  for (const user of users) {
    if (bearerMatches(req.get("authorization"), user.token)) {
      return { id: user.id, name: user.name, role: "user" };
    }
  }
  return null;
}

function parseUserTokens(raw: string | undefined): Array<{ id: string; name?: string; token: string }> {
  if (!raw) return [];
  return userTokenSchema.parse(JSON.parse(raw));
}

export function verifyWebhookRequest(req: RawBodyRequest, binding: Binding, cfg: AppConfig): string | null {
  const secret = webhookSecretFor(binding, cfg);
  if (!secret) {
    return cfg.ALLOW_UNSIGNED_WEBHOOKS ? null : "webhook secret is not configured";
  }

  const rawBody = req.rawBody ?? Buffer.from("");
  if (verifyHubSignature(secret, req.get("x-hub-signature-256"), rawBody)) return null;
  if (bearerMatches(req.get("authorization"), secret)) return null;
  return "invalid webhook signature or bearer token";
}
