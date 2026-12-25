import type { NormalizedUsage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveOptionalIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type CopilotUsageSnapshot = NormalizedUsage;

export function normalizeCopilotUsage(data: unknown): NormalizedUsage | undefined {
  const source = asOptionalObjectRecord(data);
  if (!source) {
    return undefined;
  }

  const prompt = resolveOptionalIntegerOption(source.inputTokens, { min: 0 });
  const output = resolveOptionalIntegerOption(source.outputTokens, { min: 0 });
  const cacheRead = resolveOptionalIntegerOption(source.cacheReadTokens, { min: 0 });
  const cacheWrite = resolveOptionalIntegerOption(source.cacheWriteTokens, { min: 0 });
  const input =
    prompt === undefined ? undefined : Math.max(0, prompt - (cacheRead ?? 0) - (cacheWrite ?? 0));
  const total = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);

  return {
    cacheRead,
    cacheWrite,
    input,
    output,
    total,
  };
}
