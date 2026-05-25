export class DedupeCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs: number) {}

  check(key: string | undefined): boolean {
    if (!key) return false;
    const now = Date.now();
    this.sweep(now);
    if (this.seen.has(key)) return true;
    this.seen.set(key, now + this.ttlMs);
    return false;
  }

  private sweep(now: number): void {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= now) this.seen.delete(key);
    }
  }
}

export function dedupeKeyFrom(headers: Record<string, string | string[] | undefined>, payload: unknown): string | undefined {
  const headerKey = first(headers["idempotency-key"]) ?? first(headers["x-github-delivery"]) ?? first(headers["x-multica-delivery"]);
  if (headerKey) return headerKey;

  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;
  const direct = stringField(obj, "delivery_id") ?? stringField(obj, "deliveryId") ?? stringField(obj, "id");
  if (direct) return direct;

  const eventType = stringField(obj, "event") ?? stringField(obj, "type");
  const eventPayload = obj.eventPayload;
  if (eventType && eventPayload && typeof eventPayload === "object") {
    const inner = eventPayload as Record<string, unknown>;
    const taskId = stringField(inner, "task_id") ?? stringField(inner, "taskId");
    const status = stringField(inner, "status");
    if (taskId) return `${eventType}:${taskId}:${status ?? ""}`;
  }

  return undefined;
}

function first(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value ? value : undefined;
}
