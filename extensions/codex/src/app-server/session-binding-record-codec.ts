import { z } from "zod";
import { CODEX_PLUGIN_MARKETPLACE_NAME_PATTERN } from "./config-contracts.shared.js";
import type { CodexServiceTier } from "./protocol.js";
import { normalizeCodexServiceTier } from "./service-tier-normalization.js";

const optionalStringSchema = z.string().optional().catch(undefined);
const optionalBooleanSchema = z.boolean().optional().catch(undefined);
const optionalNonBlankStringSchema = z
  .string()
  .refine((value) => Boolean(value.trim()))
  .optional()
  .catch(undefined);
const optionalTimestampSchema = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)))
  .optional()
  .catch(undefined);
const pendingSupervisionBranchSchema = z
  .object({
    sourceThreadId: z.string().trim().min(1),
    connectionFingerprint: z.string().trim().min(1).optional(),
    lastTurnId: z.string().trim().min(1).optional(),
    cleanupThreadIds: z.array(z.string().trim().min(1)).max(2).optional(),
  })
  .strict()
  .superRefine((pending, context) => {
    const cleanupThreadIds = pending.cleanupThreadIds ?? [];
    if (new Set(cleanupThreadIds).size !== cleanupThreadIds.length) {
      context.addIssue({
        code: "custom",
        message: "pending supervision cleanup thread ids must be unique",
      });
    }
    if (cleanupThreadIds.includes(pending.sourceThreadId)) {
      context.addIssue({
        code: "custom",
        message: "pending supervision cleanup cannot target its source",
      });
    }
  });
const contextEngineProjectionSchema = z
  .object({
    schemaVersion: z.literal(1),
    mode: z.literal("thread_bootstrap"),
    epoch: z.string().refine((value) => Boolean(value.trim())),
    fingerprint: optionalStringSchema,
  })
  .strict();
const contextEngineSchema = z
  .object({
    schemaVersion: z.literal(1),
    engineId: z.string(),
    policyFingerprint: z.string(),
    projection: contextEngineProjectionSchema.optional().catch(undefined),
  })
  .strict();
const readOnlyToolsSchema = z
  .record(
    z.string(),
    z
      .object({
        enabled: z.boolean(),
        approval_mode: z.enum(["auto", "prompt", "writes", "approve"]).optional(),
      })
      .strict(),
  )
  .optional();
const destructiveApprovalModeSchema = z.enum(["allow", "deny", "auto", "ask"]).optional();
const accountAppPolicyEntrySchema = z
  .object({
    source: z.literal("account"),
    appName: z.string(),
    allowDestructiveActions: z.boolean(),
    allowOpenWorld: z.boolean().optional(),
    readOnlyTools: readOnlyToolsSchema,
    destructiveApprovalMode: destructiveApprovalModeSchema.catch(undefined),
    mcpServerNames: z.array(z.string()),
  })
  .strict();
const pluginAppPolicyEntrySchema = z
  .object({
    source: z.literal("plugin").optional(),
    configKey: z.string(),
    marketplaceName: z.string().regex(CODEX_PLUGIN_MARKETPLACE_NAME_PATTERN),
    pluginName: z.string(),
    allowDestructiveActions: z.boolean(),
    allowOpenWorld: z.boolean().optional(),
    readOnlyTools: readOnlyToolsSchema,
    destructiveApprovalMode: destructiveApprovalModeSchema.catch(undefined),
    mcpServerNames: z.array(z.string()),
  })
  .strict();
const pluginAppPolicyContextSchema = z
  .object({
    fingerprint: z.string(),
    apps: z.record(z.string(), z.union([accountAppPolicyEntrySchema, pluginAppPolicyEntrySchema])),
    pluginAppIds: z.record(z.string(), z.array(z.string())).default({}),
  })
  .strict();
export type PluginAppPolicyContext = z.infer<typeof pluginAppPolicyContextSchema>;
export type CodexAppPolicyContextEntry = PluginAppPolicyContext["apps"][string];
export type PluginAppPolicyContextEntry = z.infer<typeof pluginAppPolicyEntrySchema>;

export const legacyAppPolicyEntrySchema = z.union([
  accountAppPolicyEntrySchema
    .extend({ destructiveApprovalMode: destructiveApprovalModeSchema })
    .strip(),
  pluginAppPolicyEntrySchema
    .extend({ destructiveApprovalMode: destructiveApprovalModeSchema })
    .strip(),
]);
const threadBindingSchema = z
  .object({
    threadId: z.string().refine((value) => Boolean(value.trim())),
    clientId: optionalStringSchema,
    cwd: z.string(),
    rolloutPath: optionalNonBlankStringSchema,
    connectionScope: z.literal("supervision").optional(),
    supervisionSourceThreadId: z.string().trim().min(1).optional(),
    authProfileId: optionalStringSchema,
    agentWorkspaceDeveloperInstructions: optionalStringSchema,
    model: optionalStringSchema,
    preserveNativeModel: z.literal(true).optional().catch(undefined),
    pendingSupervisionBranch: pendingSupervisionBranchSchema.optional(),
    pendingResumeConfiguration: z.literal(true).optional(),
    reasoningEffort: z.string().nullable().optional().catch(undefined),
    modelProvider: z
      .string()
      .transform((value) => value.trim())
      .pipe(z.string().min(1))
      .optional()
      .catch(undefined),
    approvalPolicy: z
      .preprocess(
        (value) => (value === "on-failure" ? "on-request" : value),
        z.enum(["never", "on-request", "untrusted"]).optional(),
      )
      .catch(undefined),
    sandbox: z
      .enum(["read-only", "workspace-write", "danger-full-access"])
      .optional()
      .catch(undefined),
    serviceTier: z
      .preprocess(
        normalizeCodexServiceTier,
        z.custom<CodexServiceTier>((value) => typeof value === "string").optional(),
      )
      .optional()
      .catch(undefined),
    networkProxyProfileName: optionalStringSchema,
    networkProxyConfigFingerprint: optionalStringSchema,
    dynamicToolsFingerprint: optionalStringSchema,
    dynamicToolsContainDeferred: optionalBooleanSchema,
    webSearchThreadConfigFingerprint: optionalStringSchema,
    nativeSkillIsolationFingerprint: optionalStringSchema,
    nativeAudioPolicyFingerprint: optionalStringSchema,
    userMcpServersFingerprint: optionalStringSchema,
    mcpOAuthIdentityVersion: z.literal(1).optional().catch(undefined),
    mcpOAuthFingerprint: optionalStringSchema,
    mcpServersFingerprint: optionalStringSchema,
    configuredMcpOwnershipVersion: z.literal(1).optional().catch(undefined),
    ringZeroConfigFingerprint: optionalStringSchema,
    ringZeroClientInstanceId: optionalStringSchema,
    nativeToolPolicyRestricted: z.literal(true).optional().catch(undefined),
    restrictedThreadConfigFingerprint: optionalNonBlankStringSchema,
    threadPolicyFingerprint: optionalNonBlankStringSchema,
    nativeHookRelayGeneration: optionalNonBlankStringSchema,
    appServerRuntimeFingerprint: optionalStringSchema,
    pluginAppsFingerprint: optionalStringSchema,
    pluginAppsInputFingerprint: optionalStringSchema,
    pluginAppPolicyContext: pluginAppPolicyContextSchema.optional().catch(undefined),
    contextEngine: contextEngineSchema.optional().catch(undefined),
    environmentSelectionFingerprint: optionalStringSchema,
    conversationStartId: optionalStringSchema,
    conversationIncognito: z.literal(true).optional(),
    conversationSourceTransferComplete: z.literal(true).optional().catch(undefined),
    historyCoveredThrough: optionalTimestampSchema,
    continuityCalibration: z
      .object({
        promptChars: z.number().int().positive(),
        inputTokens: z.number().int().positive(),
      })
      .optional()
      .catch(undefined),
  })
  .superRefine((binding, context) => {
    const report = (message: string) => context.addIssue({ code: "custom", message });
    if (binding.connectionScope === "supervision") {
      if (!binding.supervisionSourceThreadId) {
        report("supervision connection ownership requires its native source thread id");
      }
      if (binding.preserveNativeModel !== true) {
        report("supervision connection ownership requires native model ownership");
      }
      if (binding.conversationSourceTransferComplete !== true) {
        report("supervision connection ownership requires a completed source transfer");
      }
      if (!binding.pendingSupervisionBranch && (!binding.model?.trim() || !binding.modelProvider)) {
        report("materialized supervision bindings require a native model and provider");
      }
    }
    if (binding.supervisionSourceThreadId && binding.connectionScope !== "supervision") {
      report("a supervision source thread id requires supervision connection ownership");
    }
    if (!binding.pendingSupervisionBranch) {
      return;
    }
    if (binding.threadId !== binding.pendingSupervisionBranch.sourceThreadId) {
      report("pending supervision source must match the provisional thread binding");
    }
    if (binding.supervisionSourceThreadId !== binding.pendingSupervisionBranch.sourceThreadId) {
      report("pending supervision source must match its durable source identity");
    }
    if (binding.preserveNativeModel !== true) {
      report("pending supervision bindings must defer model selection to Codex App Server");
    }
    if (binding.connectionScope !== "supervision") {
      report("pending supervision bindings require supervision connection ownership");
    }
  });

export type CodexAppServerThreadBinding = z.infer<typeof threadBindingSchema>;

const RETAINED_AUDIO_PREFIX = "retained-audio:";

/**
 * Releases without the audio marker would resume a thread that holds recordings. They replace a
 * thread whose skill isolation value differs, so a marked thread always stores a different one.
 */
function guardRetainedAudio(binding: CodexAppServerThreadBinding): CodexAppServerThreadBinding {
  const isolation = binding.nativeSkillIsolationFingerprint;
  return binding.nativeAudioPolicyFingerprint === undefined ||
    isolation?.startsWith(RETAINED_AUDIO_PREFIX)
    ? binding
    : { ...binding, nativeSkillIsolationFingerprint: `${RETAINED_AUDIO_PREFIX}${isolation ?? ""}` };
}

export function readNativeSkillIsolation(
  binding: Pick<CodexAppServerThreadBinding, "nativeSkillIsolationFingerprint">,
): string | undefined {
  const isolation = binding.nativeSkillIsolationFingerprint;
  return isolation?.startsWith(RETAINED_AUDIO_PREFIX)
    ? isolation.slice(RETAINED_AUDIO_PREFIX.length) || undefined
    : isolation;
}
export type CodexAppServerPendingSupervisionBranch = z.infer<typeof pendingSupervisionBranchSchema>;

export function matchesPendingSupervisionBranch(
  binding: CodexAppServerThreadBinding | undefined,
  expected: CodexAppServerPendingSupervisionBranch,
): boolean {
  const pending = binding?.pendingSupervisionBranch;
  const cleanup = pending?.cleanupThreadIds ?? [];
  const expectedCleanup = expected.cleanupThreadIds ?? [];
  return (
    binding?.threadId === expected.sourceThreadId &&
    pending?.sourceThreadId === expected.sourceThreadId &&
    pending.connectionFingerprint === expected.connectionFingerprint &&
    pending.lastTurnId === expected.lastTurnId &&
    cleanup.length === expectedCleanup.length &&
    cleanup.every((threadId, index) => threadId === expectedCleanup[index])
  );
}

export type CodexAppServerContextEngineBinding = z.infer<typeof contextEngineSchema>;
export type CodexAppServerContextEngineProjectionBinding = z.infer<
  typeof contextEngineProjectionSchema
>;

const bindingLeaseSchema = z.object({
  token: z.string().refine((value) => Boolean(value.trim())),
  expiresAt: z.number().finite(),
});
const storedSessionIdSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1))
  .optional()
  .catch(undefined);
const storedBindingSchema = z.discriminatedUnion("state", [
  z.object({
    version: z.literal(1),
    state: z.literal("active"),
    binding: threadBindingSchema,
    sessionId: storedSessionIdSchema,
    lease: bindingLeaseSchema.optional().catch(undefined),
    nativeSubagentSubmissions: z.unknown().optional(),
    nativeSubagentAssignments: z.unknown().optional(),
    nativeSubagentAcknowledgements: z.unknown().optional(),
    nativeSubagentTaskImport: z.unknown().optional(),
  }),
  z.object({
    version: z.literal(1),
    state: z.literal("cleared"),
    sessionId: storedSessionIdSchema,
    lease: bindingLeaseSchema.optional().catch(undefined),
    retired: z.literal(true).optional().catch(undefined),
    nativeSubagentTaskImport: z.unknown().optional(),
  }),
]);

export type StoredCodexAppServerBinding = z.infer<typeof storedBindingSchema>;

export function readStoredCodexAppServerBinding(
  value: unknown,
): StoredCodexAppServerBinding | undefined {
  const result = storedBindingSchema.safeParse(value);
  if (!result.success) {
    return undefined;
  }
  // SAFETY: Parsing validated required fields; normalization only removes optional undefined fields.
  return stripUndefinedValue(result.data) as StoredCodexAppServerBinding;
}

export function validateBindingForWrite(
  binding: CodexAppServerThreadBinding,
): CodexAppServerThreadBinding {
  const validated = readCodexAppServerThreadBinding(binding);
  if (!validated) {
    throw new Error("Invalid Codex app-server thread binding");
  }
  return stripUndefinedBinding(guardRetainedAudio(validated));
}

export function readCodexAppServerThreadBinding(
  value: unknown,
): CodexAppServerThreadBinding | undefined {
  const result = threadBindingSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

export function stripUndefinedBinding(
  binding: CodexAppServerThreadBinding,
): CodexAppServerThreadBinding {
  // SAFETY: Callers validate the binding first; only optional undefined fields are removed.
  return stripUndefinedValue(binding) as CodexAppServerThreadBinding;
}

function stripUndefinedValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedValue);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, stripUndefinedValue(entry)]),
  );
}

export function readCodexBindingTimestamp(value: unknown): string | undefined {
  return optionalTimestampSchema.parse(value);
}
