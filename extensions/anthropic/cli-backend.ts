import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { resolveClaudeOpusSonnet56ModelIdentity } from "openclaw/plugin-sdk/claude-model-runtime";
import type {
  CliBackendExecuteContextV2,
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
import { createClaudeUserInput } from "./cli-input-message.js";
import {
  classifyClaudeCliErrorCode,
  parseClaudeCliJsonlEvent,
  parseClaudeCliJsonlLifecycleEvent,
  createClaudeCompactionValidator,
} from "./cli-output.js";
import {
  assertClaudeManagedRuntimeSupported,
  CLAUDE_MANAGED_INPUT_ENV,
} from "./cli-runtime-policy-api.js";
import {
  normalizeClaudeBackendConfig,
  resolveClaudeCliAutoCompactEnv,
  resolveClaudeCliExecutionArgs,
  resolveClaudeCliThinkingEnv,
} from "./cli-shared.js";
import { appendClaudeCliToolNamingGuidance } from "./cli-tool-naming.js";

type ClaudeCliAuthCredential =
  | { type: "oauth"; access: string; expires: number }
  | { type: "token"; token: string }
  | { type: "api_key"; key: string }
  | { type: string };

type ClaudeCliPreparedExecution = CliBackendPreparedExecution & {
  isolatedCompletionEnforced?: true;
  secretInput: {
    fd: 3;
    fingerprint: string;
    createData: () => Buffer;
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
  return [
    ...new Set(
      Object.entries(CLAUDE_NATIVE_TOOL_CAPABILITIES)
        .filter(([name]) => selected.has(name))
        .map(([, capability]) => capability),
    ),
  ];
}

const CLAUDE_MANAGED_NATIVE_TOOLS = ["Agent", "Workflow", "WebSearch"] as const;
const CLAUDE_DEFAULT_MANAGED_NATIVE_TOOLS: readonly string[] = ["WebSearch"];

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

function resolveClaudeCliAuthInput(
  credential: ClaudeCliAuthCredential | undefined,
  isOAuthToken: (value: string) => boolean,
): ClaudeCliPreparedExecution | undefined {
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
    return createClaudeCliAuthInput({
      envName: isOAuthToken(credential.key)
        ? "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"
        : "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      value: credential.key,
    });
  }
  return undefined;
}

export function buildAnthropicCliBackend(
  options: {
    ensureDynamicSystemPromptSectionsSupport?: () => Promise<void>;
    supportsDynamicSystemPromptSections?: () => boolean;
  } = {},
): CliBackendPlugin {
  return {
    id: CLAUDE_CLI_BACKEND_ID,
    modelProvider: "anthropic",
    liveTest: {
      defaultModelRef: CLAUDE_CLI_DEFAULT_MODEL_REF,
      defaultImageProbe: true,
      defaultMcpProbe: true,
      docker: {
        npmPackage: "@anthropic-ai/claude-code",
        binaryName: "claude",
      },
    },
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
      systemPromptFileArg: "--system-prompt-file",
      createJsonlValidator: createClaudeCompactionValidator,
      validateOutput(rawOutput) {
        const validator = createClaudeCompactionValidator();
        for (const line of rawOutput.split("\n")) {
          validator.observeLine(line);
        }
        return validator.finish();
      },
    },
    subscriptionAuthDispatch: true,
    config: {
      command: CLAUDE_CLI_COMMAND,
      args: [...CLAUDE_CLI_DEFAULT_ARGS],
      resumeArgs: [...CLAUDE_CLI_DEFAULT_ARGS, "--resume", "{sessionId}"],
      forkArg: "--fork-session",
      resumeAtArg: "--resume-session-at",
      output: "jsonl",
      liveSession: "claude-stdio",
      input: "stdin",
      modelArg: "--model",
      modelAliases: CLAUDE_CLI_MODEL_ALIASES,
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
    encodeInput: ({ prompt, images }) =>
      images.length > 0
        ? {
            stdin: `${JSON.stringify(createClaudeUserInput({ text: prompt, images, uuid: randomUUID() }))}\n`,
            args: ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
            output: "jsonl",
          }
        : undefined,
    validateExecution: assertClaudeManagedRuntimeSupported,
    resolveModelId: ({ modelId, contextWindow }) =>
      contextWindow === "1m" ? `${modelId}[1m]` : modelId,
    authEpochMode: "profile-only",
    autoSelectAuthProfile: false,
    prepareExecution: (context) => {
      const credentialContext = context as typeof context & {
        authCredential?: ClaudeCliAuthCredential;
        isolatedCompletionPrompt?: string;
        isolatedCompletionSystemPrompt?: string;
      };
      const prepare = (
        isOAuthToken: (value: string) => boolean = () => false,
      ): CliBackendPreparedExecution => {
        const authInput = resolveClaudeCliAuthInput(credentialContext.authCredential, isOAuthToken);
        const isolatedCompletion = credentialContext.isolatedCompletionPrompt !== undefined;
        const cliExecution =
          !isolatedCompletion && context.executionMode === "agent"
            ? {
                async *executeV2(executionContext: CliBackendExecuteContextV2) {
                  const { executeClaudeCli } = await import("./cli.runtime.js");
                  executionContext.assertCurrent?.();
                  yield* executeClaudeCli(executionContext, authInput?.secretInput);
                },
              }
            : undefined;
        const env = {
          CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
          ...CLAUDE_MANAGED_INPUT_ENV,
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
          ...(resolveClaudeOpusSonnet56ModelIdentity({ id: context.modelId })
            ? undefined
            : resolveClaudeCliThinkingEnv(context.thinkingLevel)),
          ...authInput?.env,
        };
        return {
          env,
          ...(isolatedCompletion ? { isolatedCompletionEnforced: true as const } : {}),
          isolatedCompletionSystemPromptFileArg:
            isolatedCompletion && !context.toolAvailability?.native.length
              ? "--system-prompt-file"
              : undefined,
          ...(authInput?.clearEnv ? { clearEnv: authInput.clearEnv } : {}),
          ...(authInput?.secretInput ? { secretInput: authInput.secretInput } : {}),
          ...(authInput?.cleanup ? { cleanup: authInput.cleanup } : {}),
          ...cliExecution,
        };
      };
      const supportProbe = options.ensureDynamicSystemPromptSectionsSupport?.();
      const classifier =
        credentialContext.authCredential?.type === "api_key"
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
