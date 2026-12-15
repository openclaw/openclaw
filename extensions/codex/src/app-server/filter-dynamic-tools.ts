import { toolPolicy } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  codexDynamicToolExclusions,
  normalizeCodexDynamicToolName,
} from "./dynamic-tool-profile.js";

export function filterCodexDynamicTools<T extends { name: string }>(
  tools: T[],
  ...args: Parameters<typeof codexDynamicToolExclusions>
): T[] {
  const excluded = codexDynamicToolExclusions(...args);
  return toolPolicy.filterToolOperations(
    tools,
    (name) => !excluded.has(normalizeCodexDynamicToolName(name)),
  );
}
