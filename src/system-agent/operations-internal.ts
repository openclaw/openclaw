import type { SystemAgentOperation } from "./operation-types.js";

export const INVALID_CONFIG_SET_MESSAGE =
  "Invalid config path. Check its quoting or escaping and try again.";
export const INVALID_CONFIG_FLAG_MESSAGE =
  "Invalid config command. Put the path first and --strict-json last, after valid JSON. For plain text, omit the flag, or use double quotes if the text ends in it. This tool cannot preview a change: use the terminal CLI for --dry-run.";

export function isInvalidConfigSetOperation(
  operation: SystemAgentOperation,
): operation is Extract<SystemAgentOperation, { kind: "none" }> {
  return (
    operation.kind === "none" &&
    (operation.message === INVALID_CONFIG_SET_MESSAGE ||
      operation.message === INVALID_CONFIG_FLAG_MESSAGE)
  );
}
