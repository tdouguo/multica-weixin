import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyHubSignature } from "../src/security.js";

describe("verifyHubSignature", () => {
  it("accepts GitHub-style sha256 HMAC signatures", () => {
    const secret = "test-secret";
    const raw = Buffer.from(JSON.stringify({ ok: true }));
    const sig = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    expect(verifyHubSignature(secret, `sha256=${sig}`, raw)).toBe(true);
  });

  it("rejects malformed signatures", () => {
    expect(verifyHubSignature("secret", "sha256=abc", Buffer.from("{}"))).toBe(false);
    expect(verifyHubSignature("secret", undefined, Buffer.from("{}"))).toBe(false);
  });
});
