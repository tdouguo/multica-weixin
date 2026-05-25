import type { Logger } from "pino";
import WebSocket from "ws";
import type { DeliveryService } from "./delivery.js";
import type { Binding, MulticaEvent, WebSocketMessage } from "./types.js";

type Session = {
  ws?: WebSocket;
  reconnectTimer?: NodeJS.Timeout;
  stopped: boolean;
};

const DEFAULT_EVENTS = new Set([
  "task:queued",
  "task:running",
  "task:progress",
  "task:completed",
  "task:failed",
  "task:cancelled",
  "autopilot:run_start",
  "autopilot:run_done",
]);

export class MulticaWsBridge {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly delivery: DeliveryService,
    private readonly logger: Logger,
  ) {}

  startBinding(binding: Binding): void {
    this.stopBinding(binding.id);
    if (!binding.enabled || !binding.multica) return;

    const token = process.env[binding.multica.tokenEnv];
    if (!token) {
      this.logger.warn({ bindingId: binding.id, tokenEnv: binding.multica.tokenEnv }, "Multica token env is not set; websocket bridge disabled for binding");
      return;
    }

    const session: Session = { stopped: false };
    this.sessions.set(binding.id, session);
    this.connect(binding, token, session);
  }

  stopBinding(bindingId: string): void {
    const session = this.sessions.get(bindingId);
    if (!session) return;
    session.stopped = true;
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    session.ws?.close();
    this.sessions.delete(bindingId);
  }

  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [bindingId, session] of this.sessions) {
      out[bindingId] = session.ws ? readyStateName(session.ws.readyState) : "stopped";
    }
    return out;
  }

  private connect(binding: Binding, token: string, session: Session): void {
    if (!binding.multica) return;

    const url = buildWsUrl(binding);
    const ws = new WebSocket(url);
    session.ws = ws;

    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "auth", payload: { token } }));
    });

    ws.on("message", (raw) => {
      void this.handleMessage(binding, ws, raw.toString());
    });

    ws.on("close", () => {
      if (session.stopped) return;
      const delay = binding.multica?.reconnectMs ?? 3000;
      this.logger.warn({ bindingId: binding.id, delay }, "Multica websocket closed; reconnecting");
      session.reconnectTimer = setTimeout(() => this.connect(binding, token, session), delay);
    });

    ws.on("error", (error) => {
      this.logger.warn({ bindingId: binding.id, error: error.message }, "Multica websocket error");
    });
  }

  private async handleMessage(binding: Binding, ws: WebSocket, raw: string): Promise<void> {
    let msg: WebSocketMessage;
    try {
      msg = JSON.parse(raw) as WebSocketMessage;
    } catch {
      this.logger.warn({ bindingId: binding.id }, "ignored invalid Multica websocket frame");
      return;
    }

    if (msg.type === "auth_ack") {
      this.subscribeTasks(binding, ws);
      this.logger.info({ bindingId: binding.id }, "Multica websocket authenticated");
      return;
    }
    if (msg.type.endsWith("_ack") || msg.type.endsWith("_error") || msg.type === "pong") return;
    if (!shouldForward(binding, msg)) return;

    const event: MulticaEvent = {
      type: msg.type,
      payload: msg.payload ?? {},
      actorId: msg.actor_id,
      actorType: msg.actor_type,
      source: "websocket",
      receivedAt: new Date().toISOString(),
    };

    await this.delivery.deliver(binding.id, event);
  }

  private subscribeTasks(binding: Binding, ws: WebSocket): void {
    for (const taskId of binding.multica?.taskIds ?? []) {
      ws.send(JSON.stringify({ type: "subscribe", payload: { scope: "task", id: taskId } }));
    }
  }
}

function buildWsUrl(binding: Binding): string {
  const cfg = binding.multica;
  if (!cfg) throw new Error("binding has no Multica websocket config");

  const url = new URL(cfg.wsUrl);
  if (cfg.workspaceId) url.searchParams.set("workspace_id", cfg.workspaceId);
  if (cfg.workspaceSlug) url.searchParams.set("workspace_slug", cfg.workspaceSlug);
  url.searchParams.set("client_platform", "multica-weixin");
  url.searchParams.set("client_version", "0.1.0");
  return url.toString();
}

function shouldForward(binding: Binding, msg: WebSocketMessage): boolean {
  const cfg = binding.multica;
  if (!cfg) return false;
  const allowed = cfg.eventTypes ? new Set(cfg.eventTypes) : DEFAULT_EVENTS;
  if (!allowed.has(msg.type)) return false;
  if (msg.type === "task:message" && !cfg.forwardTaskMessages) return false;

  if (cfg.taskIds?.length) {
    const payload = msg.payload && typeof msg.payload === "object" ? (msg.payload as Record<string, unknown>) : {};
    const taskId = typeof payload.task_id === "string" ? payload.task_id : undefined;
    return Boolean(taskId && cfg.taskIds.includes(taskId));
  }
  return true;
}

function readyStateName(state: number): string {
  switch (state) {
    case WebSocket.CONNECTING:
      return "connecting";
    case WebSocket.OPEN:
      return "open";
    case WebSocket.CLOSING:
      return "closing";
    case WebSocket.CLOSED:
      return "closed";
    default:
      return "unknown";
  }
}
