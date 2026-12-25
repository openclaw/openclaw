import { asPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { normalizeAgentModelRefForConfig } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CodeModeConfig as AuthoredCodeModeConfig } from "../config/types.tools.js";
import { clampNumber } from "../utils.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import type { CodeModeConfig, CodeModeExecBudget } from "./code-mode-config.types.js";
import type { CodeModeFailureCode } from "./code-mode-executor-types.js";
import type { CodeModeNamespaceRuntime } from "./code-mode-namespaces.js";
import { CODE_MODE_RESULTS_API_FILE } from "./code-mode-results-api.js";
import { MAX_CODE_MODE_PENDING_TOOL_CALLS } from "./code-mode-worker-types.js";
import { configuredModelKey } from "./configured-provider-model.js";
import { BASE_CODE_MODE_DEFAULTS } from "./model-profiles/base.generated.js";
import type { ToolSearchConfig } from "./tool-search.js";
import { asToolParamsRecord, ToolInputError } from "./tools/common.js";

export { CODE_MODE_WORKER_WATCHDOG_GRACE_MS } from "./code-mode-worker-types.js";
export const CODE_MODE_RESUME_MARGIN_MS = 250;
export const CODE_MODE_EXEC_YIELD_MARGIN_MS = 2 * CODE_MODE_RESUME_MARGIN_MS;
export const DEFAULT_HEADLESS_WALL_CLOCK_MS = 30_000;
export const MAX_HEADLESS_WALL_CLOCK_MS = 900_000;
export const DEFAULT_HEADLESS_TOOL_CALLS = 5;
export const MAX_HEADLESS_TOOL_CALLS = 200;

export type {
  CodeModeSettlementMode,
  PendingBridgeRequest,
  SettledBridgeRequest,
} from "./code-mode-worker-types.js";

export type { CodeModeFailureCode, CodeModeWorkerResult } from "./code-mode-executor-types.js";
export { codeModeFailureCode, codeModeFailureMessage } from "./code-mode-errors.js";

export type CodeModeHeadlessResult =
  | {
      status: "completed";
      value: unknown;
      output: unknown[];
      toolCallCount: number;
    }
  | {
      status: "failed";
      code: CodeModeFailureCode | "tool_budget_exceeded";
      error: string;
      output: unknown[];
      toolCallCount: number;
    };

type CodeModeOptions = Exclude<AuthoredCodeModeConfig, boolean | "auto">;
type CodeModeLimit = Exclude<keyof CodeModeOptions, "enabled" | "executor" | "mode">;
export type CodeModeConfigScope = "global" | "global-model" | "agent" | "agent-model";
type CodeModeSource = CodeModeConfigScope | "profile" | "base";
export type CodeModeLimitAdjustment = {
  field: CodeModeLimit;
  requested: number;
  effective: number;
  reason: "minimum" | "maximum" | "max-search-limit";
};

function normalizeCodeModeRawConfig(
  value: AuthoredCodeModeConfig | undefined,
): CodeModeOptions | undefined {
  if (typeof value === "boolean" || value === "auto") {
    return { enabled: value };
  }
  return value;
}

export function resolveCodeModeConfig(
  config?: OpenClawConfig,
  agentId?: string,
  model?: { provider: string; modelId: string },
  profileDefaults?: Readonly<Partial<CodeModeConfig>>,
  diagnostics?: {
    source: (field: keyof CodeModeConfig, source: CodeModeSource) => void;
    adjustment: (adjustment: CodeModeLimitAdjustment) => void;
  },
): CodeModeConfig {
  const globalRaw = normalizeCodeModeRawConfig(config?.tools?.codeMode);
  const agent = config && agentId ? resolveAgentConfig(config, agentId) : undefined;
  const agentRaw = normalizeCodeModeRawConfig(agent?.tools?.codeMode);
  const raw = { ...globalRaw, ...agentRaw };
  const key = model
    ? normalizeAgentModelRefForConfig(configuredModelKey(config, model.provider, model.modelId))
    : undefined;
  // Record the winning branch even when an override repeats the inherited value.
  function select<T>(field: keyof CodeModeConfig, source: CodeModeSource, value: T): T {
    if (value !== undefined) {
      diagnostics?.source(field, source);
    }
    return value;
  }
  const defaults = <K extends keyof CodeModeConfig>(field: K): CodeModeConfig[K] =>
    select(field, "profile", profileDefaults?.[field]) ??
    select(field, "base", BASE_CODE_MODE_DEFAULTS[field]);
  const configured = <T>(field: keyof CodeModeConfig, value: T) =>
    select(field, agentRaw?.[field] === undefined ? "global" : "agent", value);
  const limit = (field: CodeModeLimit, min: number, max: number) => {
    const requested = configured(field, asPositiveInteger(raw[field])) ?? defaults(field);
    const effective = clampNumber(requested, min, max);
    if (effective !== requested) {
      const ceiling = field === "searchDefaultLimit" ? "max-search-limit" : "maximum";
      diagnostics?.adjustment({
        field,
        requested,
        effective,
        reason: requested < min ? "minimum" : ceiling,
      });
    }
    return effective;
  };
  const maxSearchLimit = limit("maxSearchLimit", 1, 50);
  return {
    enabled:
      select("enabled", "agent-model", key ? agent?.models?.[key]?.codeMode : undefined) ??
      select("enabled", "agent", agentRaw?.enabled) ??
      select(
        "enabled",
        "global-model",
        key ? config?.agents?.defaults?.models?.[key]?.codeMode : undefined,
      ) ??
      // A global options object stages limits with activation off. Agent options inherit it.
      (globalRaw ? select("enabled", "global", globalRaw.enabled ?? false) : defaults("enabled")),
    executor: configured("executor", raw.executor) ?? defaults("executor"),
    mode:
      configured("mode", raw.mode === BASE_CODE_MODE_DEFAULTS.mode ? raw.mode : undefined) ??
      defaults("mode"),
    timeoutMs: limit("timeoutMs", 100, 60_000),
    memoryLimitBytes: limit("memoryLimitBytes", 1024 * 1024, 1024 * 1024 * 1024),
    maxOutputBytes: limit("maxOutputBytes", 1024, 10 * 1024 * 1024),
    maxSnapshotBytes: limit("maxSnapshotBytes", 1024, 256 * 1024 * 1024),
    maxPendingToolCalls: limit("maxPendingToolCalls", 1, MAX_CODE_MODE_PENDING_TOOL_CALLS),
    snapshotTtlSeconds: limit("snapshotTtlSeconds", 1, 24 * 60 * 60),
    searchDefaultLimit: limit("searchDefaultLimit", 1, maxSearchLimit),
    maxSearchLimit,
  };
}

export function isCodeModeEngagedForModel(
  config: Pick<CodeModeConfig, "enabled">,
  model: { compat?: unknown } | undefined,
): boolean {
  if (config.enabled !== "auto") {
    return config.enabled;
  }
  const compat =
    model?.compat && typeof model.compat === "object"
      ? (model.compat as { codeMode?: unknown })
      : undefined;
  return compat?.codeMode === "preferred";
}

const EXEC_BUDGET_FIELDS = [
  "timeoutMs",
  "maxOutputBytes",
  "memoryLimitBytes",
  "maxSnapshotBytes",
] as const;

export function hasCodeModeExecBudgetOverrides(defaults?: Readonly<Partial<CodeModeConfig>>) {
  if (!defaults) {
    return false;
  }
  return EXEC_BUDGET_FIELDS.some((field) => {
    const value = defaults[field];
    return value !== undefined && value !== BASE_CODE_MODE_DEFAULTS[field];
  });
}

// The session pin and the exec description must agree on the visible limits.
// Either inbox bound can win after applying the agent's own settings.
export function projectCodeModeExecBudget(
  config: Pick<CodeModeConfig, (typeof EXEC_BUDGET_FIELDS)[number]>,
): CodeModeExecBudget {
  return [
    config.timeoutMs,
    config.maxOutputBytes,
    Math.min(config.memoryLimitBytes, config.maxSnapshotBytes),
  ];
}

export function toToolSearchConfig(config: CodeModeConfig): ToolSearchConfig {
  return {
    enabled: true,
    mode: "tools",
    searchDefaultLimit: config.searchDefaultLimit,
    maxSearchLimit: config.maxSearchLimit,
  };
}

export function readCode(args: unknown): {
  code: string;
  awaitResults: boolean;
} {
  const params = asToolParamsRecord(args);
  const codeAlias = readNonBlankString(params.code);
  const commandAlias = readNonBlankString(params.command);
  if (codeAlias !== undefined && commandAlias !== undefined && codeAlias !== commandAlias) {
    throw new ToolInputError(
      "Resend with `code` only and remove `command`. In Code Mode exec, `command` is an alias for `code`, not a shell input, so code and command must match when both are provided. For shell work, call an enabled async tool global from inside `code`. No tools ran.",
    );
  }
  const code = commandAlias ?? codeAlias;
  if (code === undefined) {
    throw new ToolInputError("code or command must be a non-empty string.");
  }
  if (params.language !== undefined || params.typecheck !== undefined) {
    throw new ToolInputError(
      "Code Mode accepts JavaScript only. Remove language and typecheck; use API.read(...) for tool types.",
    );
  }
  const awaitResults = params.awaitResults;
  if (awaitResults !== undefined && typeof awaitResults !== "boolean") {
    throw new ToolInputError("awaitResults must be a boolean.");
  }
  return {
    code,
    awaitResults: awaitResults === true,
  };
}

export function readRunId(args: unknown): string {
  const params = asToolParamsRecord(args);
  const runId = params.runId ?? params.run_id;
  if (typeof runId !== "string" || !runId.trim()) {
    throw new ToolInputError("runId must be a non-empty string.");
  }
  return runId.trim();
}

export function createCodeModeApiFilesForRun(
  namespaceRuntime: CodeModeNamespaceRuntime,
  swarmEnabled: boolean,
) {
  const { apiFiles: files } = namespaceRuntime;
  return [
    CODE_MODE_RESULTS_API_FILE,
    ...(swarmEnabled ? files : files.filter((file) => file.path !== "agents.d.ts")),
  ];
}
