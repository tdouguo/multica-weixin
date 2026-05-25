import type { MulticaEvent } from "./types.js";
import { appendTaskIdFooter, extractTaskId } from "./tasking.js";

export function normalizeWebhookEvent(body: unknown): { type: string; payload: unknown } {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;
    const type = typeof obj.event === "string" ? obj.event : typeof obj.type === "string" ? obj.type : "webhook.received";
    const payload = "eventPayload" in obj ? obj.eventPayload : body;
    return { type, payload };
  }
  return { type: "webhook.received", payload: body };
}

export function formatMulticaMessage(event: MulticaEvent): string {
  const payload = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
  const lines = [
    `Multica ${titleFor(event.type)}`,
    `来源: ${event.source}`,
    `事件: ${event.type}`,
  ];

  const issueId = pickString(payload, "issue_id", "issueId");
  const taskId = pickString(payload, "task_id", "taskId");
  const agentId = pickString(payload, "agent_id", "agentId");
  const status = pickString(payload, "status");
  const summary = pickString(payload, "summary", "content", "error", "failure_reason");
  const step = pickNumber(payload, "step");
  const total = pickNumber(payload, "total");

  if (issueId) lines.push(`Issue: ${issueId}`);
  if (taskId) lines.push(`Task: ${taskId}`);
  if (agentId) lines.push(`Agent: ${agentId}`);
  if (status) lines.push(`状态: ${status}`);
  if (typeof step === "number" && typeof total === "number" && total > 0) lines.push(`进度: ${step}/${total}`);
  if (summary) lines.push(`摘要: ${summary}`);

  if (event.actorType || event.actorId) {
    lines.push(`Actor: ${event.actorType ?? "unknown"} ${event.actorId ?? ""}`.trim());
  }
  lines.push(`时间: ${event.receivedAt}`);

  return appendTaskIdFooter(lines.filter(Boolean).join("\n"), extractTaskId(event.payload));
}

function titleFor(type: string): string {
  switch (type) {
    case "task:queued":
      return "任务已排队";
    case "task:running":
      return "任务开始运行";
    case "task:progress":
      return "任务进度";
    case "task:completed":
      return "任务完成";
    case "task:failed":
      return "任务失败";
    case "task:cancelled":
      return "任务取消";
    case "task:message":
      return "任务消息";
    case "autopilot:run_start":
      return "自动化开始";
    case "autopilot:run_done":
      return "自动化结束";
    default:
      return "事件通知";
  }
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" ? value : undefined;
}
