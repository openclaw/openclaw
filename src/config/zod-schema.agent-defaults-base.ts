import { z } from "zod";
import { ALL_THINKING_LEVELS } from "../auto-reply/thinking.shared.js";
import { isValidNonNegativeByteSizeString } from "./byte-size.js";
import {
  ActivityRecapTimeoutSecondsSchema,
  AgentModelMapSchema,
  AgentModelProfileSchema,
  AgentModelPolicySchema,
  WorkspaceFileModeSchema,
} from "./zod-schema.agent-entry-base.js";
import {
  AgentModelSchema,
  AgentToolModelSchema,
  DecisionModelSchema,
} from "./zod-schema.agent-model.js";

const NonNegativeByteSizeSchema = z.union([
  z.number().int().nonnegative(),
  z.string().refine(isValidNonNegativeByteSizeString, "Expected byte size string like 2mb"),
]);

const AgentThinkingLevelSchema = z.enum(ALL_THINKING_LEVELS);

const EmbeddedAgentConfigSchema = z.strictObject({
  projectSettingsPolicy: z
    .union([z.literal("trusted"), z.literal("sanitize"), z.literal("ignore")])
    .optional(),
  executionContract: z.union([z.literal("default"), z.literal("strict-agentic")]).optional(),
  cyberFailover: z
    .strictObject({
      mode: z.union([z.literal("auto"), z.literal("off")]).optional(),
      cooloffMs: z.number().int().positive().optional(),
    })
    .optional(),
});

export const SilentReplyPolicyConfigSchema = z.strictObject({
  group: z.union([z.literal("allow"), z.literal("disallow")]).optional(),
});

const AgentOwnerTargetSchema = z
  .strictObject({
    agentId: z.string().trim().min(1).optional(),
  })
  .optional();

export const AgentDefaultsBaseSchema = z.strictObject({
  params: z.record(z.string(), z.unknown()).optional(),
  model: AgentModelSchema.optional(),
  modelProfile: AgentModelProfileSchema.optional(),
  modelSelectionScope: z.enum(["session", "agent", "global"]).optional(),
  utilityModel: AgentModelSchema.optional(),
  activityRecapTimeoutSeconds: ActivityRecapTimeoutSecondsSchema.optional(),
  decisionModel: DecisionModelSchema.optional(),
  imageModel: AgentToolModelSchema.optional(),
  mediaModels: z
    .strictObject({
      image: AgentToolModelSchema.optional(),
      video: AgentToolModelSchema.optional(),
      music: AgentToolModelSchema.optional(),
    })
    .optional(),
  voiceModel: AgentToolModelSchema.optional(),
  pdfModel: AgentToolModelSchema.optional(),
  pdfMaxMb: z.number().positive().optional(),
  pdfMaxPages: z.number().int().positive().optional(),
  models: AgentModelMapSchema.optional(),
  modelPolicy: AgentModelPolicySchema.optional(),
  workspace: z.string().optional(),
  workspaceFileMode: WorkspaceFileModeSchema.optional(),
  cwd: z.string().optional(),
  skills: z.array(z.string()).optional(),
  silentReply: SilentReplyPolicyConfigSchema.optional(),
  repoRoot: z.string().optional(),
  skipBootstrap: z.boolean().optional(),
  skipOptionalBootstrapFiles: z
    .array(z.enum(["SOUL.md", "USER.md", "HEARTBEAT.md", "IDENTITY.md"]))
    .optional(),
  contextInjection: z
    .union([z.literal("always"), z.literal("continuation-skip"), z.literal("never")])
    .optional(),
  bootstrapMaxChars: z.number().int().positive().optional(),
  bootstrapTotalMaxChars: z.number().int().positive().optional(),
  experimental: z
    .strictObject({
      decisionAssistance: z.boolean().optional(),
      usageRankedToolIndex: z.boolean().optional(),
      localModelLean: z.boolean().optional(),
    })
    .optional(),
  userTimezone: z.string().optional(),
  startupContext: z
    .strictObject({
      enabled: z.boolean().optional(),
      applyOn: z.array(z.union([z.literal("new"), z.literal("reset")])).optional(),
      dailyMemoryDays: z.number().int().min(1).max(14).optional(),
      maxFileBytes: z
        .number()
        .int()
        .min(1)
        .max(64 * 1024)
        .optional(),
      maxFileChars: z.number().int().min(1).max(10_000).optional(),
      maxTotalChars: z.number().int().min(1).max(50_000).optional(),
    })
    .optional(),
  contextPruning: z
    .strictObject({
      mode: z.union([z.literal("off"), z.literal("cache-ttl")]).optional(),
      ttl: z.string().optional(),
      tools: z
        .strictObject({
          allow: z.array(z.string()).optional(),
          deny: z.array(z.string()).optional(),
        })
        .optional(),
      anthropicToolClearing: z.boolean().optional(),
      hardClear: z
        .strictObject({
          enabled: z.boolean().optional(),
          placeholder: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  promptCacheKeepWarm: z.boolean().optional(),
  contextHandoff: z
    .strictObject({
      maxBytes: NonNegativeByteSizeSchema.optional(),
      windowShare: z.number().gt(0).lte(1).optional(),
    })
    .optional(),
  compaction: z
    .strictObject({
      enabled: z.boolean().optional(),
      idle: z.boolean().optional(),
      keepRecentTokens: z.number().int().positive().optional(),
      postIndexSync: z.enum(["off", "async", "await"]).optional(),
      timeoutSeconds: z.number().int().positive().optional(),
      memoryFlush: z
        .strictObject({
          enabled: z.boolean().optional(),
          softThresholdTokens: z.number().int().nonnegative().optional(),
          forceFlushTranscriptBytes: NonNegativeByteSizeSchema.optional(),
        })
        .optional(),
      maxActiveTranscriptBytes: NonNegativeByteSizeSchema.optional(),
      notifyUser: z.boolean().optional(),
    })
    .optional(),
  embeddedAgent: EmbeddedAgentConfigSchema.optional(),
  thinkingDefault: AgentThinkingLevelSchema.optional(),
  fastModeDefault: z.union([z.boolean(), z.literal("auto"), z.literal("ultrafast")]).optional(),
  verboseDefault: z.union([z.literal("off"), z.literal("on"), z.literal("full")]).optional(),
  toolProgressDetail: z.union([z.literal("explain"), z.literal("raw")]).optional(),
  reasoningDefault: z.union([z.literal("off"), z.literal("on"), z.literal("stream")]).optional(),
  elevatedDefault: z
    .union([z.literal("off"), z.literal("on"), z.literal("ask"), z.literal("full")])
    .optional(),
  blockStreamingDefault: z.union([z.literal("off"), z.literal("on")]).optional(),
  blockStreamingBreak: z.union([z.literal("text_end"), z.literal("message_end")]).optional(),
  timeoutSeconds: z.number().int().nonnegative().optional(),
  mediaMaxMb: z.number().positive().optional(),
  imageMaxDimensionPx: z.number().int().positive().optional(),
  imageQuality: z.enum(["auto", "efficient", "balanced", "high"]).optional(),
  typingIntervalSeconds: z.number().int().positive().optional(),
  systemAgent: AgentOwnerTargetSchema,
  authInheritance: AgentOwnerTargetSchema,
  sessionStore: AgentOwnerTargetSchema,
  cliLiveSessionMinFreeMiB: z.number().int().nonnegative().optional(),
  maxConcurrent: z.number().int().positive().optional(),
  subagents: z
    .strictObject({
      delegationMode: z.enum(["suggest", "prefer"]).optional(),
      allowAgents: z.array(z.string()).optional(),
      maxConcurrent: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Maximum concurrent child-agent runs per immediate spawning/controller session (default: 8). Independent sessions have independent budgets.",
        ),
      maxConcurrentPerTask: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Maximum ordinary native subagents executing at once across one task's descendants in this process. Unset adds no task limit.",
        ),
      maxSpawnDepth: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe(
          "Maximum nesting depth for sub-agent spawning. Default: 5; 1 makes direct children leaves.",
        ),
      maxChildrenPerAgent: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe(
          "Maximum number of active children a single agent session can spawn (default: 5).",
        ),
      archiveAfterMinutes: z.number().int().min(0).optional(),
      model: AgentModelSchema.optional(),
      thinking: z.string().optional(),
      runTimeoutSeconds: z.number().int().min(0).optional(),
      announceTimeoutMs: z.number().int().positive().optional(),
      requireAgentId: z.boolean().optional(),
    })
    .optional(),
});
