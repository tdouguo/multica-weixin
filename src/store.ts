import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { appendTaskIdFooter, extractTaskId, parseTaskReference, titleFromText } from "./tasking.js";
import {
  bindingSchema,
  storeSchema,
  type Binding,
  type ConsoleUser,
  type DeliveryTarget,
  type MulticaEvent,
  type RedactedBinding,
  type StoreShape,
  type TaskMessage,
  type TaskThread,
} from "./types.js";

const emptyStore: StoreShape = { version: 1, bindings: [], tasks: [] };

type UserMessageInput = {
  bindingId: string;
  text: string;
  authorId?: string;
  authorName?: string;
  assignedUserIds?: string[];
};

export type TaskIngestResult = {
  action: "created" | "appended";
  task: TaskThread;
  replyText: string;
};

export class BindingStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      await fs.access(this.filePath);
    } catch {
      await this.write(emptyStore);
    }
    await this.read();
  }

  async list(): Promise<Binding[]> {
    return (await this.read()).bindings;
  }

  async get(id: string): Promise<Binding | undefined> {
    return (await this.list()).find((binding) => binding.id === id);
  }

  async listForUser(user: ConsoleUser): Promise<Binding[]> {
    const bindings = await this.list();
    if (user.role === "admin") return bindings;
    return bindings.filter((binding) => canViewBinding(binding, user));
  }

  async upsert(input: unknown): Promise<Binding> {
    const binding = bindingSchema.parse(input);
    return this.mutate((store) => {
      const index = store.bindings.findIndex((item) => item.id === binding.id);
      if (index >= 0) store.bindings[index] = binding;
      else store.bindings.push(binding);
      return binding;
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.mutate((store) => {
      const before = store.bindings.length;
      store.bindings = store.bindings.filter((binding) => binding.id !== id);
      return store.bindings.length !== before;
    });
  }

  async addTarget(bindingId: string, target: DeliveryTarget): Promise<Binding> {
    return this.mutate((store) => {
      const binding = store.bindings.find((item) => item.id === bindingId);
      if (!binding) throw new Error("binding not found");

      const index = binding.targets.findIndex((item) => item.id === target.id);
      if (index >= 0) binding.targets[index] = target;
      else binding.targets.push(target);
      return binding;
    });
  }

  async removeTarget(bindingId: string, targetId: string): Promise<Binding> {
    return this.mutate((store) => {
      const binding = store.bindings.find((item) => item.id === bindingId);
      if (!binding) throw new Error("binding not found");
      binding.targets = binding.targets.filter((target) => target.id !== targetId);
      return binding;
    });
  }

  async redactedList(): Promise<RedactedBinding[]> {
    const bindings = await this.list();
    return bindings.map(redactBinding);
  }

  async redactedListForUser(user: ConsoleUser): Promise<RedactedBinding[]> {
    return (await this.listForUser(user)).map(redactBinding);
  }

  async listTasksForUser(user: ConsoleUser, bindingId?: string): Promise<TaskThread[]> {
    const store = await this.read();
    const bindings = new Map(store.bindings.map((binding) => [binding.id, binding]));
    return store.tasks
      .filter((task) => (!bindingId || task.bindingId === bindingId) && canViewTask(task, bindings.get(task.bindingId), user))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getTaskForUser(taskId: string, user: ConsoleUser): Promise<TaskThread | undefined> {
    const store = await this.read();
    const task = store.tasks.find((item) => item.id === taskId);
    if (!task) return undefined;
    return canViewTask(task, store.bindings.find((binding) => binding.id === task.bindingId), user) ? task : undefined;
  }

  async createTaskFromMessage(input: UserMessageInput): Promise<TaskIngestResult> {
    return this.mutate((store) => {
      const binding = requireBinding(store, input.bindingId);
      const taskId = createTaskId();
      const now = new Date().toISOString();
      const message = createTaskMessage({
        direction: "inbound",
        text: input.text,
        authorId: input.authorId,
        authorName: input.authorName,
        receivedAt: now,
      });
      const task: TaskThread = {
        id: taskId,
        bindingId: binding.id,
        title: titleFromText(input.text),
        status: "open",
        assignedUserIds: normalizeAssignedUserIds(input.assignedUserIds, binding),
        messages: [message],
        createdAt: now,
        updatedAt: now,
      };
      store.tasks.push(task);
      return { action: "created", task, replyText: taskReply("已创建任务", task) };
    });
  }

  async appendTaskMessage(taskId: string, input: Omit<UserMessageInput, "bindingId" | "assignedUserIds">): Promise<TaskIngestResult> {
    return this.mutate((store) => {
      const task = requireTask(store, taskId);
      const now = new Date().toISOString();
      task.messages.push(
        createTaskMessage({
          direction: "inbound",
          text: input.text,
          authorId: input.authorId,
          authorName: input.authorName,
          receivedAt: now,
        }),
      );
      task.updatedAt = now;
      return { action: "appended", task, replyText: taskReply("已追加任务", task) };
    });
  }

  async ingestUserMessage(input: UserMessageInput): Promise<TaskIngestResult> {
    const reference = parseTaskReference(input.text);
    if (!reference) return this.createTaskFromMessage(input);
    return this.appendTaskMessage(reference.taskId, {
      text: reference.messageText || input.text,
      authorId: input.authorId,
      authorName: input.authorName,
    });
  }

  async recordTaskEvent(bindingId: string, event: MulticaEvent): Promise<TaskThread | undefined> {
    const taskId = extractTaskId(event.payload);
    if (!taskId) return undefined;

    return this.mutate((store) => {
      const binding = requireBinding(store, bindingId);
      const now = event.receivedAt;
      let task = store.tasks.find((item) => item.id === taskId);
      const text = summarizeEvent(event);
      const message = createTaskMessage({
        direction: "event",
        text,
        authorId: event.actorId,
        authorName: event.actorType,
        eventType: event.type,
        receivedAt: now,
      });

      if (!task) {
        task = {
          id: taskId,
          bindingId,
          title: titleFromText(text),
          status: isClosedEvent(event.type) ? "closed" : "open",
          assignedUserIds: normalizeAssignedUserIds(undefined, binding),
          messages: [message],
          createdAt: now,
          updatedAt: now,
        };
        store.tasks.push(task);
        return task;
      }

      task.messages.push(message);
      task.updatedAt = now;
      if (isClosedEvent(event.type)) task.status = "closed";
      return task;
    });
  }

  private async read(): Promise<StoreShape> {
    const raw = await fs.readFile(this.filePath, "utf8");
    return storeSchema.parse(JSON.parse(raw));
  }

  private async write(store: StoreShape): Promise<void> {
    const parsed = storeSchema.parse(store);
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }

  private async mutate<T>(fn: (store: StoreShape) => T): Promise<T> {
    const next = this.queue.then(async () => {
      const store = await this.read();
      const result = fn(store);
      await this.write(store);
      return result;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export function redactBinding(binding: Binding): RedactedBinding {
  const assignedUserIds = binding.assignedUserIds ?? [];
  return {
    id: binding.id,
    name: binding.name,
    enabled: binding.enabled,
    assignedUserIds: assignedUserIds.length ? assignedUserIds : undefined,
    targets: binding.targets.map((target) => {
      const { contextToken: _contextToken, ...rest } = target;
      return { ...rest, hasContextToken: Boolean(target.contextToken) };
    }),
    multica: binding.multica
      ? {
          ...binding.multica,
          tokenEnv: binding.multica.tokenEnv,
        }
      : undefined,
  };
}

export function canViewBinding(binding: Binding, user: ConsoleUser): boolean {
  return user.role === "admin" || (binding.assignedUserIds ?? []).includes(user.id);
}

export function canViewTask(task: TaskThread, binding: Binding | undefined, user: ConsoleUser): boolean {
  if (user.role === "admin") return true;
  return task.assignedUserIds.includes(user.id) || Boolean(binding && canViewBinding(binding, user));
}

function requireBinding(store: StoreShape, bindingId: string): Binding {
  const binding = store.bindings.find((item) => item.id === bindingId);
  if (!binding) throw new Error("binding not found");
  return binding;
}

function requireTask(store: StoreShape, taskId: string): TaskThread {
  const task = store.tasks.find((item) => item.id === taskId);
  if (!task) throw new Error("task not found");
  return task;
}

function createTaskId(): string {
  return `task-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function normalizeAssignedUserIds(input: string[] | undefined, binding: Binding): string[] {
  const selected = input?.length ? input : binding.assignedUserIds;
  return [...new Set(selected ?? [])].filter(Boolean);
}

function createTaskMessage(input: Omit<TaskMessage, "id">): TaskMessage {
  return {
    id: `msg-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
    ...input,
  };
}

function taskReply(prefix: string, task: TaskThread): string {
  return appendTaskIdFooter(`${prefix}: ${task.title}`, task.id);
}

function summarizeEvent(event: MulticaEvent): string {
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? (event.payload as Record<string, unknown>) : {};
  const summary = pickString(payload, "summary", "content", "error", "failure_reason", "status");
  return summary ? `${event.type}: ${summary}` : event.type;
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function isClosedEvent(type: string): boolean {
  return type === "task:completed" || type === "task:failed" || type === "task:cancelled";
}
