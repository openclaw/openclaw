import { SUBAGENT_EXEC_ENV_VAR } from "../infra/openclaw-exec-env.js";

export function assertGatewayCliMessageContext(method: string): void {
  const subagentExec = process.env[SUBAGENT_EXEC_ENV_VAR] === "1";
  const sessionMessage = ["sessions.send", "sessions.steer", "chat.send"].includes(method);
  if (subagentExec && sessionMessage) {
    throw new Error(
      "Subagent session messages must use the task completion path. Return your result or blocker in the child turn; do not use the CLI to contact other sessions.",
    );
  }
}
