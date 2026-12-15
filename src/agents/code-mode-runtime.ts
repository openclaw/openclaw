import { asPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { normalizeAgentModelRefForConfig } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CodeModeConfig as AuthoredCodeModeConfig } from "../config/types.tools.js";
import { modelKey } from "../shared/model-key.js";
import { clampNumber } from "../utils.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import type { CodeModeFailureCode } from "./code-mode-executor-types.js";
import type { CodeModeNamespaceRuntime } from "./code-mode-namespaces.js";
import { CODE_MODE_RESULTS_API_FILE } from "./code-mode-results-api.js";
import { MAX_CODE_MODE_PENDING_TOOL_CALLS } from "./code-mode-worker-types.js";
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

export type CodeModeConfig = Omit<AgentToolSurfacePresentation["codeMode"], "enabled"> & {
  enabled: boolean | "auto";
};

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
  profileDefaults: Readonly<Partial<CodeModeConfig>> = BASE_CODE_MODE_DEFAULTS,
): CodeModeConfig {
  const globalRaw: CodeModeOptions = normalizeCodeModeRawConfig(config?.tools?.codeMode) ?? {
    enabled: profileDefaults.enabled ?? BASE_CODE_MODE_DEFAULTS.enabled,
  };
  const agent = config && agentId ? resolveAgentConfig(config, agentId) : undefined;
  const agentRaw = normalizeCodeModeRawConfig(agent?.tools?.codeMode);
  const raw = { ...globalRaw, ...agentRaw };
  const key = model
    ? normalizeAgentModelRefForConfig(modelKey(model.provider, model.modelId))
    : undefined;
  const limit = (field: CodeModeLimit, min: number, max: number) =>
    clampNumber(
      asPositiveInteger(raw[field]) ?? profileDefaults[field] ?? BASE_CODE_MODE_DEFAULTS[field],
      min,
      max,
    );
  const maxSearchLimit = limit("maxSearchLimit", 1, 50);
  return {
    enabled:
      (key ? agent?.models?.[key]?.codeMode : undefined) ??
      agentRaw?.enabled ??
      (key ? config?.agents?.defaults?.models?.[key]?.codeMode : undefined) ??
      globalRaw.enabled ??
      false,
    executor: raw.executor ?? profileDefaults.executor ?? BASE_CODE_MODE_DEFAULTS.executor,
    mode: profileDefaults.mode ?? BASE_CODE_MODE_DEFAULTS.mode,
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
    throw new ToolInputError("code and command must match when both are provided.");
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
