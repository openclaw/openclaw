import {
  normalizeUsage,
  type AgentHarnessAttemptResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type MuseCompletionUsage = { prompt: number; total: number; reasoning: number };

const tokenCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function readMuseCompletionUsage(
  params: unknown,
  turnId: string | undefined,
): MuseCompletionUsage | undefined {
  if (!turnId || !isRecord(params) || params.turnId !== turnId) {
    return undefined;
  }
  const prompt = tokenCount(params.promptTokens);
  const total = tokenCount(params.totalTokens);
  const reasoning = isRecord(params.usage) ? tokenCount(params.usage.reasoningTokens) : undefined;
  return prompt !== undefined && total !== undefined && total >= prompt
    ? { prompt, total, reasoning: reasoning ?? 0 }
    : undefined;
}

export function museTurnUsage(
  notices: readonly unknown[],
  turnId: string | undefined,
): AgentHarnessAttemptResult["attemptUsage"] {
  const completions = notices.flatMap((notice) => readMuseCompletionUsage(notice, turnId) ?? []);
  const last = completions.at(-1);
  if (!last) {
    return undefined;
  }
  const sum = (key: keyof MuseCompletionUsage) =>
    completions.reduce((total, completion) => total + completion[key], 0);
  const usage = normalizeUsage({
    usageReport: { state: "available" },
    input: sum("prompt"),
    output: sum("total") - sum("prompt"),
    reasoningTokens: sum("reasoning"),
    total: sum("total"),
  });
  return (
    usage && {
      ...usage,
      contextUsage: { state: "available", promptTokens: last.prompt, totalTokens: last.total },
    }
  );
}
