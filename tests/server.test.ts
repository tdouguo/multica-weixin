import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { DeliveryService } from "../src/delivery.js";
import type { OpenClawSender } from "../src/openclaw.js";
import { createApp } from "../src/server.js";
import { BindingStore } from "../src/store.js";
import type { DeliveryMessage, DeliveryTarget } from "../src/types.js";

describe("webhook server", () => {
  it("verifies HMAC and delivers to multiple targets", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multica-weixin-server-"));
    const store = new BindingStore(path.join(dir, "bindings.json"));
    await store.init();
    await store.upsert({
      id: "team-a",
      targets: [
        { id: "wx-1", channel: "openclaw-weixin", peerId: "user-1" },
        { id: "wx-2", channel: "openclaw-weixin", peerId: "user-2" },
      ],
    });

    const sent: Array<{ target: DeliveryTarget; message: DeliveryMessage }> = [];
    const sender: OpenClawSender = {
      async send(target, message) {
        sent.push({ target, message });
        return { targetId: target.id, ok: true };
      },
    };
    const cfg = loadConfig({
      NODE_ENV: "test",
      ADMIN_TOKEN: "admin-secret",
      WEBHOOK_SHARED_SECRET: "webhook-secret",
      DATA_FILE: path.join(dir, "bindings.json"),
    });
    const delivery = new DeliveryService(store, sender, fakeLogger(), cfg);
    const app = createApp({ cfg, store, delivery, wsBridge: fakeWsBridge(), logger: fakeLogger() });

    const body = { event: "task:progress", eventPayload: { task_id: "t1", summary: "Running" } };
    const raw = JSON.stringify(body);
    const sig = crypto.createHmac("sha256", "webhook-secret").update(raw).digest("hex");

    const res = await request(app)
      .post("/webhooks/multica/team-a")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", `sha256=${sig}`)
      .send(raw);

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[0].message.eventType).toBe("task:progress");
    expect(sent[0].message.text).toContain("Running");
  });

  it("rejects unsigned webhook requests by default", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multica-weixin-server-"));
    const store = new BindingStore(path.join(dir, "bindings.json"));
    await store.init();
    await store.upsert({ id: "team-a", targets: [] });

    const cfg = loadConfig({
      NODE_ENV: "test",
      WEBHOOK_SHARED_SECRET: "webhook-secret",
      DATA_FILE: path.join(dir, "bindings.json"),
    });
    const delivery = new DeliveryService(store, { async send() { return { targetId: "none", ok: true }; } }, fakeLogger(), cfg);
    const app = createApp({ cfg, store, delivery, wsBridge: fakeWsBridge(), logger: fakeLogger() });

    const res = await request(app).post("/webhooks/multica/team-a").send({ event: "task:progress" });
    expect(res.status).toBe(401);
  });

  it("returns a JSON 413 response when the body exceeds JSON_BODY_LIMIT", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multica-weixin-server-"));
    const store = new BindingStore(path.join(dir, "bindings.json"));
    await store.init();
    await store.upsert({ id: "team-a", targets: [] });

    const cfg = loadConfig({
      NODE_ENV: "test",
      ADMIN_TOKEN: "admin-secret",
      WEBHOOK_SHARED_SECRET: "webhook-secret",
      DATA_FILE: path.join(dir, "bindings.json"),
      JSON_BODY_LIMIT: "1kb",
    });
    const delivery = new DeliveryService(store, { async send() { return { targetId: "none", ok: true }; } }, fakeLogger(), cfg);
    const app = createApp({ cfg, store, delivery, wsBridge: fakeWsBridge(), logger: fakeLogger() });

    const body = { event: "task:progress", eventPayload: { summary: "x".repeat(2000) } };
    const res = await request(app).post("/webhooks/multica/team-a").send(body);

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ error: "payload too large", limit: "1kb" });
  });

  it("creates and appends console tasks while isolating normal users", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multica-weixin-server-"));
    const store = new BindingStore(path.join(dir, "bindings.json"));
    await store.init();
    await store.upsert({ id: "team-a", targets: [], assignedUserIds: ["u1"] });
    await store.upsert({ id: "team-b", targets: [], assignedUserIds: ["u2"] });

    const cfg = loadConfig({
      NODE_ENV: "test",
      ADMIN_TOKEN: "admin-secret",
      USER_TOKENS_JSON: JSON.stringify([{ id: "u1", name: "User One", token: "user-one-token" }]),
      WEBHOOK_SHARED_SECRET: "webhook-secret",
      DATA_FILE: path.join(dir, "bindings.json"),
    });
    const delivery = new DeliveryService(store, { async send() { return { targetId: "none", ok: true }; } }, fakeLogger(), cfg);
    const app = createApp({ cfg, store, delivery, wsBridge: fakeWsBridge(), logger: fakeLogger() });

    const visibleBindings = await request(app).get("/api/bindings").set("Authorization", "Bearer user-one-token");
    expect(visibleBindings.body.bindings.map((binding: { id: string }) => binding.id)).toEqual(["team-a"]);

    const created = await request(app).post("/api/messages/team-a").set("Authorization", "Bearer user-one-token").send({ text: "直接发送创建任务" });
    expect(created.status).toBe(200);
    expect(created.body.action).toBe("created");
    expect(created.body.replyText).toContain(`@${created.body.task.id}`);

    const appended = await request(app).post("/api/messages/team-a").set("Authorization", "Bearer user-one-token").send({ text: `@${created.body.task.id} 追加内容` });
    expect(appended.status).toBe(200);
    expect(appended.body.action).toBe("appended");
    expect(appended.body.task.messages.map((message: { text: string }) => message.text)).toEqual(["直接发送创建任务", "追加内容"]);

    const forbidden = await request(app).post("/api/messages/team-b").set("Authorization", "Bearer user-one-token").send({ text: "不可见" });
    expect(forbidden.status).toBe(403);
  });
});

function fakeLogger() {
  return {
    info() {},
    warn() {},
    error() {},
  } as never;
}

function fakeWsBridge() {
  return {
    snapshot: () => ({}),
    startBinding() {},
    stopBinding() {},
  } as never;
}
