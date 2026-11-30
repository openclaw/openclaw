import { redactToolPayloadText } from "../logging/redact.js";

const EXEC_FINALIZATION_FAILURE_COMMAND_LIMIT = 120;

type ExecCallIdentity = {
  sessionKey?: string;
  sessionId?: string;
  command?: string;
};

/**
 * Identify the exec call in a finalization-failure warning so an operator can
 * find the command that held the session open; PIDs and cleanup state alone go
 * stale by the time the log is read.
 */
export function formatExecFinalizationFailureWarning(
  detail: string,
  identity: ExecCallIdentity,
): string {
  const labels = [`exec: finalization after process failure failed (${detail.trim()})`];
  const session = identity.sessionKey?.trim() || identity.sessionId?.trim();
  if (session) {
    labels.push(`session=${session}`);
  }
  const command = identity.command?.replace(/\s+/g, " ").trim();
  if (command) {
    const clipped =
      command.length > EXEC_FINALIZATION_FAILURE_COMMAND_LIMIT
        ? `${command.slice(0, EXEC_FINALIZATION_FAILURE_COMMAND_LIMIT - 3)}...`
        : command;
    labels.push(`command="${redactToolPayloadText(clipped).replaceAll('"', "'")}"`);
  }
  return `${labels.join(" ")}.`;
}
