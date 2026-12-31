import { isRecord as isPlainRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { z } from "zod";
import { getBlockedNetworkModeReason } from "../agents/sandbox/network-mode.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import type { ExecAsk, ExecMode, ExecSecurity } from "../infra/exec-approvals-core.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { LEGACY_WEB_SEARCH_PROVIDER_CONFIG_KEYS } from "./web-search-legacy-provider-keys.js";
import { AgentEntryBaseSchema } from "./zod-schema.agent-entry-base.js";
import { AgentModelSchema } from "./zod-schema.agent-model.js";
import {
  GroupChatSchema,
  HumanDelaySchema,
  IdentitySchema,
  SecretInputSchema,
  SsrFPolicyConfigSchema,
  ToolsLinksSchema,
  ToolsMediaSchema,
  TypingModeSchema,
  TtsConfigSchema,
} from "./zod-schema.core.js";
import {
  AgentGitHubToolIdentitySchema,
  GitHubToolIdentitySchema,
} from "./zod-schema.github-identity.js";
import { MemorySearchSchema } from "./zod-schema.memory-search.js";
import { ExecMachineAccessSchema } from "./zod-schema.node-host.js";
import {
  SandboxBrowserSchema,
  SandboxDockerSchema,
  SandboxPruneSchema,
} from "./zod-schema.sandbox.js";
import { sensitive } from "./zod-schema.sensitive.js";

const AgentTtsConfigSchema = TtsConfigSchema.unwrap()
  .extend({ prefsPath: z.string().optional() })
  .strict()
  .optional();

export const AgentContextLimitsSchema = z
  .strictObject({
    memoryGetMaxChars: z.number().int().min(1).max(250_000).optional(),
  })
  .optional();

const AgentSkillsLimitsSchema = z
  .strictObject({
    maxSkillsPromptChars: z.number().int().min(0).optional(),
  })
  .optional();

const ToolPolicyBaseSchema = z.strictObject({
  allow: z.array(z.string()).optional(),
  alsoAllow: z.array(z.string()).optional(),
  deny: z.array(z.string()).optional(),
});

export const ToolPolicySchema = ToolPolicyBaseSchema.superRefine(
  createAllowAlsoAllowConflictValidator(
    "tools policy cannot set both allow and alsoAllow in the same scope (merge alsoAllow into allow, or remove allow and use profile + alsoAllow)",
  ),
).optional();

const ToolPolicyBySenderSchema = z.record(z.string(), ToolPolicySchema).optional();

const TrimmedOptionalConfigStringSchema = z.string().transform(normalizeOptionalString).optional();

const CodexAllowedDomainsSchema = z
  .array(z.string())
  .transform((values) => {
    const deduped = normalizeUniqueStringEntries(values);
    return deduped.length > 0 ? deduped : undefined;
  })
  .optional();

const CodexUserLocationSchema = z
  .strictObject({
    country: TrimmedOptionalConfigStringSchema,
    region: TrimmedOptionalConfigStringSchema,
    city: TrimmedOptionalConfigStringSchema,
    timezone: TrimmedOptionalConfigStringSchema,
  })
  .transform((value) => {
    return value.country || value.region || value.city || value.timezone ? value : undefined;
  })
  .optional();

const BLOCKED_WEB_SEARCH_KEYS_ISSUE_FIELD = "__openclawBlockedWebSearchKeys";

const ToolsWebSearchSchema = z
  .preprocess(
    (value) => {
      if (!isPlainRecord(value)) {
        return value;
      }
      const blockedKeys = Object.getOwnPropertyNames(value).filter((key) =>
        isBlockedObjectKey(key),
      );
      if (blockedKeys.length === 0) {
        return value;
      }
      return {
        ...value,
        [BLOCKED_WEB_SEARCH_KEYS_ISSUE_FIELD]: blockedKeys,
      };
    },
    z
      .object({
        enabled: z.boolean().optional(),
        provider: z.string().optional(),
        maxResults: z.number().int().positive().optional(),
        timeoutSeconds: z.number().int().positive().optional(),
        cacheTtlMinutes: z.number().nonnegative().optional(),
        openaiCodex: z
          .strictObject({
            enabled: z.boolean().optional(),
            mode: z.union([z.literal("cached"), z.literal("live")]).optional(),
            allowedDomains: CodexAllowedDomainsSchema,
            contextSize: z
              .union([z.literal("low"), z.literal("medium"), z.literal("high")])
              .optional(),
            userLocation: CodexUserLocationSchema,
          })
          .optional(),
      })
      .catchall(z.unknown())
      .superRefine((value, ctx) => {
        const blockedKeys = value[BLOCKED_WEB_SEARCH_KEYS_ISSUE_FIELD];
        if (Array.isArray(blockedKeys)) {
          for (const key of blockedKeys) {
            if (typeof key !== "string") {
              continue;
            }
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message: "tools.web.search must not contain blocked object keys",
            });
          }
        }
        for (const [key, entry] of Object.entries(value)) {
          if (key === BLOCKED_WEB_SEARCH_KEYS_ISSUE_FIELD || isBlockedObjectKey(key)) {
            continue;
          }
          if (
            key === "apiKey" ||
            (LEGACY_WEB_SEARCH_PROVIDER_CONFIG_KEYS.has(key) && isPlainRecord(entry))
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message:
                "legacy web_search provider config must use plugins.entries.<plugin>.config.webSearch",
            });
          }
        }
      }),
  )
  .optional();

const ToolsWebFetchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    provider: z.string().optional(),
    maxChars: z.number().int().positive().optional(),
    maxCharsCap: z.number().int().positive().optional(),
    maxResponseBytes: z.number().int().positive().optional(),
    timeoutSeconds: z.number().int().positive().optional(),
    cacheTtlMinutes: z.number().nonnegative().optional(),
    maxRedirects: z.number().int().nonnegative().optional(),
    userAgent: z.string().optional(),
    headers: z.record(z.string(), z.string().register(sensitive)).optional(),
    readability: z.boolean().optional(),
    useTrustedEnvProxy: z.boolean().optional(),
    ssrfPolicy: SsrFPolicyConfigSchema.optional(),
  })
  .optional();

const ToolsWebSchema = z
  .strictObject({
    search: ToolsWebSearchSchema,
    fetch: ToolsWebFetchSchema,
  })
  .optional();

const ToolProfileSchema = z
  .union([z.literal("minimal"), z.literal("coding"), z.literal("messaging"), z.literal("full")])
  .optional();

function createAllowAlsoAllowConflictValidator(message: string) {
  return (value: { allow?: string[]; alsoAllow?: string[] }, ctx: z.RefinementCtx): void => {
    if (value.allow && value.allow.length > 0 && value.alsoAllow && value.alsoAllow.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    }
  };
}

const ExecModeSchema = z.enum(["deny", "allowlist", "ask", "auto", "full"]);

const ToolPolicyWithProfileSchema = ToolPolicyBaseSchema.extend({
  profile: ToolProfileSchema,
  exec: z.strictObject({ mode: ExecModeSchema.optional() }).optional(),
}).superRefine(
  createAllowAlsoAllowConflictValidator(
    "tools.byProvider policy cannot set both allow and alsoAllow in the same scope (merge alsoAllow into allow, or remove allow and use profile + alsoAllow)",
  ),
);

export const ElevatedAllowFromSchema = z
  .record(z.string(), z.array(z.union([z.string(), z.number()])))
  .optional();

const ToolExecApplyPatchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    workspaceOnly: z.boolean().optional(),
    allowModels: z.array(z.string()).optional(),
  })
  .optional();

const ToolExecSafeBinProfileSchema = z.strictObject({
  minPositional: z.number().int().nonnegative().optional(),
  maxPositional: z.number().int().nonnegative().optional(),
  allowedValueFlags: z.array(z.string()).optional(),
  deniedFlags: z.array(z.string()).optional(),
});

const ToolExecPolicyEntrySchema = z.strictObject({
  plugin: z.string().trim().min(1),
  policy: z.string().trim().min(1),
  role: z.enum(["observe", "restrict", "authorize"]),
  requireExactBinding: z.boolean().optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
});

const ToolExecBaseShape = {
  host: z.enum(["auto", "sandbox", "gateway", "node"]).optional(),
  mode: ExecModeSchema.optional(),
  security: z.enum(["deny", "allowlist", "full"]).optional(),
  ask: z.enum(["off", "on-miss", "always"]).optional(),
  node: z.string().optional(),
  allowMachines: z.array(ExecMachineAccessSchema).optional(),
  policies: z.array(ToolExecPolicyEntrySchema).optional(),
  pathPrepend: z.array(z.string()).optional(),
  safeBins: z.array(z.string()).optional(),
  strictInlineEval: z.boolean().optional(),
  commandHighlighting: z.boolean().optional(),
  grantExpiryDays: z.number().int().min(1).max(3650).optional(),
  safeBinTrustedDirs: z.array(z.string()).optional(),
  safeBinProfiles: z.record(z.string(), ToolExecSafeBinProfileSchema).optional(),
  reviewer: z
    .strictObject({
      model: AgentModelSchema.optional(),
      thinking: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
      fastMode: z.boolean().optional(),
      timeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
  backgroundMs: z.number().int().positive().optional(),
  approvalRunningNoticeMs: z.number().int().nonnegative().optional(),
  timeoutSeconds: z.number().int().positive().optional(),
  cleanupMs: z.number().int().positive().optional(),
  notifyOnExit: z.boolean().optional(),
  notifyOnExitEmptySuccess: z.boolean().optional(),
  applyPatch: ToolExecApplyPatchSchema,
} as const;

function addExecPolicyModeConflictIssue(
  value: { mode?: ExecMode; security?: ExecSecurity; ask?: ExecAsk },
  ctx: z.RefinementCtx,
): void {
  if (value.mode === undefined || (value.security === undefined && value.ask === undefined)) {
    return;
  }
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ["mode"],
    message: `mode cannot be combined with security or ask in the same exec object. Update the deploy script, template, or patch at this scope. Remove security/ask and keep mode="${value.mode}". Doctor migrates supported legacy policies to mode; run "${formatRecoveryCommand("openclaw doctor --fix")}" only when the saved file still needs migration.`,
  });
}

function addExecPoliciesValidationIssues(
  value: {
    policies?: Array<{
      plugin: string;
      policy: string;
      role: "observe" | "restrict" | "authorize";
    }>;
  },
  ctx: z.RefinementCtx,
): void {
  const policies = value.policies;
  if (!policies || policies.length === 0) {
    return;
  }
  let authorizeIndex = -1;
  const seen = new Set<string>();
  for (let index = 0; index < policies.length; index += 1) {
    const entry = policies[index];
    if (!entry) {
      continue;
    }
    const key = `${entry.plugin}\0${entry.policy}`;
    if (seen.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["policies", index, "policy"],
        message: `Duplicate process.exec policy entry "${entry.plugin}/${entry.policy}" in tools.exec.policies.`,
      });
    } else {
      seen.add(key);
    }
    if (entry.role === "authorize") {
      if (authorizeIndex !== -1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["policies", index, "role"],
          message:
            'Only one "authorize" policy may be configured in tools.exec.policies for process.exec.',
        });
      } else {
        authorizeIndex = index;
      }
    }
  }
}

const ToolExecSchema = z
  .strictObject(ToolExecBaseShape)
  .superRefine(addExecPolicyModeConflictIssue)
  .superRefine(addExecPoliciesValidationIssues);

const ToolFsSchema = z
  .strictObject({
    workspaceOnly: z.boolean().optional(),
  })
  .optional();

const ToolLoopDetectionSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
  })
  .optional();

const ToolSearchSelectorSchema = z
  .strictObject({
    source: z.enum(["openclaw", "mcp", "client"]).optional(),
    name: z.string().trim().min(1).optional(),
  })
  .refine((selector) => selector.source !== undefined || selector.name !== undefined, {
    message: "Tool Search selectors must specify source, name, or both.",
  });

const ToolSearchSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      enabled: z.boolean().optional(),
      mode: z.enum(["tools", "directory"]).optional(),
      include: z.array(ToolSearchSelectorSchema).optional(),
      exclude: z.array(ToolSearchSelectorSchema).optional(),
      searchDefaultLimit: z.number().int().positive().optional(),
      maxSearchLimit: z.number().int().positive().optional(),
    }),
  ])
  .optional();

const CodeModeSchema = z
  .union([
    z.boolean(),
    z.literal("auto"),
    z.strictObject({
      enabled: z.union([z.boolean(), z.literal("auto")]).optional(),
      executor: z.enum(["node", "quickjs"]).optional(),
      mode: z.literal("only").optional(),
      timeoutMs: z.number().int().positive().optional(),
      memoryLimitBytes: z.number().int().positive().optional(),
      maxOutputBytes: z.number().int().positive().optional(),
      maxSnapshotBytes: z.number().int().positive().optional(),
      maxPendingToolCalls: z.number().int().positive().optional(),
      snapshotTtlSeconds: z.number().int().positive().optional(),
      searchDefaultLimit: z.number().int().positive().optional(),
      maxSearchLimit: z.number().int().positive().optional(),
    }),
  ])
  .optional();

const SwarmSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      enabled: z.boolean().optional(),
      maxConcurrent: z.number().int().positive().optional(),
      maxChildrenPerGroup: z.number().int().positive().optional(),
      maxTotalPerGroup: z.number().int().positive().optional(),
      waitTimeoutSecondsMax: z.number().int().positive().optional(),
      defaultAgentId: z.string().optional(),
    }),
  ])
  .optional();

const SandboxSshSchema = z
  .strictObject({
    target: z.string().min(1).optional(),
    command: z.string().min(1).optional(),
    workspaceRoot: z.string().min(1).optional(),
    strictHostKeyChecking: z.boolean().optional(),
    updateHostKeys: z.boolean().optional(),
    identityFile: z.string().min(1).optional(),
    certificateFile: z.string().min(1).optional(),
    knownHostsFile: z.string().min(1).optional(),
    identityData: SecretInputSchema.optional().register(sensitive),
    certificateData: SecretInputSchema.optional().register(sensitive),
    knownHostsData: SecretInputSchema.optional().register(sensitive),
  })
  .optional();

export const AgentSandboxSchema = z
  .strictObject({
    mode: z.union([z.literal("off"), z.literal("non-main"), z.literal("all")]).optional(),
    backend: z.string().min(1).optional(),
    dangerous_network_mode: z.boolean().optional(),
    workspaceAccess: z.union([z.literal("none"), z.literal("ro"), z.literal("rw")]).optional(),
    sessionToolsVisibility: z.union([z.literal("spawned"), z.literal("all")]).optional(),
    scope: z.union([z.literal("session"), z.literal("agent"), z.literal("shared")]).optional(),
    workspaceRoot: z.string().optional(),
    docker: SandboxDockerSchema,
    ssh: SandboxSshSchema,
    browser: SandboxBrowserSchema,
    prune: SandboxPruneSchema,
  })
  .superRefine((data, ctx) => {
    const blockedBrowserNetworkReason = getBlockedNetworkModeReason({
      network: data.browser?.network,
      allowContainerNamespaceJoin: data.docker?.dangerouslyAllowContainerNamespaceJoin === true,
    });
    if (blockedBrowserNetworkReason === "container_namespace_join") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["browser", "network"],
        message:
          'Sandbox security: browser network mode "container:*" is blocked by default. ' +
          "Set sandbox.docker.dangerouslyAllowContainerNamespaceJoin=true only when you fully trust this runtime.",
      });
    }
  })
  .optional();

const CommonToolPolicyFields = {
  profile: ToolProfileSchema,
  ...ToolPolicyBaseSchema.shape,
  byProvider: z.record(z.string(), ToolPolicyWithProfileSchema).optional(),
  toolsBySender: ToolPolicyBySenderSchema,
};

const NestedToolPolicySchema = z.strictObject({ tools: ToolPolicySchema }).optional();

const ElevatedToolsSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    allowFrom: ElevatedAllowFromSchema,
  })
  .optional();

const OpenClawToolConfigSchema = z
  .strictObject({
    autoApproveChanges: z.boolean().optional(),
  })
  .optional();

const MessageToolConfigSchema = z
  .strictObject({
    crossContext: z
      .strictObject({
        allowWithinProvider: z.boolean().optional(),
        allowAcrossProviders: z.boolean().optional(),
        marker: z
          .strictObject({
            enabled: z.boolean().optional(),
            prefix: z.string().optional(),
            suffix: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
    actions: z
      .strictObject({
        allow: z.array(z.string()).optional(),
      })
      .optional(),
    broadcast: z
      .strictObject({
        enabled: z.boolean().optional(),
      })
      .optional(),
  })
  .optional();

const AgentToolsSchema = z
  .strictObject({
    ...CommonToolPolicyFields,
    toolSearch: z.boolean().optional(),
    codeMode: CodeModeSchema,
    swarm: SwarmSchema,
    elevated: ElevatedToolsSchema,
    exec: ToolExecSchema.optional(),
    openclaw: OpenClawToolConfigSchema,
    github: AgentGitHubToolIdentitySchema,
    fs: ToolFsSchema,
    loopDetection: ToolLoopDetectionSchema,
    agentToAgent: z
      .strictObject({
        send: z.array(z.string()).optional(),
      })
      .optional(),
    message: MessageToolConfigSchema,
    sandbox: NestedToolPolicySchema,
  })
  .superRefine(
    createAllowAlsoAllowConflictValidator(
      "agent tools cannot set both allow and alsoAllow in the same scope (merge alsoAllow into allow, or remove allow and use profile + alsoAllow)",
    ),
  )
  .optional();

const PUBLIC_CARD_IMAGE_PREFIX = "data:image/png;base64,";
const PUBLIC_CARD_IMAGE_BYTES = 256 * 1024;
const PUBLIC_CARD_IMAGE_CHARS =
  PUBLIC_CARD_IMAGE_PREFIX.length + Math.ceil(PUBLIC_CARD_IMAGE_BYTES / 3) * 4;
const PublicCardImageSchema = z
  .string()
  .max(PUBLIC_CARD_IMAGE_CHARS)
  .refine((value) => {
    if (!value.startsWith(PUBLIC_CARD_IMAGE_PREFIX) || value.length > PUBLIC_CARD_IMAGE_CHARS) {
      return false;
    }
    const encoded = value.slice(PUBLIC_CARD_IMAGE_PREFIX.length);
    const image = Buffer.from(encoded, "base64");
    if (
      image.length < 45 ||
      image.length > PUBLIC_CARD_IMAGE_BYTES ||
      image.toString("hex", image.length - 12) !== "0000000049454e44ae426082" ||
      image.toString("base64") !== encoded ||
      image.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452"
    ) {
      return false;
    }
    const width = image.readUInt32BE(16);
    const height = image.readUInt32BE(20);
    return width > 0 && height > 0 && width <= 2048 && height <= 2048;
  }, "Use a base64 PNG data URI up to 256 KiB and 2048 pixels per side.");

export const AgentEntrySchema = AgentEntryBaseSchema.extend({
  nativeRuntimeConsent: z.array(z.string().trim().min(1)).optional(),
  memory: z
    .strictObject({
      search: MemorySearchSchema,
    })
    .optional(),
  humanDelay: HumanDelaySchema.optional(),
  typingMode: TypingModeSchema.optional(),
  tts: AgentTtsConfigSchema,
  skillsLimits: AgentSkillsLimitsSchema,
  contextLimits: AgentContextLimitsSchema,
  identity: IdentitySchema,
  publicCard: z
    .strictObject({
      backgroundColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
      artwork: PublicCardImageSchema.optional(),
    })
    .optional(),
  groupChat: GroupChatSchema.unwrap()
    .omit({ visibleReplies: true, providerErrorDetails: true })
    .optional(),
  sandbox: AgentSandboxSchema,
  tools: AgentToolsSchema,
}).strict();

const GatewayToolPolicyNameSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]*$/, "Use a concrete tool or action identity")
  .refine((value) => !value.toLowerCase().startsWith("group:"), "Tool groups are not permitted");

const GatewayToolPolicySchema = z.strictObject({
  allow: z.array(GatewayToolPolicyNameSchema),
  actions: z.record(GatewayToolPolicyNameSchema, z.array(GatewayToolPolicyNameSchema)).optional(),
  automations: z
    .strictObject({
      scope: z.literal("caller").optional(),
      allowCommandJobs: z.boolean().optional(),
    })
    .optional(),
});

const ToolsObjectSchema = z
  .strictObject({
    ...CommonToolPolicyFields,
    gatewayPolicy: GatewayToolPolicySchema.optional(),
    web: ToolsWebSchema,
    github: GitHubToolIdentitySchema,
    media: ToolsMediaSchema,
    links: ToolsLinksSchema,
    sessions: z
      .strictObject({
        visibility: z.enum(["self", "tree", "agent", "all"]).optional(),
        allowThreadTargets: z.boolean().optional(),
      })
      .optional(),
    loopDetection: ToolLoopDetectionSchema,
    toolSearch: ToolSearchSchema,
    codeMode: CodeModeSchema,
    swarm: SwarmSchema,
    message: MessageToolConfigSchema,
    agentToAgent: z
      .strictObject({
        enabled: z.boolean().optional(),
        allow: z.array(z.string()).optional(),
      })
      .optional(),
    elevated: ElevatedToolsSchema,
    exec: ToolExecSchema.optional(),
    openclaw: OpenClawToolConfigSchema,
    fs: ToolFsSchema,
    subagents: NestedToolPolicySchema,
    sandbox: NestedToolPolicySchema,
    sessions_spawn: z
      .strictObject({
        attachments: z
          .strictObject({
            enabled: z.boolean().optional(),
            maxTotalBytes: z.number().optional(),
            maxFiles: z.number().optional(),
            maxFileBytes: z.number().optional(),
            retainOnSessionKeep: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
    updatePlan: z.boolean().optional(),
  })
  .superRefine(
    createAllowAlsoAllowConflictValidator(
      "tools cannot set both allow and alsoAllow in the same scope (merge alsoAllow into allow, or remove allow and use profile + alsoAllow)",
    ),
  );

export type OptionalToolsSchema = z.ZodOptional<typeof ToolsObjectSchema>;
export const ToolsSchema: OptionalToolsSchema = ToolsObjectSchema.optional();
