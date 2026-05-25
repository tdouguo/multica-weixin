import type { Logger } from "pino";
import type { AppConfig } from "./config.js";
import { formatMulticaMessage } from "./formatter.js";
import type { OpenClawSender } from "./openclaw.js";
import type { BindingStore } from "./store.js";
import type { DeliveryMessage, DeliveryResult, MulticaEvent } from "./types.js";

export class DeliveryService {
  constructor(
    private readonly store: BindingStore,
    private readonly sender: OpenClawSender,
    private readonly logger: Logger,
    private readonly cfg?: Pick<AppConfig, "DELIVERY_TEXT_CHUNK_CHARS" | "DELIVERY_MAX_CHUNKS">,
  ) {}

  async deliver(bindingId: string, event: MulticaEvent): Promise<DeliveryResult[]> {
    const binding = await this.store.get(bindingId);
    if (!binding) throw new Error("binding not found");
    if (!binding.enabled) return [];
    await this.store.recordTaskEvent(bindingId, event);

    const baseMessage: DeliveryMessage = {
      bindingId,
      eventType: event.type,
      text: formatMulticaMessage(event),
      payload: event.payload,
    };
    const messages = chunkDeliveryMessage(baseMessage, this.chunkChars, this.maxChunks);

    const targets = binding.targets.filter((target) => !target.disabled);
    const results = (
      await Promise.all(
        targets.map(async (target) => Promise.all(messages.map((message) => this.sender.send(target, message)))),
      )
    ).flat();
    for (const result of results) {
      if (!result.ok) {
        this.logger.warn({ bindingId, result }, "delivery failed");
      }
    }
    return results;
  }

  private get chunkChars(): number {
    return this.cfg?.DELIVERY_TEXT_CHUNK_CHARS ?? 3000;
  }

  private get maxChunks(): number {
    return this.cfg?.DELIVERY_MAX_CHUNKS ?? 20;
  }
}

export function chunkDeliveryMessage(message: DeliveryMessage, chunkChars: number, maxChunks: number): DeliveryMessage[] {
  if (message.text.length <= chunkChars) return [message];

  const chunks = splitText(message.text, chunkChars, maxChunks);
  const total = chunks.length;
  return chunks.map((text, index) => ({
    ...message,
    text: `[${index + 1}/${total}] ${text}`,
  }));
}

function splitText(text: string, chunkChars: number, maxChunks: number): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length && chunks.length < maxChunks) {
    const remainingSlots = maxChunks - chunks.length;
    if (remainingSlots === 1 && offset + chunkChars < text.length) {
      chunks.push(`${text.slice(offset, offset + Math.max(0, chunkChars - 24))}\n...[truncated]`);
      return chunks;
    }

    chunks.push(text.slice(offset, offset + chunkChars));
    offset += chunkChars;
  }
  return chunks;
}
