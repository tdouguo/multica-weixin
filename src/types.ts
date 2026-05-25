import { z } from "zod";

export const deliveryTargetSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  channel: z.string().min(1).default("openclaw-weixin"),
  accountId: z.string().optional(),
  peerId: z.string().min(1),
  contextToken: z.string().optional(),
  disabled: z.boolean().optional(),
});

export type DeliveryTarget = z.infer<typeof deliveryTargetSchema>;

export const multicaWsConfigSchema = z.object({
  wsUrl: z.string().url(),
  workspaceId: z.string().optional(),
  workspaceSlug: z.string().optional(),
  tokenEnv: z.string().min(1),
  eventTypes: z.array(z.string()).optional(),
  taskIds: z.array(z.string()).optional(),
  forwardTaskMessages: z.boolean().optional(),
  reconnectMs: z.number().int().positive().optional(),
});

export type MulticaWsConfig = z.infer<typeof multicaWsConfigSchema>;

export const bindingSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  enabled: z.boolean().default(true),
  assignedUserIds: z.array(z.string().min(1)).default([]),
  webhookSecretEnv: z.string().optional(),
  targets: z.array(deliveryTargetSchema).default([]),
  multica: multicaWsConfigSchema.optional(),
});

export type Binding = z.infer<typeof bindingSchema>;

export const taskMessageSchema = z.object({
  id: z.string().min(1),
  direction: z.enum(["inbound", "event"]),
  authorId: z.string().optional(),
  authorName: z.string().optional(),
  text: z.string(),
  eventType: z.string().optional(),
  receivedAt: z.string(),
});

export type TaskMessage = z.infer<typeof taskMessageSchema>;

export const taskThreadSchema = z.object({
  id: z.string().min(1).max(96),
  bindingId: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(["open", "closed"]).default("open"),
  assignedUserIds: z.array(z.string().min(1)).default([]),
  messages: z.array(taskMessageSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type TaskThread = z.infer<typeof taskThreadSchema>;

export const storeSchema = z.object({
  version: z.literal(1),
  bindings: z.array(bindingSchema).default([]),
  tasks: z.array(taskThreadSchema).default([]),
});

export type StoreShape = z.infer<typeof storeSchema>;

export interface ConsoleUser {
  id: string;
  name?: string;
  role: "admin" | "user";
}

export interface WebSocketMessage<T = unknown> {
  type: string;
  payload?: T;
  actor_id?: string;
  actor_type?: string;
}

export interface MulticaEvent {
  type: string;
  payload: unknown;
  actorId?: string;
  actorType?: string;
  source: "webhook" | "websocket" | "test";
  receivedAt: string;
}

export interface DeliveryMessage {
  bindingId: string;
  eventType: string;
  text: string;
  payload: unknown;
}

export interface DeliveryResult {
  targetId: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface RedactedBinding {
  id: string;
  name?: string;
  enabled: boolean;
  assignedUserIds?: string[];
  targets: Array<Omit<DeliveryTarget, "contextToken"> & { hasContextToken: boolean }>;
  multica?: Omit<MulticaWsConfig, "tokenEnv"> & { tokenEnv: string };
}
