import { asPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { normalizeAgentModelRefForConfig } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CodeModeConfig as AuthoredCodeModeConfig } from "../config/types.tools.js";
import { modelKey } from "../shared/model-key.js";
import { clampNumber } from "../utils.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import { MAX_CODE_MODE_PENDING_TOOL_CALLS } from "./code-mode-worker-types.js";

export type CodeModeConfig = Omit<AgentToolSurfacePresentation["codeMode"], "enabled"> & {
  /** Effective activation policy; "auto" follows the model catalog flag. */
  enabled: boolean | "auto";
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

function readCodeModeRawConfig(
  config?: OpenClawConfig,
  agentId?: string,
  model?: { provider: string; modelId: string },
): CodeModeOptions {
  const globalRaw: CodeModeOptions = normalizeCodeModeRawConfig(config?.tools?.codeMode) ?? {
    enabled: "auto",
  };
  const agent = config && agentId ? resolveAgentConfig(config, agentId) : undefined;
  const agentRaw = normalizeCodeModeRawConfig(agent?.tools?.codeMode);
  const key = model
    ? normalizeAgentModelRefForConfig(modelKey(model.provider, model.modelId))
    : undefined;
  // An options-only agent object inherits activation; it must not hide a model
  // override. Explicit false at either scope remains an authored choice.
  return {
    ...globalRaw,
    ...agentRaw,
    enabled:
      (key ? agent?.models?.[key]?.codeMode : undefined) ??
      agentRaw?.enabled ??
      (key ? config?.agents?.defaults?.models?.[key]?.codeMode : undefined) ??
      globalRaw.enabled,
  };
}

export function resolveCodeModeConfig(
  config?: OpenClawConfig,
  agentId?: string,
  model?: { provider: string; modelId: string },
): CodeModeConfig {
  const raw = readCodeModeRawConfig(config, agentId, model);
  const limit = (key: CodeModeLimit, fallback: number, min: number, max: number) =>
    clampNumber(asPositiveInteger(raw[key]) ?? fallback, min, max);
  const maxSearchLimit = limit("maxSearchLimit", 50, 1, 50);
  return {
    // Authored option-bearing objects keep their historical opt-in behavior.
    enabled: raw.enabled ?? false,
    executor: raw.executor ?? "node",
    mode: "only",
    timeoutMs: limit("timeoutMs", 10_000, 100, 60_000),
    memoryLimitBytes: limit("memoryLimitBytes", 64 * 1024 * 1024, 1024 * 1024, 1024 * 1024 * 1024),
    maxOutputBytes: limit("maxOutputBytes", 64 * 1024, 1024, 10 * 1024 * 1024),
    maxSnapshotBytes: limit("maxSnapshotBytes", 10 * 1024 * 1024, 1024, 256 * 1024 * 1024),
    maxPendingToolCalls: limit("maxPendingToolCalls", 16, 1, MAX_CODE_MODE_PENDING_TOOL_CALLS),
    snapshotTtlSeconds: limit("snapshotTtlSeconds", 900, 1, 24 * 60 * 60),
    searchDefaultLimit: limit("searchDefaultLimit", 8, 1, maxSearchLimit),
    maxSearchLimit,
  };
}

/**
 * Resolves the effective activation policy against one model's catalog flag.
 * `true`/`false` are absolute; `"auto"` engages only for models whose catalog
 * compat declares `codeMode: "preferred"`. This gates the model-facing tool
 * surface only; runs that route to a provider-native harness (for example the
 * default OpenAI Codex surface) never reach this embedded-runtime gate.
 */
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
