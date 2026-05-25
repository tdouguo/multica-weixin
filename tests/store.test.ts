import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BindingStore } from "../src/store.js";

describe("BindingStore", () => {
  it("adds multiple WeChat targets to one binding", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multica-weixin-"));
    const store = new BindingStore(path.join(dir, "bindings.json"));
    await store.init();

    await store.upsert({ id: "team-a", targets: [] });
    await store.addTarget("team-a", { id: "wx-1", peerId: "user-1", channel: "openclaw-weixin" });
    await store.addTarget("team-a", { id: "wx-2", peerId: "user-2", channel: "openclaw-weixin" });

    const binding = await store.get("team-a");
    expect(binding?.targets.map((target) => target.id)).toEqual(["wx-1", "wx-2"]);
  });

  it("creates a task for plain messages and appends with @taskid", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multica-weixin-"));
    const store = new BindingStore(path.join(dir, "bindings.json"));
    await store.init();
    await store.upsert({ id: "team-a", targets: [], assignedUserIds: ["u1"] });

    const created = await store.ingestUserMessage({ bindingId: "team-a", text: "请处理报警", authorId: "u1" });
    expect(created.action).toBe("created");
    expect(created.replyText).toContain(`@${created.task.id}`);

    const appended = await store.ingestUserMessage({ bindingId: "team-a", text: `@${created.task.id} 补充上下文`, authorId: "u1" });
    expect(appended.action).toBe("appended");
    expect(appended.task.messages.map((message) => message.text)).toEqual(["请处理报警", "补充上下文"]);
  });

  it("filters bindings and tasks for non-admin users", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "multica-weixin-"));
    const store = new BindingStore(path.join(dir, "bindings.json"));
    await store.init();
    await store.upsert({ id: "team-a", targets: [], assignedUserIds: ["u1"] });
    await store.upsert({ id: "team-b", targets: [], assignedUserIds: ["u2"] });

    await store.ingestUserMessage({ bindingId: "team-a", text: "A", authorId: "u1" });
    await store.ingestUserMessage({ bindingId: "team-b", text: "B", authorId: "u2" });

    expect((await store.redactedListForUser({ id: "u1", role: "user" })).map((binding) => binding.id)).toEqual(["team-a"]);
    expect((await store.listTasksForUser({ id: "u1", role: "user" })).map((task) => task.bindingId)).toEqual(["team-a"]);
    expect((await store.listTasksForUser({ id: "admin", role: "admin" })).map((task) => task.bindingId).sort()).toEqual(["team-a", "team-b"]);
  });
});
