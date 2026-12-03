import nodePath from "node:path";
import { isRecord as isPlainRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { z } from "zod";
import { getBlockedNetworkModeReason } from "../agents/sandbox/network-mode.js";
import {
  resolveExactExecModeFromPolicy,
  type ExecAsk,
  type ExecSecurity,
} from "../infra/exec-approvals-core.js";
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
    /** Default max chars returned by memory_get before truncation metadata/notice (default: 12000). */
    memoryGetMaxChars: z.number().int().min(1).max(250_000).optional(),
    /** Max chars retained from post-compaction AGENTS.md context injection (default: 1800). */
    postCompactionMaxChars: z.number().int().min(1).max(50_000).optional(),
  })
  .optional();

const AgentSkillsLimitsSchema = z
  .strictObject({
    maxSkillsPromptChars: z.number().int().min(0).optional(),
  })
  .optional();

const ToolPolicyBaseSchema = z.strictObject({
  /** Exact tool names allowed in this policy scope. */
  allow: z.array(z.string()).optional(),
  /** Additional allowlist entries merged into the inherited policy. */
  alsoAllow: z.array(z.string()).optional(),
  /** Exact tool names denied after allow expansion; deny wins. */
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
    /** Enable web fetch tool (default: true). */
    enabled: z.boolean().optional(),
    /** Web fetch fallback provider id. */
    provider: z.string().optional(),
    maxChars: z.number().int().positive().optional(),
    /** Hard cap for maxChars (tool or config), defaults to 20000. */
    maxCharsCap: z.number().int().positive().optional(),
    /** Max download size before truncation, defaults to 750000 bytes. */
    maxResponseBytes: z.number().int().positive().optional(),
    timeoutSeconds: z.number().int().positive().optional(),
    cacheTtlMinutes: z.number().nonnegative().optional(),
    /** Maximum number of redirects to follow (default: 3). */
    maxRedirects: z.number().int().nonnegative().optional(),
    /** Override User-Agent header for fetch requests. */
    userAgent: z.string().optional(),
    // Values are registered sensitive so exposed config redacts them. Names are
    // validated at request time rather than here, because a fail-closed config
    // error over one header typo would disable the whole surface.
    /**
     * Extra request headers sent with direct web_fetch requests. Every value is
     * treated as sensitive in exposed config. Entries a request cannot carry are
     * dropped with a warning at request time.
     */
    headers: z.record(z.string(), z.string().register(sensitive)).optional(),
    /** Use Readability to extract main content (default: true). */
    readability: z.boolean().optional(),
    /** Route web_fetch through a trusted HTTP(S) env proxy and let the proxy resolve DNS. Enable only when that proxy enforces outbound policy. */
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
  /** Exec ceiling for turns on this provider/model; it can tighten, never loosen. */
  exec: z.strictObject({ mode: ExecModeSchema.optional() }).optional(),
}).superRefine(
  createAllowAlsoAllowConflictValidator(
    "tools.byProvider policy cannot set both allow and alsoAllow in the same scope (merge alsoAllow into allow, or remove allow and use profile + alsoAllow)",
  ),
);

// Provider docking: allowlists keyed by provider id (no schema updates when adding providers).
export const ElevatedAllowFromSchema = z
  .record(z.string(), z.array(z.union([z.string(), z.number()])))
  .optional();

const ToolExecApplyPatchSchema = z
  .strictObject({
    /** Enable apply_patch for OpenAI models (default: true; set false to disable). */
    enabled: z.boolean().optional(),
    /**
     * Restrict apply_patch paths to the workspace directory.
     * Default: false on the host; explicit containment and required roots still apply.
     */
    workspaceOnly: z.boolean().optional(),
    /**
     * Optional allowlist of model ids that can use apply_patch.
     * Accepts either raw ids (e.g. "gpt-5.4") or full ids (e.g. "openai/gpt-5.4").
     */
    allowModels: z.array(z.string()).optional(),
  })
  .optional();

const ToolExecSafeBinProfileSchema = z.strictObject({
  minPositional: z.number().int().nonnegative().optional(),
  maxPositional: z.number().int().nonnegative().optional(),
  allowedValueFlags: z.array(z.string()).optional(),
  deniedFlags: z.array(z.string()).optional(),
});

const ToolExecBaseShape = {
  /** Exec host routing (default: auto). */
  host: z.enum(["auto", "sandbox", "gateway", "node"]).optional(),
  /** Normalized exec policy mode. Prefer this over raw security/ask knobs. */
  mode: ExecModeSchema.optional(),
  /** Legacy exec security mode retained when no canonical mode can preserve policy. */
  security: z.enum(["deny", "allowlist", "full"]).optional(),
  /** Legacy exec ask mode retained when no canonical mode can preserve policy. */
  ask: z.enum(["off", "on-miss", "always"]).optional(),
  /** Default node binding for exec.host=node (node id/name). */
  node: z.string().optional(),
  /** Directories to prepend to PATH when running exec (gateway/sandbox). */
  pathPrepend: z.array(z.string()).optional(),
  /** Safe stdin-only binaries that can run without allowlist entries. */
  safeBins: z.array(z.string()).optional(),
  /**
   * Require explicit approval for interpreter inline-eval forms (`python -c`, `node -e`, etc.).
   * Prevents silent allowlist reuse and allow-always persistence for those forms.
   */
  strictInlineEval: z.boolean().optional(),
  /** Render parser-derived command highlights in exec approval prompts (default: false). */
  commandHighlighting: z.boolean().optional(),
  /**
   * Default lifetime, in days, stamped onto standing grants minted by
   * allow-always on automation approvals. Unset means grants live until
   * revoked or the owning job changes. Terms freeze at mint; changing this
   * affects only future grants.
   */
  grantExpiryDays: z.number().int().min(1).max(3650).optional(),
  /** Extra explicit directories trusted for safeBins path checks (never derived from PATH). */
  safeBinTrustedDirs: z.array(z.string()).optional(),
  safeBinProfiles: z.record(z.string(), ToolExecSafeBinProfileSchema).optional(),
  /** Model-backed reviewer used by tools.exec.mode=auto before falling back to human approval. */
  reviewer: z
    .strictObject({
      /** Optional reviewer model override (provider/model or agent model config). */
      model: AgentModelSchema.optional(),
      thinking: z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
      /** Optional Fast processing for supported provider requests. */
      fastMode: z.boolean().optional(),
      /** Reviewer timeout in milliseconds (default: 30000). */
      timeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
  /** Default time (ms) before an exec command auto-backgrounds. */
  backgroundMs: z.number().int().positive().optional(),
  // The documented global setting and per-agent override share one strict contract.
  /** Emit a running notice (ms) when approval-backed exec runs long (default: 10000, 0 = off). */
  approvalRunningNoticeMs: z.number().int().nonnegative().optional(),
  /** Default timeout (seconds) before auto-killing exec commands. */
  timeoutSeconds: z.number().int().positive().optional(),
  /** How long to keep finished sessions in memory (ms). */
  cleanupMs: z.number().int().positive().optional(),
  /** Emit a system event and heartbeat when a backgrounded exec exits. */
  notifyOnExit: z.boolean().optional(),
  /**
   * Also wake the session when a backgrounded exec succeeds with no output.
   * Default true, so every exit of a wake-armed command reports back.
   */
  notifyOnExitEmptySuccess: z.boolean().optional(),
  applyPatch: ToolExecApplyPatchSchema,
} as const;

function addExecPolicyModeConflictIssue(
  value: { mode?: unknown; security?: ExecSecurity; ask?: ExecAsk },
  ctx: z.RefinementCtx,
): void {
  if (value.mode === undefined || (value.security === undefined && value.ask === undefined)) {
    return;
  }
  // The issue path identifies root or agent scope; repair that same object without
  // inferring missing policy values or using the lossy display-mode projection.
  const exactMode =
    value.security !== undefined && value.ask !== undefined
      ? resolveExactExecModeFromPolicy({ security: value.security, ask: value.ask })
      : null;
  const repair = exactMode
    ? `Replace security/ask with mode="${exactMode}" (the equivalent of security="${value.security}" + ask="${value.ask}").`
    : value.security !== undefined && value.ask !== undefined
      ? "This security/ask pair has no exact mode equivalent. To keep this policy, retain both legacy fields and remove mode."
      : "The legacy policy is incomplete. Choose the intended security and ask values before converting; no mode equivalent can be inferred.";
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ["mode"],
    message: `mode cannot be combined with security or ask in the same exec object. Update the deploy script, template, or patch at this scope. ${repair} Doctor migrates supported legacy policies to mode; run "openclaw doctor --fix" only when the saved file still needs migration.`,
  });
}

const ToolExecSchema = z
  .strictObject(ToolExecBaseShape)
  .superRefine(addExecPolicyModeConflictIssue)
  .optional();

const ToolFsSchema = z
  .strictObject({
    /**
     * Restrict filesystem tools (read/write/edit/apply_patch) to the agent workspace directory.
     * Default: false (unrestricted, matches legacy behavior).
     */
    workspaceOnly: z.boolean().optional(),
  })
  .optional();

const WINDOWS_ABS_PATH_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH_PATTERN = /^\\\\[^\\]+\\[^\\]+/;
const PATH_SCOPE_GLOB_PATTERN = /[*?[\]{}]/;

/**
 * Path entries name literal locations. Windows forms are accepted explicitly because config files
 * are authored on other operating systems; globbing is refused so a rule cannot silently narrow.
 */
function isLiteralScopePath(value: string): boolean {
  return (
    nodePath.isAbsolute(value) ||
    WINDOWS_ABS_PATH_PATTERN.test(value) ||
    WINDOWS_UNC_PATH_PATTERN.test(value) ||
    value === "~" ||
    value.startsWith("~/")
  );
}

const ToolPathScopeEntrySchema = z.strictObject({
  /** Literal absolute or `~`-prefixed path covered by this rule, including its subtree. */
  path: z
    .string()
    .trim()
    .min(1, "pathScopes entry path must not be empty.")
    .refine(isLiteralScopePath, "pathScopes entry path must be absolute or start with '~/'.")
    .refine(
      (value) => !PATH_SCOPE_GLOB_PATTERN.test(value),
      "pathScopes entry path must be literal; glob characters are not supported.",
    ),
  /**
   * `deny` refuses access and leaves the path discoverable; `deny+conceal` also removes it from
   * listings. Default: `deny+conceal`.
   */
  mode: z.enum(["deny", "deny+conceal"]).optional(),
});

const ToolPathScopesByModelSchema = z.record(
  z.string(),
  z.strictObject({
    // The worker tool surface caps the same list at 256 entries; rejecting it here keeps a config
    // that the gateway accepts from breaking a worker turn later.
    entries: z.array(ToolPathScopeEntrySchema).max(256).optional(),
  }),
);

const ToolPathScopesSchema = z
  .strictObject({
    /**
     * Keep exec/process available while path rules are active. Default: false, because command text
     * is not path-checked and an open shell defeats the concealment promise.
     */
    allowExecWithEntries: z.boolean().optional(),
    /** Path rules keyed by provider id or "provider/model". */
    byModel: ToolPathScopesByModelSchema.optional(),
  })
  .optional();

const ToolLoopDetectionSchema = z
  .strictObject({
    /** Enable the tool repeat guard (default: true). */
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
      /** Enable compact search/call cataloging for large tool sets. */
      enabled: z.boolean().optional(),
      /** Exposed model surface. "tools" exposes structured search/describe/call tools; "directory" keeps a bounded directory plus selected schemas visible while deferring the rest behind search/describe/call. */
      mode: z.enum(["tools", "directory"]).optional(),
      /** Presentation only: omitted includes all eligible tools; [] includes none. */
      include: z.array(ToolSearchSelectorSchema).optional(),
      /** Matching tools remain directly visible. Exclusion wins over inclusion. */
      exclude: z.array(ToolSearchSelectorSchema).optional(),
      /** Default search result count when the model omits a limit. Runtime clamps to maxSearchLimit. */
      searchDefaultLimit: z.number().int().positive().optional(),
      /** Maximum search result count. Runtime clamps to 1..50. */
      maxSearchLimit: z.number().int().positive().optional(),
    }),
  ])
  .optional();

const CodeModeSchema = z
  .union([
    z.boolean(),
    z.literal("auto"),
    z.strictObject({
      /** Explicit object-form activation. Omitted stays off; "auto" engages catalog-preferred models. A completely absent global codeMode setting defaults separately to auto. */
      enabled: z.union([z.boolean(), z.literal("auto")]).optional(),
      /** Executor. Node is the default; QuickJS provides a separate WASM guest. */
      executor: z.enum(["node", "quickjs"]).optional(),
      /** Model-facing mode. Only "only" is supported: expose exec/wait and hide normal tools. */
      mode: z.literal("only").optional(),
      /** Wall-clock limit in milliseconds for one exec or wait call. */
      timeoutMs: z.number().int().positive().optional(),
      /** QuickJS guest heap limit or best-effort Node worker V8 heap budget in bytes; excludes external buffers and process RSS. */
      memoryLimitBytes: z.number().int().positive().optional(),
      /** Maximum serialized output bytes. */
      maxOutputBytes: z.number().int().positive().optional(),
      /** Maximum serialized snapshot bytes. */
      maxSnapshotBytes: z.number().int().positive().optional(),
      /** Maximum concurrent nested tool calls. */
      maxPendingToolCalls: z.number().int().positive().optional(),
      /** Retention for suspended snapshots. */
      snapshotTtlSeconds: z.number().int().positive().optional(),
      /** Default search result count for catalog.search. */
      searchDefaultLimit: z.number().int().positive().optional(),
      /** Maximum search result count for catalog.search. */
      maxSearchLimit: z.number().int().positive().optional(),
    }),
  ])
  .optional();

const SwarmSchema = z
  .union([
    z.boolean(),
    z.strictObject({
      /** Enable collector-mode subagents and agents_wait. Default: true. */
      enabled: z.boolean().optional(),
      /** Maximum concurrently running collector children per swarm group. */
      maxConcurrent: z.number().int().positive().optional(),
      /** Maximum live collector children per swarm group. */
      maxChildrenPerGroup: z.number().int().positive().optional(),
      /** Maximum lifetime collector spawns per swarm group. */
      maxTotalPerGroup: z.number().int().positive().optional(),
      waitTimeoutSecondsMax: z.number().int().positive().optional(),
      /** Default child agent id when sessions_spawn omits agentId. */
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
  /** Base tool profile applied before allow/deny lists. */
  profile: ToolProfileSchema,
  ...ToolPolicyBaseSchema.shape,
  /** Optional tool policy overrides keyed by provider id or "provider/model". */
  byProvider: z.record(z.string(), ToolPolicyWithProfileSchema).optional(),
  /** Per-sender tool policy overrides keyed by sender identity. */
  toolsBySender: ToolPolicyBySenderSchema,
};

const NestedToolPolicySchema = z.strictObject({ tools: ToolPolicySchema }).optional();

const ElevatedToolsSchema = z
  .strictObject({
    /** Enable or disable elevated mode (default: true). */
    enabled: z.boolean().optional(),
    /** Approved senders for /elevated (per-provider allowlists). */
    allowFrom: ElevatedAllowFromSchema,
  })
  .optional();

const OpenClawToolConfigSchema = z
  .strictObject({
    /** Standing delegated administration grant; false requires exact human approval. */
    autoApproveChanges: z.boolean().optional(),
  })
  .optional();

const MessageToolConfigSchema = z
  .strictObject({
    crossContext: z
      .strictObject({
        /** Allow sends to other channels within the same provider (default: true). */
        allowWithinProvider: z.boolean().optional(),
        /** Allow sends across different providers (default: true). */
        allowAcrossProviders: z.boolean().optional(),
        marker: z
          .strictObject({
            /** Enable origin markers for cross-context sends (default: true). */
            enabled: z.boolean().optional(),
            /** Text prefix template, supports {channel}. */
            prefix: z.string().optional(),
            /** Text suffix template, supports {channel}. */
            suffix: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
    actions: z
      .strictObject({
        /** Message action names exposed and accepted by the message tool. */
        allow: z.array(z.string()).optional(),
      })
      .optional(),
    broadcast: z
      .strictObject({
        /** Enable broadcast action (default: true). */
        enabled: z.boolean().optional(),
      })
      .optional(),
  })
  .optional();

const AgentToolsSchema = z
  .strictObject({
    ...CommonToolPolicyFields,
    /** Per-agent code mode override; merges over the top-level tools.codeMode config. */
    codeMode: CodeModeSchema,
    /** Per-agent swarm override; merges over the top-level tools.swarm config. */
    swarm: SwarmSchema,
    /** Per-agent elevated exec gate (can only further restrict global tools.elevated). */
    elevated: ElevatedToolsSchema,
    exec: ToolExecSchema,
    openclaw: OpenClawToolConfigSchema,
    /** Complete per-agent GitHub CLI identity and Git author override. */
    github: AgentGitHubToolIdentitySchema,
    /** Filesystem tool path guards. */
    fs: ToolFsSchema,
    /** Per-agent path visibility rules; unions with the global tools.pathScopes block. */
    pathScopes: ToolPathScopesSchema,
    loopDetection: ToolLoopDetectionSchema,
    /** Explicit outbound destinations; does not grant session reads or bypass global/sandbox policy. */
    agentToAgent: z
      .strictObject({
        /** Agent ids or * globs for sessions_send. Omitted inherits visibility; [] denies cross-agent sends. */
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
  groupChat: GroupChatSchema.unwrap().omit({ visibleReplies: true }).optional(),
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
  /** Required ceiling on model-visible Gateway tools. Empty means no tools. */
  allow: z.array(GatewayToolPolicyNameSchema),
  /** Action-bearing tools require an explicit list, including tools with a default action. */
  actions: z.record(GatewayToolPolicyNameSchema, z.array(GatewayToolPolicyNameSchema)).optional(),
  automations: z
    .strictObject({
      /** Model calls keep ordinary caller scope, even in administrator-started turns. */
      scope: z.literal("caller").optional(),
      /** Restricts model calls; direct human automation administration is unchanged. */
      allowCommandJobs: z.boolean().optional(),
    })
    .optional(),
});

const ToolsObjectSchema = z
  .strictObject({
    ...CommonToolPolicyFields,
    gatewayPolicy: GatewayToolPolicySchema.optional(),
    web: ToolsWebSchema,
    /** Managed local GitHub CLI identity and Git author; never overrides Git transport. */
    github: GitHubToolIdentitySchema,
    media: ToolsMediaSchema,
    links: ToolsLinksSchema,
    /**
     * Session tool visibility controls which sessions can be targeted by session tools
     * (sessions_list, sessions_history, sessions_search, sessions_send, session_status).
     *
     * Default: "all" (all sessions on the Gateway, with cross-agent access scoped by agentToAgent).
     */
    sessions: z
      .strictObject({
        /**
         * - "self": only the current session
         * - "tree": current session + sessions spawned by this session
         * - "agent": any session belonging to the current agent id (can include other users)
         * - "all": any session (default; cross-agent access is governed by tools.agentToAgent)
         */
        visibility: z.enum(["self", "tree", "agent", "all"]).optional(),
        /** Allow sessions_send to target thread/topic sessions (default: false). */
        allowThreadTargets: z.boolean().optional(),
      })
      .optional(),
    loopDetection: ToolLoopDetectionSchema,
    /** Compact large OpenClaw, MCP, and client tool catalogs behind search/call tools. */
    toolSearch: ToolSearchSchema,
    /** Global Code Mode defaults and limits; agent/model settings can override activation. */
    codeMode: CodeModeSchema,
    /** Collector-mode subagents and wait controls. */
    swarm: SwarmSchema,
    message: MessageToolConfigSchema,
    agentToAgent: z
      .strictObject({
        /** Default: true. False blocks ordinary cross-agent session tool access; requester-owned native subagent and ACP child sessions remain reachable under tree/all visibility. */
        enabled: z.boolean().optional(),
        /**
         * Agent ids or `*` glob patterns; the requesting and target agent must both match.
         * Omitted or empty counts as unset: every agent pair is allowed by default; blank entries deny.
         */
        allow: z.array(z.string()).optional(),
      })
      .optional(),
    /** Elevated exec permissions for the host machine. */
    elevated: ElevatedToolsSchema,
    exec: ToolExecSchema,
    openclaw: OpenClawToolConfigSchema,
    fs: ToolFsSchema,
    /** Per-agent path visibility rules; unions with the global tools.pathScopes block. */
    pathScopes: ToolPathScopesSchema,
    /** Sub-agent tool policy defaults (deny wins; progress_card is always denied). */
    subagents: NestedToolPolicySchema,
    /** Sandbox tool policy defaults (deny wins). */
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
    /** Unified progress_card status tool for parent sessions; enabled by default. False opts out. */
    updatePlan: z.boolean().optional(),
  })
  .superRefine(
    createAllowAlsoAllowConflictValidator(
      "tools cannot set both allow and alsoAllow in the same scope (merge alsoAllow into allow, or remove allow and use profile + alsoAllow)",
    ),
  );

// Keep the root config declaration pointing at this schema instead of inlining its entire shape.
export type OptionalToolsSchema = z.ZodOptional<typeof ToolsObjectSchema>;
export const ToolsSchema: OptionalToolsSchema = ToolsObjectSchema.optional();
