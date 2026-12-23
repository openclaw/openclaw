import type { Usage } from "openclaw/plugin-sdk/llm";

export function createZeroUsageFixture() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  } satisfies Usage;
}

export function createUsageFixture(input: number, output: number, totalTokens: number) {
  return { ...createZeroUsageFixture(), input, output, totalTokens };
}

export const ZERO_USAGE_FIXTURE: Usage = createZeroUsageFixture();

export function createRuntimeLlmUsageFixture() {
  return { input: 11, output: 7, cacheRead: 5, cacheWrite: 2, total: 25, cost: { total: 0.0042 } };
}
