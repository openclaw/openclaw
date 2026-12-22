import type { vi } from "vitest";
import type { AnyAgentTool } from "./agent-tools.types.js";
export function asAgentTool(tool: {
  description?: string;
  execute: ReturnType<typeof vi.fn>;
  name: string;
  parameters?: object;
  resultContentSource?: AnyAgentTool["resultContentSource"];
}): AnyAgentTool {
  return tool as unknown as AnyAgentTool;
}

export function collectMatching<T, U>(
  items: readonly T[],
  predicate: (item: T) => boolean,
  map: (item: T) => U,
): U[] {
  const matches: U[] = [];
  for (const item of items) {
    if (predicate(item)) {
      matches.push(map(item));
    }
  }
  return matches;
}
