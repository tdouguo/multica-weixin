import { describe, expect, it } from "vitest";
import { formatMulticaMessage, normalizeWebhookEvent } from "../src/formatter.js";
import type { MulticaEvent } from "../src/types.js";

describe("normalizeWebhookEvent", () => {
  it("preserves Multica-style event envelopes", () => {
    expect(normalizeWebhookEvent({ event: "task:progress", eventPayload: { task_id: "t1" } })).toEqual({
      type: "task:progress",
      payload: { task_id: "t1" },
    });
  });
});

describe("formatMulticaMessage", () => {
  it("formats task progress for WeChat text delivery", () => {
    const event: MulticaEvent = {
      type: "task:progress",
      payload: { task_id: "t1", issue_id: "i1", summary: "Running tests", step: 1, total: 2 },
      source: "websocket",
      receivedAt: "2026-05-25T00:00:00.000Z",
    };

    const text = formatMulticaMessage(event);
    expect(text).toContain("Multica 任务进度");
    expect(text).toContain("Task: t1");
    expect(text).toContain("进度: 1/2");
    expect(text).toContain("Running tests");
    expect(text).toContain("@t1");
  });
});
