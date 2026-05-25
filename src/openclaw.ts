import { spawn } from "node:child_process";
import type { Logger } from "pino";
import type { AppConfig } from "./config.js";
import type { DeliveryMessage, DeliveryResult, DeliveryTarget } from "./types.js";

export interface OpenClawSender {
  send(target: DeliveryTarget, message: DeliveryMessage): Promise<DeliveryResult>;
}

export function createOpenClawSender(cfg: AppConfig, logger: Logger): OpenClawSender {
  switch (cfg.OPENCLAW_SEND_MODE) {
    case "http":
      return new HttpOpenClawSender(cfg);
    case "command":
      return new CommandOpenClawSender(cfg);
    default:
      logger.warn("OPENCLAW_SEND_MODE=noop: deliveries will be logged only");
      return new NoopOpenClawSender(logger);
  }
}

class HttpOpenClawSender implements OpenClawSender {
  constructor(private readonly cfg: AppConfig) {
    if (!cfg.OPENCLAW_HTTP_URL) throw new Error("OPENCLAW_HTTP_URL is required for http delivery mode");
  }

  async send(target: DeliveryTarget, message: DeliveryMessage): Promise<DeliveryResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.cfg.DELIVERY_TIMEOUT_MS);
    try {
      const res = await fetch(this.cfg.OPENCLAW_HTTP_URL!, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(this.body(target, message)),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { targetId: target.id, ok: false, status: res.status, error: await safeResponseText(res) };
      }
      return { targetId: target.id, ok: true, status: res.status };
    } catch (error) {
      return { targetId: target.id, ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timeout);
    }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.cfg.OPENCLAW_HTTP_TOKEN) headers.authorization = `Bearer ${this.cfg.OPENCLAW_HTTP_TOKEN}`;
    return headers;
  }

  private body(target: DeliveryTarget, message: DeliveryMessage): unknown {
    if (this.cfg.OPENCLAW_HTTP_FORMAT === "weixin-sendmessage") {
      return {
        msg: {
          to_user_id: target.peerId,
          context_token: target.contextToken ?? "",
          item_list: [{ type: 1, text_item: { text: message.text } }],
        },
      };
    }

    return {
      source: "multica-weixin",
      channel: target.channel,
      account_id: target.accountId,
      peer_id: target.peerId,
      context_token: target.contextToken,
      binding_id: message.bindingId,
      event_type: message.eventType,
      text: message.text,
      payload: message.payload,
    };
  }
}

class CommandOpenClawSender implements OpenClawSender {
  private readonly argvTemplate: string[];

  constructor(private readonly cfg: AppConfig) {
    if (!cfg.OPENCLAW_COMMAND_JSON) throw new Error("OPENCLAW_COMMAND_JSON is required for command delivery mode");
    const parsed = JSON.parse(cfg.OPENCLAW_COMMAND_JSON) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string") || parsed.length === 0) {
      throw new Error("OPENCLAW_COMMAND_JSON must be a non-empty JSON string array");
    }
    this.argvTemplate = parsed;
  }

  send(target: DeliveryTarget, message: DeliveryMessage): Promise<DeliveryResult> {
    const argv = this.argvTemplate.map((part) => replacePlaceholders(part, target, message));
    const [command, ...args] = argv;
    return new Promise((resolve) => {
      const child = spawn(command, args, { shell: false, windowsHide: true });
      const stderr: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill();
        resolve({ targetId: target.id, ok: false, error: "delivery command timed out" });
      }, this.cfg.DELIVERY_TIMEOUT_MS);

      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ targetId: target.id, ok: false, error: error.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ targetId: target.id, ok: true, status: 0 });
        else resolve({ targetId: target.id, ok: false, status: code ?? undefined, error: Buffer.concat(stderr).toString("utf8").slice(0, 1000) });
      });
    });
  }
}

class NoopOpenClawSender implements OpenClawSender {
  constructor(private readonly logger: Logger) {}

  async send(target: DeliveryTarget, message: DeliveryMessage): Promise<DeliveryResult> {
    this.logger.info({ targetId: target.id, bindingId: message.bindingId, eventType: message.eventType }, "noop delivery");
    return { targetId: target.id, ok: true, status: 0 };
  }
}

function replacePlaceholders(value: string, target: DeliveryTarget, message: DeliveryMessage): string {
  return value
    .replaceAll("{{channel}}", target.channel)
    .replaceAll("{{accountId}}", target.accountId ?? "")
    .replaceAll("{{peerId}}", target.peerId)
    .replaceAll("{{contextToken}}", target.contextToken ?? "")
    .replaceAll("{{text}}", message.text)
    .replaceAll("{{textJson}}", JSON.stringify(message.text))
    .replaceAll("{{bindingId}}", message.bindingId)
    .replaceAll("{{eventType}}", message.eventType);
}

async function safeResponseText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 1000);
  } catch {
    return res.statusText;
  }
}
