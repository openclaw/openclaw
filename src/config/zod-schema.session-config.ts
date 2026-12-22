import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { z } from "zod";
import { SESSION_COMMUNICATION_MODES } from "../../packages/gateway-protocol/src/session-communication.js";
import { parseByteSize } from "../cli/parse-bytes.js";
import { parseDurationMs } from "../cli/parse-duration.js";
import { createAllowDenyChannelRulesSchema } from "./zod-schema.allowdeny.js";
import { ChannelThreadBindingsSchema } from "./zod-schema.channel-messaging-common.js";

const SessionResetConfigSchema = z.strictObject({
  mode: z.union([z.literal("none"), z.literal("daily"), z.literal("idle")]).optional(),
  atHour: z.number().int().min(0).max(23).optional(),
  idleMinutes: z.number().int().positive().optional(),
});

const PositiveDurationSchema = z.union([z.string(), z.number()]).superRefine((value, ctx) => {
  try {
    const ms = parseDurationMs(normalizeStringifiedOptionalString(value) ?? "", {
      defaultUnit: "d",
    });
    if (ms <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "duration must be positive (use ms, s, m, h, d), e.g. 30d",
      });
    }
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "invalid duration (use ms, s, m, h, d)",
    });
  }
});

const SessionSendPolicySchema = createAllowDenyChannelRulesSchema();

export const SessionSchema = z
  .strictObject({
    scope: z.union([z.literal("per-sender"), z.literal("global")]).optional(),
    dmScope: z
      .enum(["main", "per-peer", "per-channel-peer", "per-account-channel-peer"])
      .optional(),
    groupScope: z.enum(["main", "per-group"]).optional(),
    notifyOnCreate: z.boolean().optional(),
    identityLinks: z.record(z.string(), z.array(z.string())).optional(),
    resetTriggers: z.array(z.string()).optional(),
    reset: SessionResetConfigSchema.optional(),
    resetByType: z
      .strictObject({
        direct: SessionResetConfigSchema.optional(),
        group: SessionResetConfigSchema.optional(),
        thread: SessionResetConfigSchema.optional(),
      })
      .optional(),
    resetByChannel: z.record(z.string(), SessionResetConfigSchema).optional(),
    store: z.string().optional(),
    mainKey: z.string().optional(),
    sendPolicy: SessionSendPolicySchema.optional(),
    communication: z
      .strictObject({
        send: z.enum(SESSION_COMMUNICATION_MODES).optional(),
        receive: z.enum(SESSION_COMMUNICATION_MODES).optional(),
      })
      .optional(),
    threadBindings: ChannelThreadBindingsSchema.optional(),
    sharing: z
      .strictObject({
        readOnly: z.boolean().optional(),
        suggest: z.boolean().optional(),
        drafts: z.boolean().optional(),
        controlUiDefaultAccess: z.literal("creator").optional(),
        // Explicit grants for old DM keys whose history predates account-qualified routing.
        legacyDirectAccess: z
          .array(
            z.strictObject({
              channel: z.literal("telegram"),
              accountId: z.string().trim().min(1),
              agentId: z.string().trim().min(1),
              peerId: z.string().regex(/^[1-9]\d*$/),
              profileIds: z.array(z.string().trim().min(1)).min(1).max(1000),
            }),
          )
          .optional(),
        accessPolicy: z
          .strictObject({
            default: z.literal("creator"),
            groups: z
              .array(
                z.strictObject({
                  agentId: z.string().trim().min(1),
                  channel: z.string().trim().min(1),
                  accountId: z.string().trim().min(1).optional(),
                  chatType: z.enum(["group", "channel"]).optional(),
                  peerId: z.string().trim().min(1),
                  peerAliases: z.array(z.string().trim().min(1)).optional(),
                  profileIds: z.array(z.string().trim().min(1)).max(1000),
                }),
              )
              .optional(),
          })
          .optional(),
      })
      .optional(),
    maintenance: z
      .strictObject({
        mode: z.enum(["enforce", "warn"]).optional(),
        coldStorage: z
          .strictObject({
            enabled: z.boolean().optional(),
            afterDays: z.number().int().positive().optional(),
            detachArchivedAfterDays: z.number().int().positive().optional(),
          })
          .optional(),
        pruneAfter: PositiveDurationSchema.optional(),
        archiveDashboardAfter: z
          .union([PositiveDurationSchema, z.literal(false), z.literal(0)])
          .optional(),
        maxEntries: z.number().int().positive().optional(),
        preserveRecent: z.union([PositiveDurationSchema, z.literal(false)]).optional(),
        resetArchiveRetention: z.union([PositiveDurationSchema, z.literal(false)]).optional(),
        maxDiskBytes: z.union([z.string(), z.number(), z.literal(false)]).optional(),
        highWaterBytes: z.union([z.string(), z.number()]).optional(),
        trajectoryMaxBytes: z.union([z.string(), z.number()]).optional(),
        trajectoryArchiveGuard: z.boolean().optional(),
      })
      .superRefine((val, ctx) => {
        for (const key of ["maxDiskBytes", "highWaterBytes", "trajectoryMaxBytes"] as const) {
          const value = val[key];
          if (value === undefined || value === false) {
            continue;
          }
          try {
            const bytes = parseByteSize(normalizeStringifiedOptionalString(value) ?? "");
            if (key === "trajectoryMaxBytes" && bytes === 0) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: "size must resolve to at least one byte",
              });
            }
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message: "invalid size (use b, kb, mb, gb, tb)",
            });
          }
        }
      })
      .optional(),
  })
  .optional();
