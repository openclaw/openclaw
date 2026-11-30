import { createHmac, randomBytes } from "node:crypto";
import type { ClaudeAgentSdkCliBackendOptions } from "openclaw/plugin-sdk/claude-agent-sdk-runtime";
import type {
  CliBackendExecuteContext,
  CliBackendPlugin,
  CliBackendPreparedExecution,
} from "openclaw/plugin-sdk/cli-backend";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CLAUDE_CLI_BACKEND_ID,
  CLAUDE_CLI_COMMAND,
  CLAUDE_CLI_DEFAULT_MODEL_REF,
  CLAUDE_CLI_CLEAR_ENV,
  CLAUDE_CLI_MODEL_ALIASES,
  CLAUDE_CLI_SESSION_ID_FIELDS,
} from "./cli-constants.js";
import {
  classifyClaudeCliErrorCode,
  parseClaudeCliJsonlEvent,
  parseClaudeCliJsonlLifecycleEvent,
} from "./cli-output.js";
import {
  normalizeClaudeBackendConfig,
  resolveClaudeCliAutoCompactEnv,
  resolveClaudeCliExecutionArgs,
  resolveClaudeCliThinkingEnv,
} from "./cli-shared.js";
import { appendClaudeCliToolNamingGuidance } from "./cli-tool-naming.js";

export type { ClaudeAgentSdkCliBackendOptions } from "openclaw/plugin-sdk/claude-agent-sdk-runtime";

type ClaudeCliAuthCredential =
  | { type: "oauth"; access: string; expires: number }
  | { type: "token"; token: string }
  | { type: "api_key"; key: string }
  | { type: string };

type ClaudeCliPreparedExecution = CliBackendPreparedExecution & {
  isolatedCompletionEnforced?: true;
  secretInput?: {
    fd: 3;
    fingerprint: string;
    createData: () => Buffer;
    envName?: "ANTHROPIC_AUTH_TOKEN";
  };
};

const CLAUDE_CLI_CREDENTIAL_FINGERPRINT_KEY = randomBytes(32);
const CLAUDE_CLI_DEFAULT_ARGS = [
  "-p",
  "--output-format",
  "stream-json",
  "--include-partial-messages",
  "--verbose",
  "--setting-sources",
  "user",
  "--allowedTools",
  "mcp__openclaw__*",
  "--disallowedTools",
  "ScheduleWakeup,CronCreate,CronList,Bash(run_in_background:true),Monitor",
] as const;

// Only equivalent bare tools confer general capabilities; Glob and notebook-cell
// edits do not. Bash is foreground-only at launch, so it never grants `process`.
const CLAUDE_NATIVE_TOOL_CAPABILITIES: Readonly<Record<string, string>> = {
  read: "read",
  grep: "read",
  write: "write",
  edit: "edit",
  bash: "exec",
  webfetch: "web_fetch",
  websearch: "web_search",
  askuserquestion: "ask_user",
};

function projectClaudeNativeToolAuthority(nativeTools: readonly string[]): readonly string[] {
  const selected = new Set(nativeTools.map((name) => name.trim().toLowerCase()));
  // Mapping order keeps persisted caps deterministic across native initialization events.
  return [
    ...new Set(
      Object.entries(CLAUDE_NATIVE_TOOL_CAPABILITIES)
        .filter(([name]) => selected.has(name))
        .map(([, capability]) => capability),
    ),
  ];
}

// Agent and Workflow descendants inherit the parent's tool list, so they confer no
// capability of their own. WebSearch runs on Anthropic's servers and confers web_search,
// which core keeps only while the turn's OpenClaw policy allows it and no configured
// OpenClaw search provider already serves it. Order is canonical:
// equivalent selections launch one argv.
const CLAUDE_MANAGED_NATIVE_TOOLS = ["Agent", "Workflow", "WebSearch"] as const;
// Used when the operator sets no `default` list; an explicit list (even []) replaces it.
const CLAUDE_DEFAULT_MANAGED_NATIVE_TOOLS: readonly string[] = ["WebSearch"];

/** Operator selection under `plugins.entries.anthropic.config.managedNativeTools`. */
function resolveClaudeManagedNativeTools(
  ctx: Parameters<NonNullable<CliBackendPlugin["resolveManagedNativeTools"]>>[0],
): readonly string[] {
  const pluginConfig = ctx.config?.plugins?.entries?.anthropic?.config;
  const configured = isRecord(pluginConfig) ? pluginConfig.managedNativeTools : undefined;
  const selection = isRecord(configured) ? configured : {};
  const agents = isRecord(selection.agents) ? selection.agents : undefined;
  const selected = Object.hasOwn(agents ?? {}, ctx.agentId)
    ? agents?.[ctx.agentId]
    : Object.hasOwn(selection, "default")
      ? selection.default
      : CLAUDE_DEFAULT_MANAGED_NATIVE_TOOLS;
  return Array.isArray(selected)
    ? CLAUDE_MANAGED_NATIVE_TOOLS.filter((name) => selected.includes(name))
    : [];
}

function createClaudeCliAuthInput(params: {
  envName: "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR" | "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR";
  value: string;
}): ClaudeCliPreparedExecution | undefined {
  const trimmed = params.value.trim();
  if (!trimmed) {
    return undefined;
  }
  const source = Buffer.from(trimmed, "utf8");
  let destroyed = false;
  return {
    env: { [params.envName]: "3" },
    clearEnv: [...CLAUDE_CLI_CLEAR_ENV],
    secretInput: {
      fd: 3,
      fingerprint: createHmac("sha256", CLAUDE_CLI_CREDENTIAL_FINGERPRINT_KEY)
        .update(source)
        .digest("hex"),
      createData: () => {
        if (destroyed) {
          throw new Error("Claude CLI credential input is no longer available");
        }
        return Buffer.from(source);
      },
    },
    cleanup: async () => {
      destroyed = true;
      source.fill(0);
    },
  };
}

function createClaudeCliAuthTokenInput(value: string): ClaudeCliPreparedExecution | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  // Z.AI's documented Claude Code contract is specifically ANTHROPIC_AUTH_TOKEN.
  // Claude's private OAuth descriptor selects Anthropic OAuth semantics instead
  // and Z.AI rejects that request even when the underlying token is valid.
  const source = Buffer.from(trimmed, "utf8");
  let disposed = false;
  return {
    clearEnv: [...CLAUDE_CLI_CLEAR_ENV],
    secretInput: {
      fd: 3,
      envName: "ANTHROPIC_AUTH_TOKEN",
      fingerprint: createHmac("sha256", CLAUDE_CLI_CREDENTIAL_FINGERPRINT_KEY)
        .update(source)
        .digest("hex"),
      createData: () => {
        if (disposed) {
          throw new Error("Claude CLI auth input is no longer available.");
        }
        return Buffer.from(source);
      },
    },
    cleanup: async () => {
      disposed = true;
      source.fill(0);
    },
  };
}

function resolveClaudeCliAuthInput(
  credential: ClaudeCliAuthCredential | undefined,
  isOAuthToken: (value: string) => boolean,
  options: { apiKeyAsAuthToken?: boolean } = {},
): ClaudeCliPreparedExecution | undefined {
  // Forwarded OAuth here is OpenClaw-managed material (its refresh path is
  // OpenClaw-owned). Native `claude` logins are never forwarded; the current
  // Claude process reads its own config directory. An expired token here is
  // therefore OpenClaw-managed state that must fail loudly.
  if (credential?.type === "oauth" && "access" in credential) {
    const expires = "expires" in credential ? credential.expires : undefined;
    if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= Date.now()) {
      throw new Error(
        "Selected Claude CLI OAuth credential is expired or invalid. Re-authenticate the selected profile and retry. OpenClaw did not start the run.",
      );
    }
    if (typeof credential.access !== "string") {
      return undefined;
    }
    return createClaudeCliAuthInput({
      envName: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      value: credential.access,
    });
  }
  if (
    credential?.type === "token" &&
    "token" in credential &&
    typeof credential.token === "string"
  ) {
    return createClaudeCliAuthInput({
      envName: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      value: credential.token,
    });
  }
  if (credential?.type === "api_key" && "key" in credential && typeof credential.key === "string") {
    if (options.apiKeyAsAuthToken) {
      return createClaudeCliAuthTokenInput(credential.key);
    }
    // Claude Code rejects an OAuth token on its API-key descriptor ("Invalid API key").
    // Older imports stored subscription tokens as api_key profiles; send them the way
    // the Anthropic HTTP route already does, by the credential's own shape.
    return createClaudeCliAuthInput({
      envName: isOAuthToken(credential.key)
        ? "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"
        : "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      value: credential.key,
    });
  }
  return undefined;
}

/**
 * Build a Claude Agent SDK CLI backend for an Anthropic-protocol provider.
 *
 * The execution bridge remains deliberately shared: it owns host-mediated
 * native-tool permissions, AskUserQuestion mediation, warm sessions, and
 * protected descriptor-based credential delivery.
 */
export function buildClaudeAgentSdkCliBackend(
  options: ClaudeAgentSdkCliBackendOptions = {},
): CliBackendPlugin {
  return {
    id: options.backendId ?? CLAUDE_CLI_BACKEND_ID,
    modelProvider: options.modelProvider ?? "anthropic",
    liveTest: {
      defaultModelRef: options.defaultModelRef ?? CLAUDE_CLI_DEFAULT_MODEL_REF,
      defaultImageProbe: true,
      defaultMcpProbe: true,
      docker: {
        npmPackage: "@anthropic-ai/claude-code",
        binaryName: "claude",
      },
    },
    // Current native builds are self-contained; script distributions keep the
    // complete inference implementation in this published package tree.
    runtimeArtifact: {
      kind: "bundled-package-tree",
      packageName: "@anthropic-ai/claude-code",
      entrypoint: "command",
      nativeExecutableNames: ["claude", "claude.exe"],
    },
    bundleMcp: true,
    bundleMcpMode: "claude-config-file",
    nativeToolMode: "selectable",
    hostOwnedTools: ["exec", "process"],
    toolAvailabilityEnforcement: "execution-args",
    transformSystemPrompt: ({ systemPrompt, openClawMcpToolNames }) =>
      appendClaudeCliToolNamingGuidance(systemPrompt, openClawMcpToolNames),
    projectNativeToolAuthority: projectClaudeNativeToolAuthority,
    resolveManagedNativeTools: resolveClaudeManagedNativeTools,
    nativeToolSearch: "ToolSearch",
    sideQuestionToolMode: "disabled",
    ownsNativeCompaction: true,
    manualCompaction: {
      buildPrompt: (customInstructions) => {
        const instructions = customInstructions?.trim();
        return instructions ? `/compact ${instructions}` : "/compact";
      },
      input: "arg",
      // Live turns send OpenClaw's prompt as Claude Code's replacement system prompt;
      // the resumed compaction process must too, or its prefix misses their cache.
      systemPromptFileArg: "--system-prompt-file",
      validateOutput: (rawOutput) => {
        for (const line of rawOutput.split("\n")) {
          try {
            const event = JSON.parse(line) as {
              compact_result?: unknown;
              type?: unknown;
              subtype?: unknown;
            };
            // Claude Code 2.0.76, 2.1.225, and 2.1.226 emit these terminal
            // records; system/status with status=compacting is progress only.
            if (
              event.compact_result === "success" ||
              (event.type === "system" && event.subtype === "compact_boundary")
            ) {
              return { ok: true };
            }
          } catch {
            // Ignore non-JSON process noise; the positive acknowledgement is authoritative.
          }
        }
        return {
          ok: false,
          reason: "Claude CLI did not confirm that native compaction ran.",
        };
      },
    },
    // Anthropic routes direct anthropic-messages calls on subscription OAuth
    // tokens to metered extra-usage billing (or rejects them without balance);
    // opted-in embedded runs on subscription credentials execute through this
    // backend on plan limits instead.
    subscriptionAuthDispatch: options.subscriptionAuthDispatch ?? true,
    config: {
      command: CLAUDE_CLI_COMMAND,
      args: [...CLAUDE_CLI_DEFAULT_ARGS],
      resumeArgs: [...CLAUDE_CLI_DEFAULT_ARGS, "--resume", "{sessionId}"],
      forkArg: "--fork-session",
      // Claude Code 2.1.209+ exposes this hidden print-mode flag, and stream-json
      // emits the matching transcript UUID on assistant records.
      resumeAtArg: "--resume-session-at",
      output: "jsonl",
      jsonlDialect: "claude-stream-json",
      liveSession: "claude-stdio",
      input: "stdin",
      modelArg: "--model",
      modelAliases: options.modelAliases ?? CLAUDE_CLI_MODEL_ALIASES,
      imageArg: "@",
      imagePathScope: "workspace",
      sessionArgs: ["--session-id", "{sessionId}"],
      sessionMode: "always",
      reseedFromRawTranscriptWhenUncompacted: true,
      freshSessionRecovery: "invalidated-only",
      sessionIdFields: [...CLAUDE_CLI_SESSION_ID_FIELDS],
      systemPromptFileArg: "--append-system-prompt-file",
      systemPromptMode: "append",
      systemPromptWhen: "always",
      clearEnv: [...CLAUDE_CLI_CLEAR_ENV],
      serialize: true,
    },
    normalizeConfig: normalizeClaudeBackendConfig,
    // Bare ids keep the CLI default; an explicit 1M selection must override
    // Claude's settings.json 200K limit. The 200K choice is enforced by env below.
    resolveModelId: ({ modelId, contextWindow }) =>
      options.supportsOneMillionModelSuffix !== false && contextWindow === "1m"
        ? `${modelId}[1m]`
        : modelId,
    authEpochMode: "profile-only",
    autoSelectAuthProfile: false,
    prepareExecution: (context) => {
      const credentialContext = context as typeof context & {
        authCredential?: ClaudeCliAuthCredential;
        isolatedCompletionPrompt?: string;
        isolatedCompletionSystemPrompt?: string;
      };
      const prepare = (isOAuthToken: (value: string) => boolean = () => false) => {
        const authInput = resolveClaudeCliAuthInput(
          credentialContext.authCredential,
          isOAuthToken,
          {
            apiKeyAsAuthToken: options.apiKeyAsAuthToken,
          },
        );
        const isolatedCompletion = credentialContext.isolatedCompletionPrompt !== undefined;
        const cliExecution =
          options.apiKeyAsAuthToken || (!isolatedCompletion && context.executionMode === "agent")
            ? {
                async *execute(executionContext: CliBackendExecuteContext) {
                  const { executeClaudeCli } = await import("./cli.runtime.js");
                  executionContext.assertCurrent?.();
                  yield* executeClaudeCli(executionContext, authInput?.secretInput);
                },
              }
            : undefined;
        const env = {
          // Claude rebuilds the startup Git snapshot on process resume, rewriting
          // the conversation prefix after workspace edits or commits. OpenClaw
          // supplies workspace instructions; Git state can be read with tools.
          CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
          ...(context.toolAvailability
            ? {
                ENABLE_TOOL_SEARCH:
                  context.toolAvailability.discovery?.includes("ToolSearch") ||
                  context.toolAvailability.native.includes("ToolSearch")
                    ? "true"
                    : "false",
              }
            : {}),
          ...resolveClaudeCliAutoCompactEnv(context.contextTokenBudget),
          ...(context.contextWindow === "200k" ? { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" } : {}),
          ...resolveClaudeCliThinkingEnv(context.thinkingLevel),
          ...(options.endpoint ? { ANTHROPIC_BASE_URL: options.endpoint } : {}),
          ...authInput?.env,
        };
        return {
          env,
          // The paired side-question argv projection disables settings, memory,
          // hooks, session persistence, and tools before process launch.
          ...(isolatedCompletion ? { isolatedCompletionEnforced: true as const } : {}),
          ...(authInput?.clearEnv ? { clearEnv: authInput.clearEnv } : {}),
          ...(authInput?.secretInput ? { secretInput: authInput.secretInput } : {}),
          ...(authInput?.cleanup ? { cleanup: authInput.cleanup } : {}),
          ...cliExecution,
          ...(options.apiKeyAsAuthToken
            ? {
                async *executeCompact(executionContext: CliBackendExecuteContext) {
                  const { executeClaudeCliCompact } = await import("./cli-compact.runtime.js");
                  yield* executeClaudeCliCompact(executionContext, authInput?.secretInput);
                },
              }
            : {}),
        };
      };
      const supportProbe = options.ensureDynamicSystemPromptSectionsSupport?.();
      // The setup entry stays light: only API-key profiles need the shared credential classifier.
      const classifier =
        credentialContext.authCredential?.type === "api_key" && !options.apiKeyAsAuthToken
          ? import("openclaw/plugin-sdk/provider-stream-shared").then(
              (sdk) => sdk.isAnthropicOAuthApiKey,
            )
          : undefined;
      return supportProbe || classifier
        ? Promise.all([supportProbe, classifier]).then(([, isOAuthToken]) => prepare(isOAuthToken))
        : prepare();
    },
    parseJsonlEvent: parseClaudeCliJsonlEvent,
    classifyErrorCode: classifyClaudeCliErrorCode,
    parseJsonlLifecycleEvent: parseClaudeCliJsonlLifecycleEvent,
    resolveExecutionArgs: (context) =>
      resolveClaudeCliExecutionArgs(context, {
        excludeDynamicSystemPromptSections: options.supportsDynamicSystemPromptSections?.(),
      }),
  };
}

/** Build the bundled Anthropic Claude CLI backend plugin descriptor. */
export function buildAnthropicCliBackend(
  options: Pick<
    ClaudeAgentSdkCliBackendOptions,
    "ensureDynamicSystemPromptSectionsSupport" | "supportsDynamicSystemPromptSections"
  > = {},
): CliBackendPlugin {
  return buildClaudeAgentSdkCliBackend(options);
}
