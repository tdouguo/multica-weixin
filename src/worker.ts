import { chunkDeliveryMessage } from "./delivery.js";
import { formatMulticaMessage, normalizeWebhookEvent } from "./formatter.js";
import { bindingSchema, type Binding, type DeliveryMessage, type DeliveryResult, type DeliveryTarget, type MulticaEvent } from "./types.js";

type D1Result<T = unknown> = { results?: T[]; success: boolean };
type D1PreparedStatement = {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
};
type D1Database = { prepare(query: string): D1PreparedStatement };
type KVNamespace = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};
type R2Bucket = {
  put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: { httpMetadata?: Record<string, string> }): Promise<unknown>;
};

export interface WorkerEnv {
  DB: D1Database;
  DEDUP_KV: KVNamespace;
  PAYLOAD_BUCKET?: R2Bucket;
  ADMIN_TOKEN?: string;
  WEBHOOK_SHARED_SECRET?: string;
  OPENCLAW_HTTP_URL: string;
  OPENCLAW_HTTP_TOKEN?: string;
  OPENCLAW_HTTP_FORMAT?: "generic" | "weixin-sendmessage";
  DELIVERY_TEXT_CHUNK_CHARS?: string;
  DELIVERY_MAX_CHUNKS?: string;
  DEDUPE_TTL_SECONDS?: string;
  R2_ARCHIVE_THRESHOLD_BYTES?: string;
}

type RequestContext = {
  env: WorkerEnv;
  request: Request;
  url: URL;
};

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return handleRequest({ request, env, url: new URL(request.url) });
  },
};

export async function handleRequest(ctx: RequestContext): Promise<Response> {
  const { request, url, env } = ctx;
  const path = url.pathname;

  try {
    if (request.method === "GET" && path === "/healthz") return json({ ok: true, runtime: "cloudflare-worker" });

    const adminBindingMatch = path.match(/^\/admin\/bindings\/([^/]+)$/);
    if (request.method === "GET" && path === "/admin/bindings") {
      const auth = requireAdmin(request, env);
      if (auth) return auth;
      return json({ bindings: (await listBindings(env)).map(redactBinding) });
    }
    if (adminBindingMatch && request.method === "PUT") {
      const auth = requireAdmin(request, env);
      if (auth) return auth;
      const body = await request.json();
      const binding = bindingSchema.parse({ ...objectBody(body), id: decodeURIComponent(adminBindingMatch[1]) });
      await upsertBinding(env, binding);
      return json({ binding });
    }
    if (adminBindingMatch && request.method === "DELETE") {
      const auth = requireAdmin(request, env);
      if (auth) return auth;
      const deleted = await deleteBinding(env, decodeURIComponent(adminBindingMatch[1]));
      return json({ deleted });
    }

    const webhookMatch = path.match(/^\/webhooks\/multica\/([^/]+)$/);
    if (webhookMatch && request.method === "POST") {
      return handleWebhook(env, request, decodeURIComponent(webhookMatch[1]));
    }

    return json({ error: "not found" }, 404);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return json({ error: "internal error", message }, 500);
  }
}

async function handleWebhook(env: WorkerEnv, request: Request, bindingId: string): Promise<Response> {
  const binding = await getBinding(env, bindingId);
  if (!binding) return json({ error: "binding not found" }, 404);
  if (!binding.enabled) return json({ status: "disabled", binding_id: binding.id, results: [] });

  const raw = await request.text();
  const authError = await verifyWebhook(request, raw, env);
  if (authError) return json({ error: authError }, authError.includes("not configured") ? 503 : 401);

  const dedupeKey = await dedupeKeyFrom(request, raw);
  const seen = await env.DEDUP_KV.get(dedupeKey);
  if (seen) return json({ status: "duplicate", dedupe_key: dedupeKey });
  await env.DEDUP_KV.put(dedupeKey, "1", { expirationTtl: numberEnv(env.DEDUPE_TTL_SECONDS, 10 * 60) });

  const body = JSON.parse(raw) as unknown;
  const normalized = normalizeWebhookEvent(body);
  const archive = await maybeArchivePayload(env, binding.id, normalized.type, raw);
  const event: MulticaEvent = {
    type: normalized.type,
    payload: archive ? { ...payloadRecord(normalized.payload), r2_archive_key: archive.key, original_bytes: archive.bytes } : normalized.payload,
    source: "webhook",
    receivedAt: new Date().toISOString(),
  };

  const results = await deliver(env, binding, event);
  return json({ status: "accepted", binding_id: binding.id, dedupe_key: dedupeKey, archive, results });
}

async function deliver(env: WorkerEnv, binding: Binding, event: MulticaEvent): Promise<DeliveryResult[]> {
  const baseMessage: DeliveryMessage = {
    bindingId: binding.id,
    eventType: event.type,
    text: formatMulticaMessage(event),
    payload: event.payload,
  };
  const messages = chunkDeliveryMessage(baseMessage, numberEnv(env.DELIVERY_TEXT_CHUNK_CHARS, 3000), numberEnv(env.DELIVERY_MAX_CHUNKS, 20));
  const targets = binding.targets.filter((target) => !target.disabled);
  const results = await Promise.all(targets.flatMap((target) => messages.map((message) => sendOpenClaw(env, target, message))));
  return results;
}

async function sendOpenClaw(env: WorkerEnv, target: DeliveryTarget, message: DeliveryMessage): Promise<DeliveryResult> {
  const res = await fetch(env.OPENCLAW_HTTP_URL, {
    method: "POST",
    headers: openClawHeaders(env),
    body: JSON.stringify(openClawBody(env, target, message)),
  });
  if (!res.ok) return { targetId: target.id, ok: false, status: res.status, error: await safeResponseText(res) };
  return { targetId: target.id, ok: true, status: res.status };
}

function openClawHeaders(env: WorkerEnv): HeadersInit {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.OPENCLAW_HTTP_TOKEN) headers.authorization = `Bearer ${env.OPENCLAW_HTTP_TOKEN}`;
  return headers;
}

function openClawBody(env: WorkerEnv, target: DeliveryTarget, message: DeliveryMessage): unknown {
  if (env.OPENCLAW_HTTP_FORMAT === "weixin-sendmessage") {
    return {
      msg: {
        to_user_id: target.peerId,
        context_token: target.contextToken ?? "",
        item_list: [{ type: 1, text_item: { text: message.text } }],
      },
    };
  }
  return {
    source: "multica-weixin-worker",
    channel: target.channel,
    account_id: target.accountId,
    peer_id: target.peerId,
    context_token: target.contextToken,
    binding_id: message.bindingId,
    event_type: message.eventType,
    text: message.text,
    payload: message.payload,
  };
}

async function getBinding(env: WorkerEnv, id: string): Promise<Binding | null> {
  const row = await env.DB.prepare("SELECT data FROM bindings WHERE id = ?").bind(id).first<{ data: string }>();
  return row ? bindingSchema.parse(JSON.parse(row.data)) : null;
}

async function listBindings(env: WorkerEnv): Promise<Binding[]> {
  const rows = await env.DB.prepare("SELECT data FROM bindings ORDER BY id").all<{ data: string }>();
  return (rows.results ?? []).map((row) => bindingSchema.parse(JSON.parse(row.data)));
}

async function upsertBinding(env: WorkerEnv, binding: Binding): Promise<void> {
  await env.DB.prepare("INSERT INTO bindings (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
    .bind(binding.id, JSON.stringify(binding), new Date().toISOString())
    .run();
}

async function deleteBinding(env: WorkerEnv, id: string): Promise<boolean> {
  const existing = await getBinding(env, id);
  if (!existing) return false;
  await env.DB.prepare("DELETE FROM bindings WHERE id = ?").bind(id).run();
  return true;
}

async function verifyWebhook(request: Request, raw: string, env: WorkerEnv): Promise<string | null> {
  const secret = env.WEBHOOK_SHARED_SECRET;
  if (!secret) return "webhook secret is not configured";
  if (request.headers.get("authorization") === `Bearer ${secret}`) return null;
  if (await verifyHubSignature(secret, request.headers.get("x-hub-signature-256"), raw)) return null;
  return "invalid webhook signature or bearer token";
}

function requireAdmin(request: Request, env: WorkerEnv): Response | null {
  if (!env.ADMIN_TOKEN) return json({ error: "ADMIN_TOKEN is not configured" }, 503);
  const authorization = request.headers.get("authorization");
  const expected = `Bearer ${env.ADMIN_TOKEN}`;
  if (!authorization || !timingSafeStringEqual(authorization, expected)) return json({ error: "unauthorized" }, 401);
  return null;
}

async function dedupeKeyFrom(request: Request, raw: string): Promise<string> {
  const explicit = request.headers.get("idempotency-key") ?? request.headers.get("x-github-delivery") ?? request.headers.get("x-multica-delivery");
  if (explicit) return `explicit:${explicit}`;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return `body:${hex(hash)}`;
}

async function maybeArchivePayload(env: WorkerEnv, bindingId: string, eventType: string, raw: string): Promise<{ key: string; bytes: number } | null> {
  const bytes = new TextEncoder().encode(raw).byteLength;
  const threshold = numberEnv(env.R2_ARCHIVE_THRESHOLD_BYTES, 64 * 1024);
  if (!env.PAYLOAD_BUCKET || bytes < threshold) return null;

  const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)));
  const key = `payloads/${bindingId}/${new Date().toISOString().slice(0, 10)}/${Date.now()}-${digest}.json`;
  await env.PAYLOAD_BUCKET.put(key, raw, {
    httpMetadata: { contentType: "application/json" },
  });
  return { key, bytes };
}

function redactBinding(binding: Binding) {
  return {
    id: binding.id,
    name: binding.name,
    enabled: binding.enabled,
    targets: binding.targets.map(({ contextToken: _contextToken, ...target }) => ({
      ...target,
      hasContextToken: Boolean(_contextToken),
    })),
  };
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : { value: payload };
}

function objectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("request body must be an object");
  return body as Record<string, unknown>;
}

function numberEnv(value: string | undefined, fallback: number): number {
  const parsed = value ? Number.parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  return timingSafeEqualHex(hex(new TextEncoder().encode(a)), hex(new TextEncoder().encode(b)));
}

async function verifyHubSignature(secret: string, signatureHeader: string | null, raw: string): Promise<boolean> {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const received = signatureHeader.slice("sha256=".length);
  if (!/^[a-fA-F0-9]{64}$/.test(received)) return false;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw));
  return timingSafeEqualHex(received.toLowerCase(), hex(signature));
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function hex(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function safeResponseText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 1000);
  } catch {
    return res.statusText;
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
