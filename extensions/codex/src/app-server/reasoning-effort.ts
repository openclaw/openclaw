import { selectSupportedReasoningEffort } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";

const CODEX_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
type CodexReasoningEffort =
  | (typeof CODEX_REASONING_EFFORTS)[number]
  | "none"
  | "ultra"
  | "persistent";

const LEGACY_PRO_REASONING_EFFORTS = ["medium", "high", "xhigh"] as const;
const LEGACY_PRO_MODEL_ID_RE = /^gpt-5\.[45]-pro$/u;
const MODERN_GPT_5_MODEL_ID_RE = /^gpt-5\.(?:[3-9]|[1-9]\d)(?:$|-)/u;

/** Read reasoning metadata after the Codex app-server route has been selected. */
export function readCodexSupportedReasoningEfforts(
  compat: CodexRunAttemptParams["model"]["compat"],
): string[] | undefined {
  return compat && "supportedReasoningEfforts" in compat
    ? compat.supportedReasoningEfforts
    : undefined;
}

type CodexReasoningEffortParams = {
  thinkLevel: CodexRunAttemptParams["thinkLevel"];
  modelId: string;
  supportedReasoningEfforts?: readonly string[];
};

export function resolveCodexAppServerReasoningEffort(
  params: CodexReasoningEffortParams & {
    thinkLevel: NonNullable<CodexRunAttemptParams["thinkLevel"]>;
  },
): CodexReasoningEffort | null;
export function resolveCodexAppServerReasoningEffort(
  params: CodexReasoningEffortParams,
): CodexReasoningEffort | null | undefined;
export function resolveCodexAppServerReasoningEffort(
  params: CodexReasoningEffortParams,
): CodexReasoningEffort | null | undefined {
  // Omission belongs to the native session; do not select a catalog fallback.
  if (params.thinkLevel === undefined) {
    return undefined;
  }
  if (
    params.thinkLevel === "persistent" &&
    !params.supportedReasoningEfforts?.includes("persistent")
  ) {
    throw new Error(
      "Codex does not list Persistent for this model. Choose another thinking level.",
    );
  }
  if (params.thinkLevel === "ultra" || params.thinkLevel === "persistent") {
    return params.thinkLevel;
  }
  // Hyper is a host-harness mode; Codex receives the highest native effort instead.
  if (params.thinkLevel === "hyper") {
    return resolveCodexAppServerReasoningEffort({ ...params, thinkLevel: "max" });
  }
  if (params.thinkLevel === "off") {
    return params.supportedReasoningEfforts?.includes("none") ? "none" : null;
  }
  if (params.thinkLevel === "adaptive") {
    return null;
  }
  const modelId = params.modelId.trim().toLowerCase();
  // Preserve compatibility for deprecated Pro catalog rows that predate effort
  // metadata. New model capabilities must come from the provider catalog.
  const supportedReasoningEfforts =
    params.supportedReasoningEfforts ??
    (LEGACY_PRO_MODEL_ID_RE.test(modelId) ? LEGACY_PRO_REASONING_EFFORTS : undefined);
  if (supportedReasoningEfforts) {
    return (
      selectSupportedReasoningEffort({
        requested: params.thinkLevel,
        supportedEfforts: supportedReasoningEfforts.map((effort) => effort.trim().toLowerCase()),
        effortOrder: CODEX_REASONING_EFFORTS,
      }) ?? null
    );
  }
  if (params.thinkLevel === "minimal" && MODERN_GPT_5_MODEL_ID_RE.test(modelId)) {
    return "low";
  }
  return params.thinkLevel === "max" ? null : params.thinkLevel;
}
