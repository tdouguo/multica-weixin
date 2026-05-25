import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest, type WorkerEnv } from "../src/worker.js";

describe("Cloudflare Worker webhook bridge", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("stores bindings in D1 and redacts context tokens", async () => {
    const env = fakeEnv();
    const put = await handleRequest({
      env,
      request: jsonRequest("https://worker.example.com/admin/bindings/team-a", {
        name: "Team A",
        targets: [{ id: "wx-1", channel: "openclaw-weixin", peerId: "peer-1", contextToken: "ctx" }],
      }),
      url: new URL("https://worker.example.com/admin/bindings/team-a"),
    });
    expect(put.status).toBe(200);

    const list = await handleRequest({
      env,
      request: new Request("https://worker.example.com/admin/bindings", { headers: { authorization: "Bearer admin-token" } }),
      url: new URL("https://worker.example.com/admin/bindings"),
    });

    expect(await list.json()).toEqual({
      bindings: [
        {
          id: "team-a",
          name: "Team A",
          enabled: true,
          targets: [{ id: "wx-1", channel: "openclaw-weixin", peerId: "peer-1", hasContextToken: true }],
        },
      ],
    });
  });

  it("dedupes signed webhook deliveries with KV and archives large payloads to R2", async () => {
    const env = fakeEnv({ R2_ARCHIVE_THRESHOLD_BYTES: "1", DELIVERY_TEXT_CHUNK_CHARS: "60", DELIVERY_MAX_CHUNKS: "2" });
    await seedBinding(env);
    const sent: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response("ok", { status: 200 });
      }),
    );

    const body = JSON.stringify({ event: "task:progress", eventPayload: { task_id: "t1", summary: "hello ".repeat(50) } });
    const signature = crypto.createHmac("sha256", "webhook-secret").update(body).digest("hex");
    const request = new Request("https://worker.example.com/webhooks/multica/team-a", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signature}` },
      body,
    });

    const first = await handleRequest({ env, request, url: new URL(request.url) });
    expect(first.status).toBe(200);
    expect((await first.json()) as Record<string, unknown>).toMatchObject({ status: "accepted", binding_id: "team-a" });
    expect(sent).toHaveLength(2);
    expect(env.PAYLOAD_BUCKET.objects).toHaveLength(1);

    const secondRequest = new Request("https://worker.example.com/webhooks/multica/team-a", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signature}` },
      body,
    });
    const second = await handleRequest({ env, request: secondRequest, url: new URL(secondRequest.url) });
    expect(await second.json()).toMatchObject({ status: "duplicate" });
    expect(sent).toHaveLength(2);
  });
});

async function seedBinding(env: FakeEnv): Promise<void> {
  const req = jsonRequest("https://worker.example.com/admin/bindings/team-a", {
    targets: [{ id: "wx-1", channel: "openclaw-weixin", peerId: "peer-1" }],
  });
  await handleRequest({ env, request: req, url: new URL(req.url) });
}

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "PUT",
    headers: { authorization: "Bearer admin-token", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

type FakeEnv = WorkerEnv & {
  DB: FakeD1;
  DEDUP_KV: FakeKV;
  PAYLOAD_BUCKET: FakeR2;
};

function fakeEnv(overrides: Partial<WorkerEnv> = {}): FakeEnv {
  const env: FakeEnv = {
    DB: new FakeD1(),
    DEDUP_KV: new FakeKV(),
    PAYLOAD_BUCKET: new FakeR2(),
    ADMIN_TOKEN: "admin-token",
    WEBHOOK_SHARED_SECRET: "webhook-secret",
    OPENCLAW_HTTP_URL: "https://openclaw.example.com/send",
    OPENCLAW_HTTP_FORMAT: "generic",
  };
  return Object.assign(env, overrides);
}

class FakeD1 {
  rows = new Map<string, string>();

  prepare(query: string) {
    return new FakeStatement(this, query);
  }
}

class FakeStatement {
  private values: unknown[] = [];

  constructor(
    private readonly db: FakeD1,
    private readonly query: string,
  ) {}

  bind(...values: unknown[]) {
    this.values = values;
    return this;
  }

  async first<T>() {
    if (this.query.startsWith("SELECT data FROM bindings WHERE id")) {
      const row = this.db.rows.get(String(this.values[0]));
      return (row ? { data: row } : null) as T | null;
    }
    return null;
  }

  async all<T>() {
    return {
      success: true,
      results: [...this.db.rows.values()].map((data) => ({ data })) as T[],
    };
  }

  async run() {
    if (this.query.startsWith("INSERT INTO bindings")) this.db.rows.set(String(this.values[0]), String(this.values[1]));
    if (this.query.startsWith("DELETE FROM bindings")) this.db.rows.delete(String(this.values[0]));
    return { success: true };
  }
}

class FakeKV {
  values = new Map<string, string>();

  async get(key: string) {
    return this.values.get(key) ?? null;
  }

  async put(key: string, value: string) {
    this.values.set(key, value);
  }
}

class FakeR2 {
  objects: Array<{ key: string; value: unknown }> = [];

  async put(key: string, value: unknown) {
    this.objects.push({ key, value });
  }
}
