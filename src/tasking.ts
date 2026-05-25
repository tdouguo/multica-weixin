export type TaskReference = {
  taskId: string;
  messageText: string;
};

const taskIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const taskMentionPattern = /^@([A-Za-z0-9][A-Za-z0-9_.:-]{0,95})(?:\s+|$)/;

export function parseTaskReference(text: string): TaskReference | null {
  const trimmed = text.trim();
  const match = taskMentionPattern.exec(trimmed);
  if (!match) return null;
  return {
    taskId: match[1],
    messageText: trimmed.slice(match[0].length).trim(),
  };
}

export function isValidTaskId(value: string): boolean {
  return taskIdPattern.test(value);
}

export function extractTaskId(payload: unknown): string | undefined {
  const direct = pickString(payload, "task_id", "taskId", "task");
  if (direct && isValidTaskId(direct)) return direct;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;

  const obj = payload as Record<string, unknown>;
  const nested = obj.task;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedId = pickString(nested, "id", "task_id", "taskId");
    if (nestedId && isValidTaskId(nestedId)) return nestedId;
  }
  return undefined;
}

export function appendTaskIdFooter(text: string, taskId: string | undefined): string {
  if (!taskId) return text;
  return `${text.trimEnd()}\n\n@${taskId}`;
}

export function titleFromText(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "未命名任务";
  return compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
}

function pickString(payload: unknown, ...keys: string[]): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const obj = payload as Record<string, unknown>;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}
