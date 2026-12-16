import path from "node:path";
import { z } from "zod";
import { sensitive } from "./zod-schema.sensitive.js";

function isSafeRelativeModulePath(raw: string): boolean {
  const value = raw.trim();
  if (!value || path.isAbsolute(value) || value.startsWith("~") || value.includes(":")) {
    return false;
  }
  return !value.split(/[\\/]+/g).some((part) => part === "..");
}

const SafeRelativeModulePathSchema = z
  .string()
  .refine(isSafeRelativeModulePath, "module must be a safe relative path (no absolute paths)");

export const HookMappingSchema = z
  .strictObject({
    id: z.string().optional(),
    match: z
      .object({
        path: z.string().optional(),
        source: z.string().optional(),
      })
      .optional(),
    action: z.union([z.literal("wake"), z.literal("agent")]).optional(),
    wakeMode: z.union([z.literal("now"), z.literal("next-heartbeat")]).optional(),
    name: z.string().optional(),
    agentId: z.string().optional(),
    sessionKey: z.string().optional().register(sensitive),
    sessionMode: z.union([z.literal("isolated"), z.literal("persistent")]).optional(),
    messageTemplate: z.string().optional(),
    textTemplate: z.string().optional(),
    forEach: z
      .string()
      .regex(/^[^.[\]]+$/, "forEach must be a top-level payload key")
      .optional(),
    deliver: z.boolean().optional(),
    allowUnsafeExternalContent: z.boolean().optional(),
    channel: z.string().trim().min(1).optional(),
    to: z.string().optional(),
    model: z.string().optional(),
    thinking: z.string().optional(),
    timeoutSeconds: z.number().int().positive().optional(),
    transform: z
      .strictObject({
        module: SafeRelativeModulePathSchema,
        export: z.string().optional(),
      })
      .optional(),
  })
  .optional();

export type HookMappingConfigInput = NonNullable<z.input<typeof HookMappingSchema>>;

const HookConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const InternalHooksSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    entries: z.record(z.string(), HookConfigSchema).optional(),
    load: z
      .strictObject({
        extraDirs: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .optional();

export type InternalHooksConfigInput = NonNullable<z.input<typeof InternalHooksSchema>>;

export const HooksGmailSchema = z
  .strictObject({
    account: z.string().optional(),
    label: z.string().optional(),
    topic: z.string().optional(),
    subscription: z.string().optional(),
    pushToken: z.string().optional().register(sensitive),
    hookUrl: z.string().optional(),
    includeBody: z.boolean().optional(),
    maxBytes: z.number().int().positive().optional(),
    renewEveryMinutes: z.number().int().positive().optional(),
    allowUnsafeExternalContent: z.boolean().optional(),
    serve: z
      .strictObject({
        bind: z.string().optional(),
        port: z.number().int().positive().optional(),
        path: z.string().optional(),
      })
      .optional(),
    tailscale: z
      .strictObject({
        mode: z.union([z.literal("off"), z.literal("serve"), z.literal("funnel")]).optional(),
        path: z.string().optional(),
        target: z.string().optional(),
      })
      .optional(),
    model: z.string().optional(),
    thinking: z
      .union([
        z.literal("off"),
        z.literal("minimal"),
        z.literal("low"),
        z.literal("medium"),
        z.literal("high"),
      ])
      .optional(),
  })
  .optional();

export type HooksGmailConfigInput = NonNullable<z.input<typeof HooksGmailSchema>>;
