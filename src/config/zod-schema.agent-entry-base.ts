import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { MAX_TIMER_TIMEOUT_SECONDS } from "@openclaw/normalization-core/number-coercion";
import { z } from "zod";
import { ALL_THINKING_LEVELS } from "../auto-reply/thinking.shared.js";
import { AgentModelSchema, DecisionModelSchema } from "./zod-schema.agent-model.js";
import { AgentVoiceSchema } from "./zod-schema.agent-voice.js";
import { RecommendedPromptsSchema } from "./zod-schema.recommended-prompts.js";

export const WorkspaceFileModeSchema = z.enum(["0600", "0620", "0640", "0660"], {
  error:
    "Expected an octal string: 0600, 0620, 0640, or 0660 (owner read/write; group access optional)",
});

export const AgentRuntimePolicySchema = z
  .strictObject({
    id: z.string().optional(),
  })
  .optional();

const AgentModelRuntimeEntrySchema = z.strictObject({
  alias: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  agentRuntime: AgentRuntimePolicySchema,
  pickerRuntimes: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(128)
        .regex(/^[a-z][a-z0-9-]*$/)
        .refine((id) => id !== "auto" && id !== "default"),
    )
    .max(8)
    .optional(),
  codeMode: z.boolean().optional(),
  streaming: z.boolean().optional(),
});

export const AgentModelMapSchema = z
  .record(z.string(), AgentModelRuntimeEntrySchema)
  .superRefine((models, ctx) => {
    for (const [ref, entry] of Object.entries(models)) {
      for (const [key, message] of [
        ["pickerRuntimes", "Picker runtimes require an exact provider/model entry."],
        [
          "codeMode",
          "Code Mode requires an exact provider/model entry; wildcard and bare model keys are not supported.",
        ],
      ] as const) {
        if (entry[key] !== undefined && (ref.includes("*") || !parseProviderModelRef(ref))) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [ref, key], message });
        }
      }
    }
  });

export const AgentModelPolicySchema = z.strictObject({
  allow: z.array(z.string()).optional(),
});

const AgentRuntimeAcpSchema = z
  .strictObject({
    agent: z.string().optional(),
    backend: z.string().optional(),
    mode: z.enum(["persistent", "oneshot"]).optional(),
    cwd: z.string().optional(),
  })
  .optional();

const AgentRuntimeSchema = z
  .union([
    z.strictObject({ type: z.literal("embedded") }),
    z.strictObject({ type: z.literal("acp"), acp: AgentRuntimeAcpSchema }),
  ])
  .optional();

/** Canonical agentprofiles namespace/name ref, or automatic selection. */
export const AgentModelProfileSchema = z.union([
  z.literal("auto"),
  z.string().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
]);

export const ActivityRecapTimeoutSecondsSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_TIMER_TIMEOUT_SECONDS);

export const AgentEntryBaseSchema = z.strictObject({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  recommendedPrompts: RecommendedPromptsSchema.optional(),
  workspace: z.string().optional(),
  workspaceFileMode: WorkspaceFileModeSchema.optional(),
  cwd: z.string().optional(),
  agentDir: z.string().optional(),
  model: AgentModelSchema.optional(),
  modelProfile: AgentModelProfileSchema.optional(),
  utilityModel: AgentModelSchema.optional(),
  voice: AgentVoiceSchema.optional(),
  activityRecapTimeoutSeconds: ActivityRecapTimeoutSecondsSchema.optional(),
  decisionModel: DecisionModelSchema.optional(),
  models: AgentModelMapSchema.optional(),
  modelPolicy: AgentModelPolicySchema.optional(),
  thinkingDefault: z.enum(ALL_THINKING_LEVELS).optional(),
  verboseDefault: z.enum(["off", "on", "full"]).optional(),
  toolProgressDetail: z.enum(["explain", "raw"]).optional(),
  reasoningDefault: z.enum(["on", "off", "stream"]).optional(),
  fastModeDefault: z.union([z.boolean(), z.literal("auto"), z.literal("ultrafast")]).optional(),
  newSessionPermissionMode: z.enum(["read-only", "guarded", "workspace", "full"]).optional(),
  contextInjection: z
    .union([z.literal("always"), z.literal("continuation-skip"), z.literal("never")])
    .optional(),
  bootstrapMaxChars: z.number().int().positive().optional(),
  bootstrapTotalMaxChars: z.number().int().positive().optional(),
  sharedAgentsDir: z.string().trim().min(1).optional(),
  sharedUserDir: z.string().trim().min(1).optional(),
  experimental: z
    .strictObject({
      localModelLean: z.boolean().optional(),
    })
    .optional(),
  skills: z.array(z.string()).optional(),
  subagents: z
    .strictObject({
      delegationMode: z.enum(["suggest", "prefer"]).optional(),
      allowAgents: z.array(z.string()).optional(),
      delegateToolsWithoutOwnAllowlist: z.boolean().optional(),
      delegateToolsTo: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).optional(),
      model: AgentModelSchema.optional(),
      thinking: z.string().optional(),
      requireAgentId: z.boolean().optional(),
    })
    .optional(),
  embeddedAgent: z
    .strictObject({
      executionContract: z.union([z.literal("default"), z.literal("strict-agentic")]).optional(),
    })
    .optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  runtime: AgentRuntimeSchema,
});
