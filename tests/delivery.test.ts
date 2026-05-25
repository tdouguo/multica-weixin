import { describe, expect, it } from "vitest";
import { chunkDeliveryMessage } from "../src/delivery.js";
import type { DeliveryMessage } from "../src/types.js";

describe("chunkDeliveryMessage", () => {
  it("splits oversized messages into ordered chunks", () => {
    const message: DeliveryMessage = {
      bindingId: "team-a",
      eventType: "task:progress",
      text: "a".repeat(25),
      payload: {},
    };

    const chunks = chunkDeliveryMessage(message, 10, 10);

    expect(chunks).toHaveLength(3);
    expect(chunks[0].text).toBe(`[1/3] ${"a".repeat(10)}`);
    expect(chunks[1].text).toBe(`[2/3] ${"a".repeat(10)}`);
    expect(chunks[2].text).toBe(`[3/3] ${"a".repeat(5)}`);
  });

  it("truncates after the configured maximum chunk count", () => {
    const message: DeliveryMessage = {
      bindingId: "team-a",
      eventType: "task:progress",
      text: "b".repeat(100),
      payload: {},
    };

    const chunks = chunkDeliveryMessage(message, 20, 2);

    expect(chunks).toHaveLength(2);
    expect(chunks[1].text).toContain("[2/2]");
    expect(chunks[1].text).toContain("...[truncated]");
  });
});
