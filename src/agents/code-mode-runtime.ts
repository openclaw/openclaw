import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import type { CodeModeConfig } from "./code-mode-config.js";
import type { CodeModeFailureCode } from "./code-mode-executor-types.js";
import type { CodeModeNamespaceRuntime } from "./code-mode-namespaces.js";
import { CODE_MODE_RESULTS_API_FILE } from "./code-mode-results-api.js";
import type { ToolSearchConfig } from "./tool-search.js";
import { asToolParamsRecord, ToolInputError } from "./tools/common.js";

export {
  type CodeModeConfig,
  resolveCodeModeConfig,
  isCodeModeEngagedForModel,
} from "./code-mode-config.js";
export { CODE_MODE_WORKER_WATCHDOG_GRACE_MS } from "./code-mode-worker-types.js";
export const CODE_MODE_RESUME_MARGIN_MS = 250;
// Reserve the resume floor plus dispatch/settlement slack so a call that runs
// to its yield still leaves enough budget to resume the guest inline.
export const CODE_MODE_EXEC_YIELD_MARGIN_MS = 2 * CODE_MODE_RESUME_MARGIN_MS;
export const DEFAULT_HEADLESS_WALL_CLOCK_MS = 30_000;
// Cron script payloads persist caps of 900 seconds and 200 tool calls.
// The shared executor must not silently lower those accepted job limits.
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
  // Full-schema tool calls can materialize an unused alias as blank.
  // Only nonblank aliases participate in divergence checks.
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
