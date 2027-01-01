import path from "node:path";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { normalizeStringifiedOptionalString } from "@openclaw/normalization-core/string-coerce";
import { z } from "zod";
import { UI_PREFERENCE_DEFAULTS } from "../../packages/gateway-protocol/src/schema/ui-appearance-preferences.js";
import { parseDurationMs, tryParsePositiveDurationMs } from "../cli/parse-duration.js";
import { isValidCronExpression } from "../cron/expression.js";
import { REPOSITORY_BRANCH_PREFIX_PATTERN } from "./repository-branch-prefix.js";
import { SilentReplyPolicyConfigSchema } from "./zod-schema.agent-defaults.js";
import { ToolsSchema } from "./zod-schema.agent-runtime.js";
import {
  addDuplicateAgentIdKeyIssues,
  AgentIdKeySchema,
  AgentsSchema,
  BindingsSchema,
  BroadcastSchema,
} from "./zod-schema.agents.js";
import { ApprovalsSchema } from "./zod-schema.approvals.js";
import { ChannelsSchema } from "./zod-schema.channels-config.js";
import { CloudWorkersConfigSchema } from "./zod-schema.cloud-workers.js";
import {
  HexColorSchema,
  ModelsConfigSchema,
  SecretInputSchema,
  SecretsConfigSchema,
  SsrFPolicyConfigSchema,
  TtsConfigSchema,
} from "./zod-schema.core.js";
import { DatabaseConfigSchema } from "./zod-schema.database.js";
import { DesktopConfigSchema } from "./zod-schema.desktop.js";
import { GatewayConfigSchema } from "./zod-schema.gateway.js";
import { HookMappingSchema, HooksGmailSchema, InternalHooksSchema } from "./zod-schema.hooks.js";
import { DiagnosticsConfigSchema, LoggingConfigSchema } from "./zod-schema.logging.js";
import { BrowserSnapshotDefaultsSchema } from "./zod-schema.node-host.js";
import { ProxyConfigSchema } from "./zod-schema.proxy.js";
import {
  AccessGroupsSchema,
  McpConfigSchema,
  MemorySchema,
  NodeHostSchema,
  PluginEntrySchema,
  SecuritySchema,
  SkillEntrySchema,
  TalkSchema,
} from "./zod-schema.root-support.js";
import { sensitive } from "./zod-schema.sensitive.js";
import { CommandsSchema, MessagesSchema, SessionSchema } from "./zod-schema.session.js";
import { StorageConfigSchema } from "./zod-schema.storage.js";
import { TelemetryConfigSchema } from "./zod-schema.telemetry.js";

const browserProfilesSchema = z.util.cached(() =>
  z
    .record(
      z.string().regex(/^[a-z0-9-]+$/, "Profile names must be alphanumeric with hyphens only"),
      z
        .strictObject({
          engine: z.enum(["chromium", "lightpanda", "kitesurf"]).optional(),
          cdpPort: z.number().int().min(1).max(65535).optional(),
          cdpUrl: z.string().optional(),
          userDataDir: z.string().optional(),
          mcpCommand: z.string().optional(),
          mcpArgs: z.array(z.string()).optional(),
          driver: z
            .union([
              z.literal("openclaw"),
              z.literal("clawd"),
              z.literal("existing-session"),
              z.literal("extension"),
            ])
            .optional(),
          headless: z.boolean().optional(),
          executablePath: z.string().optional(),
          attachOnly: z.boolean().optional(),
        })
        .refine(
          (value) =>
            value.driver === "existing-session" ||
            value.driver === "extension" ||
            value.cdpPort ||
            value.cdpUrl,
          {
            message: "Profile must set cdpPort or cdpUrl",
          },
        )
        .refine((value) => value.driver === "existing-session" || !value.userDataDir, {
          message: 'Profile userDataDir is only supported with driver="existing-session"',
        })
        .refine((value) => value.driver !== "extension" || !value.cdpUrl, {
          message:
            'Profile cdpUrl is not supported with driver="extension" (the relay owns the endpoint)',
        })
        .superRefine((value, ctx) => {
          if (value.engine !== "lightpanda" && value.engine !== "kitesurf") {
            return;
          }
          const label = value.engine === "kitesurf" ? "Kitesurf" : "Lightpanda";
          const endpoint = value.cdpUrl ? URL.parse(value.cdpUrl) : null;
          if (!endpoint || !["ws:", "wss:"].includes(endpoint.protocol)) {
            ctx.addIssue({
              code: "custom",
              path: ["cdpUrl"],
              message: `${label} requires an explicit ws:// or wss:// CDP endpoint`,
            });
          }
          if (value.attachOnly !== true) {
            ctx.addIssue({
              code: "custom",
              path: ["attachOnly"],
              message: `${label} requires attachOnly: true; OpenClaw does not launch it`,
            });
          }
          if (value.driver !== undefined && value.driver !== "openclaw") {
            ctx.addIssue({
              code: "custom",
              path: ["driver"],
              message: `${label} requires the default "openclaw" CDP driver`,
            });
          }
          for (const key of [
            "cdpPort",
            "userDataDir",
            "mcpCommand",
            "mcpArgs",
            "headless",
            "executablePath",
          ] as const) {
            if (value[key] !== undefined) {
              ctx.addIssue({
                code: "custom",
                path: [key],
                message: `${label} does not support the profile ${key} setting`,
              });
            }
          }
        }),
    )
    .optional(),
);

const CronDefaultDeliveryDestinationSchema = z.strictObject({
  channel: z.string().optional(),
  to: z.string().trim().min(1),
  threadId: z.union([z.string().trim().min(1), z.number().int()]).optional(),
  accountId: z.string().optional(),
});

const CronFailureAlertRouteSchema = z.strictObject({
  threadId: z.union([z.string().trim().min(1), z.number().int()]).optional(),
  mode: z.enum(["announce", "webhook"]).optional(),
  accountId: z.string().optional(),
  channel: z.string().optional(),
  to: z.string().optional(),
});

const CronScopedDefaultsSchema = z.strictObject({
  delivery: CronDefaultDeliveryDestinationSchema.optional(),
  failureAlert: CronFailureAlertRouteSchema.optional(),
});

export const OpenClawSchemaShape = {
  $schema: z.string().optional(),
  timeouts: z
    .preprocess(
      (input: Record<string, number>, ctx) => {
        if (input && typeof input === "object" && Object.hasOwn(input, "__proto__")) {
          ctx.addIssue({
            code: "custom",
            message: "Invalid timeout operation name",
            path: ["__proto__"],
          });
          return z.NEVER;
        }
        return input;
      },
      z.record(
        z
          .string()
          .max(180)
          .regex(/^[a-z][a-z0-9-]*(?:[.][a-z0-9][a-z0-9-]*)*$/u),
        z.number().int().positive().max(MAX_TIMER_TIMEOUT_MS),
      ),
    )
    .optional(),
  meta: z
    .strictObject({
      lastTouchedVersion: z.string().optional(),
      migrations: z
        .strictObject({
          modelPolicyAllowlist: z.literal(true).optional(),
          utilityModelSeparation: z.literal(true).optional(),
          skillWorkshopPlugin: z.literal(true).optional(),
          skillLibraryToolSplit: z.literal(true).optional(),
          webhookListeners: z
            .union([z.literal(true), z.record(z.string(), z.array(z.array(z.string())))])
            .optional(),
        })
        .optional(),
    })
    .optional(),
  env: z
    .strictObject({
      shellEnv: z
        .strictObject({
          enabled: z.boolean().optional(),
          timeoutMs: z.number().int().nonnegative().optional(),
        })
        .optional(),
      vars: z.record(z.string(), z.string().register(sensitive)).optional(),
    })
    .optional(),
  wizard: z
    .strictObject({
      accessMode: z.union([z.literal("full"), z.literal("guarded")]).optional(),
      appRecommendations: z.boolean().optional(),
      lastRunAt: z.string().optional(),
      lastRunVersion: z.string().optional(),
      lastRunCommit: z.string().optional(),
      lastRunCommand: z.string().optional(),
      lastRunMode: z.union([z.literal("local"), z.literal("remote")]).optional(),
      securityAcknowledgedAt: z.string().optional(),
    })
    .optional(),
  diagnostics: DiagnosticsConfigSchema,
  logging: LoggingConfigSchema,
  update: z
    .strictObject({
      channel: z
        .union([
          z.literal("stable"),
          z.literal("extended-stable"),
          z.literal("beta"),
          z.literal("dev"),
        ])
        .optional(),
      checkOnStart: z.boolean().optional(),
      auto: z
        .strictObject({
          enabled: z.boolean().optional(),
          schedule: z
            .string()
            .trim()
            .refine((value) => isValidCronExpression(value), "Invalid cron expression")
            .optional(),
        })
        .optional(),
    })
    .optional(),
  telemetry: TelemetryConfigSchema,
  browser: z
    .strictObject({
      enabled: z.boolean().optional(),
      allowSystemProfileImport: z.boolean().optional(),
      evaluateEnabled: z.boolean().optional(),
      cdpUrl: z.string().optional(),
      executablePath: z.string().optional(),
      headless: z.boolean().optional(),
      noSandbox: z.boolean().optional(),
      attachOnly: z.boolean().optional(),
      defaultProfile: z.string().optional(),
      snapshotDefaults: BrowserSnapshotDefaultsSchema,
      ssrfPolicy: SsrFPolicyConfigSchema.optional(),
      get profiles() {
        return browserProfilesSchema.value;
      },
      extraArgs: z.array(z.string()).optional(),
      tabCleanup: z
        .strictObject({
          enabled: z.boolean().optional(),
        })
        .optional(),
      extensionRelay: z
        .strictObject({
          allowLegacyAuth: z.boolean().optional(),
        })
        .optional(),
    })
    .superRefine((value, ctx) => {
      const endpoints = new Map<string, { name: string; engine?: string }>();
      for (const [name, profile] of Object.entries(value.profiles ?? {})) {
        const endpoint = profile.cdpUrl ? URL.parse(profile.cdpUrl) : null;
        if (!endpoint) {
          continue;
        }
        const key = endpoint.toString().replace(/\/$/, "");
        const previous = endpoints.get(key);
        if (
          previous &&
          (previous.engine === "lightpanda" ||
            profile.engine === "lightpanda" ||
            previous.engine === "kitesurf" ||
            profile.engine === "kitesurf")
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["profiles", name, "cdpUrl"],
            message: `External browser engines require a dedicated CDP endpoint; also used by profile "${previous.name}"`,
          });
        }
        endpoints.set(key, { name, engine: profile.engine });
      }
    })
    .optional(),
  ui: z
    .strictObject({
      seamColor: HexColorSchema.optional(),
      tui: z.strictObject({ screenReader: z.boolean().optional() }).optional(),
      prefs: z
        .strictObject({
          theme: z
            .union([
              z.literal("claw"),
              z.literal("knot"),
              z.literal("dash"),
              z.literal("absolutely"),
              z.literal("tide"),
              z.literal("beacon"),
              z.literal("phosphor"),
              z.literal("crt"),
              z.literal("manuscript"),
              z.literal("rose"),
              z.literal("miami"),
              z.literal("custom"),
            ])
            .optional()
            .meta({ default: UI_PREFERENCE_DEFAULTS.theme }),
          themeMode: z
            .union([z.literal("light"), z.literal("dark"), z.literal("system")])
            .optional()
            .meta({ default: UI_PREFERENCE_DEFAULTS.themeMode }),
          accent: z.union([z.literal("theme"), HexColorSchema.startsWith("#")]).optional(),
          locale: z.string().max(20).optional(),
          chatShowThinking: z
            .boolean()
            .optional()
            .meta({ default: UI_PREFERENCE_DEFAULTS.chatShowThinking }),
          chatShowToolCalls: z
            .boolean()
            .optional()
            .meta({ default: UI_PREFERENCE_DEFAULTS.chatShowToolCalls }),
          chatPersistCommentary: z
            .boolean()
            .optional()
            .meta({ default: UI_PREFERENCE_DEFAULTS.chatPersistCommentary }),
          chatSendShortcut: z
            .union([z.literal("enter"), z.literal("modifier-enter")])
            .optional()
            .meta({ default: UI_PREFERENCE_DEFAULTS.chatSendShortcut }),
          chatFollowUpMode: z.union([z.literal("steer"), z.literal("queue")]).optional(),
          sidebarEntries: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  secrets: SecretsConfigSchema,
  auth: z
    .strictObject({
      profiles: z
        .record(
          z.string(),
          z.strictObject({
            provider: z.string(),
            mode: z.union([
              z.literal("api_key"),
              z.literal("aws-sdk"),
              z.literal("oauth"),
              z.literal("token"),
            ]),
            email: z.string().optional(),
            displayName: z.string().optional(),
          }),
        )
        .optional(),
      order: z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
  accessGroups: AccessGroupsSchema,
  acp: z
    .strictObject({
      enabled: z.boolean().optional(),
      dispatch: z
        .strictObject({
          enabled: z.boolean().optional(),
        })
        .optional(),
      backend: z.string().optional(),
      fallbacks: z.array(z.string()).optional(),
      defaultAgent: z.string().optional(),
      allowedAgents: z.array(z.string()).optional(),
      stream: z
        .strictObject({
          repeatSuppression: z.boolean().optional(),
          deliveryMode: z.union([z.literal("live"), z.literal("final_only")]).optional(),
          tagVisibility: z.record(z.string(), z.boolean()).optional(),
        })
        .optional(),
      runtime: z
        .strictObject({
          installCommand: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  models: ModelsConfigSchema,
  nodeHost: NodeHostSchema,
  agents: AgentsSchema,
  worktreeRoot: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) =>
        path.isAbsolute(value) ||
        value === "~" ||
        value.startsWith("~/") ||
        value.startsWith(`~${path.sep}`),
      "worktreeRoot must be an absolute path or a path starting with ~",
    )
    .optional(),
  repositoryBranchPrefix: z.string().regex(REPOSITORY_BRANCH_PREFIX_PATTERN).optional(),
  worktreeAcceleration: z.boolean().optional(),
  worktreeMaxCount: z.number().int().positive().optional(),
  tools: ToolsSchema,
  security: SecuritySchema,
  bindings: BindingsSchema,
  broadcast: BroadcastSchema,
  attachments: z
    .strictObject({
      ttlHours: z
        .number()
        .int()
        .min(1)
        .max(24 * 7)
        .optional(),
    })
    .optional(),
  messages: MessagesSchema,
  tts: TtsConfigSchema,
  commands: CommandsSchema,
  approvals: ApprovalsSchema,
  session: SessionSchema,
  cron: z
    .strictObject({
      enabled: z.boolean().optional(),
      defaultTools: z.array(z.string().trim().min(1)).optional(),
      skipMissedJobs: z.boolean().optional(),
      labelResults: z.boolean().optional(),
      triggers: z
        .strictObject({
          enabled: z.boolean().optional(),
        })
        .optional(),
      announce: z
        .strictObject({
          inspectLinks: z.enum(["always", "errors", "never"]).optional(),
        })
        .optional(),
      webhookToken: SecretInputSchema.optional().register(sensitive),
      webhookSsrfPolicy: SsrFPolicyConfigSchema.optional(),
      sessionRetention: z.union([z.string(), z.literal(false)]).optional(),
      retiredJobRetention: z
        .string()
        .refine(
          (value) => tryParsePositiveDurationMs(value, { defaultUnit: "h" }) !== undefined,
          "expected a positive duration (use ms, s, m, h, d)",
        )
        .optional(),
      delivery: CronDefaultDeliveryDestinationSchema.optional(),
      failureAlert: CronFailureAlertRouteSchema.extend({
        enabled: z.boolean().optional(),
        after: z.number().int().min(1).optional(),
        cooldownMs: z.number().int().min(0).optional(),
        includeSkipped: z.boolean().optional(),
      }).optional(),
      agents: z.record(AgentIdKeySchema, CronScopedDefaultsSchema).optional(),
      creators: z.record(z.string().trim().min(1), CronScopedDefaultsSchema).optional(),
    })
    .superRefine((val, ctx) => {
      addDuplicateAgentIdKeyIssues(Object.keys(val.agents ?? {}), ctx, {
        label: "cron.agents",
        path: ["agents"],
      });
      if (val.sessionRetention !== undefined && val.sessionRetention !== false) {
        try {
          parseDurationMs(normalizeStringifiedOptionalString(val.sessionRetention) ?? "", {
            defaultUnit: "h",
          });
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["sessionRetention"],
            message: "invalid duration (use ms, s, m, h, d)",
          });
        }
      }
    })
    .optional(),
  transcripts: z
    .strictObject({
      enabled: z.boolean().optional(),
      autoStart: z
        .array(
          z.strictObject({
            providerId: z.string().min(1),
            whenOccupied: z.boolean().optional(),
            sessionId: z.string().min(1).optional(),
            title: z.string().min(1).optional(),
            accountId: z.string().min(1).optional(),
            guildId: z.string().min(1).optional(),
            channelId: z.string().min(1).optional(),
            meetingUrl: z.string().min(1).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  hooks: z
    .strictObject({
      enabled: z.boolean().optional(),
      path: z.string().optional(),
      token: z.string().optional().register(sensitive),
      defaultSessionKey: z.string().optional(),
      allowRequestSessionKey: z.boolean().optional(),
      allowedSessionKeyPrefixes: z.array(z.string()).optional(),
      allowedAgentIds: z.array(z.string()).optional(),
      presets: z.array(z.string()).optional(),
      transformsDir: z.string().optional(),
      mappings: z.array(HookMappingSchema).optional(),
      gmail: HooksGmailSchema,
      internal: InternalHooksSchema,
    })
    .superRefine((hooks, ctx) => {
      const hasDefaultSessionKey = hooks.defaultSessionKey?.trim();
      for (const [index, mapping] of (hooks.mappings ?? []).entries()) {
        if (!mapping) {
          continue;
        }
        if (
          (mapping.action ?? "agent") === "agent" &&
          mapping.sessionMode === "persistent" &&
          !mapping.sessionKey?.trim() &&
          !hasDefaultSessionKey &&
          !mapping.transform
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["mappings", index, "sessionKey"],
            message:
              "persistent hook mappings require sessionKey, hooks.defaultSessionKey, or a transform",
          });
        }
      }
    })
    .optional(),
  channels: ChannelsSchema,
  discovery: z
    .strictObject({
      wideArea: z
        .strictObject({
          domain: z.string().optional(),
        })
        .optional(),
      mdns: z
        .strictObject({
          mode: z.enum(["off", "minimal", "full"]).optional(),
        })
        .optional(),
    })
    .optional(),
  talk: TalkSchema.optional(),
  gateway: GatewayConfigSchema,
  cloudWorkers: CloudWorkersConfigSchema,
  database: DatabaseConfigSchema,
  storage: StorageConfigSchema,
  desktop: DesktopConfigSchema,
  memory: MemorySchema,
  mcp: McpConfigSchema,
  skills: z
    .strictObject({
      allowBundled: z.array(z.string()).optional(),
      load: z
        .strictObject({
          extraDirs: z.array(z.string()).optional(),
          allowSymlinkTargets: z.array(z.string()).optional(),
          watch: z.boolean().optional(),
        })
        .optional(),
      install: z
        .strictObject({
          preferBrew: z.boolean().optional(),
          nodeManager: z
            .union([z.literal("npm"), z.literal("pnpm"), z.literal("yarn"), z.literal("bun")])
            .optional(),
          allowUploadedArchives: z.boolean().optional(),
        })
        .optional(),
      limits: z
        .strictObject({
          maxCandidatesPerRoot: z.number().int().min(1).optional(),
          maxSkillsLoadedPerSource: z.number().int().min(1).optional(),
          maxSkillsInPrompt: z.number().int().min(0).optional(),
          maxSkillsPromptChars: z.number().int().min(0).optional(),
          maxSkillFileBytes: z.number().int().min(0).optional(),
        })
        .optional(),
      entries: z.record(z.string(), SkillEntrySchema).optional(),
    })
    .optional(),
  plugins: z
    .strictObject({
      enabled: z.boolean().optional(),
      allow: z.array(z.string()).optional(),
      deny: z.array(z.string()).optional(),
      load: z
        .strictObject({
          paths: z.array(z.string()).optional(),
        })
        .optional(),
      slots: z
        .strictObject({
          memory: z.string().optional(),
          contextEngine: z.string().optional(),
        })
        .optional(),
      entries: z.record(z.string(), PluginEntrySchema).optional(),
    })
    .optional(),
  surfaces: z
    .record(
      z.string(),
      z.strictObject({
        silentReply: SilentReplyPolicyConfigSchema.optional(),
      }),
    )
    .optional(),
  proxy: ProxyConfigSchema,
};
