export const PROCESS_TOOL_ACTIONS = [
  "list",
  "poll",
  "log",
  "write",
  "send-keys",
  "submit",
  "paste",
  "kill",
  "clear",
] as const;

export const PROCESS_ACTION_GUIDANCE =
  "Use poll for status. kill requests that a running command stop; clear drops a finished record and never stops a command.";
