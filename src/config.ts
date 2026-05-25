import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(8787),
  ADMIN_TOKEN: z.string().optional(),
  USER_TOKENS_JSON: z.string().optional(),
  WEBHOOK_SHARED_SECRET: z.string().optional(),
  ALLOW_UNSIGNED_WEBHOOKS: z
    .string()
    .optional()
    .transform((v) => v === "true"),
  DATA_FILE: z.string().default("./data/bindings.json"),
  JSON_BODY_LIMIT: z.string().default("256kb"),
  OPENCLAW_SEND_MODE: z.enum(["http", "command", "noop"]).default("noop"),
  OPENCLAW_HTTP_URL: z.string().url().optional(),
  OPENCLAW_HTTP_TOKEN: z.string().optional(),
  OPENCLAW_HTTP_FORMAT: z.enum(["generic", "weixin-sendmessage"]).default("generic"),
  OPENCLAW_COMMAND_JSON: z.string().optional(),
  DELIVERY_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  DELIVERY_TEXT_CHUNK_CHARS: z.coerce.number().int().positive().default(3000),
  DELIVERY_MAX_CHUNKS: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env = process.env): AppConfig {
  return envSchema.parse(env);
}
