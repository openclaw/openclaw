import type { ExecApprovalCommandSpan } from "../exec-approvals.js";
import { isUnsupportedShellWrapperArgv } from "../shell-wrapper-resolution.js";
import type { CommandExplanation } from "./types.js";

export { isUnsupportedShellWrapperArgv };

function spanToCommandSpan(span: {
  startIndex: number;
  endIndex: number;
}): ExecApprovalCommandSpan | null {
  if (!Number.isSafeInteger(span.startIndex) || !Number.isSafeInteger(span.endIndex)) {
    return null;
  }
  if (span.startIndex < 0 || span.endIndex <= span.startIndex) {
    return null;
  }
  return { startIndex: span.startIndex, endIndex: span.endIndex };
}

export function formatCommandSpans(explanation: CommandExplanation): ExecApprovalCommandSpan[] {
  if (explanation.topLevelCommands.some((command) => isUnsupportedShellWrapperArgv(command.argv))) {
    return [];
  }
  const commandSpans: ExecApprovalCommandSpan[] = [];

  for (const command of [...explanation.topLevelCommands, ...explanation.nestedCommands]) {
    if (command.omitExecutableHighlight) {
      continue;
    }
    const commandSpan = spanToCommandSpan(command.executableSpan);
    if (commandSpan) {
      commandSpans.push(commandSpan);
    }
  }
  return commandSpans;
}
