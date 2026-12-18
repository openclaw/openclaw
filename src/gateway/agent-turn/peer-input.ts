import type { TrustedSubagentResume } from "../in-process-subagent-resume.js";

/**
 * New input from another session (sessions_send) is subject to a configured reset.
 * A trusted parent resume of a paused child arrives through the same tool but is an
 * exact-session continuation, so the child's session stays pinned.
 */
export function isPeerSessionInput(params: {
  sourceTool: string | undefined;
  subagentResume: TrustedSubagentResume | undefined;
}): boolean {
  return params.sourceTool === "sessions_send" && params.subagentResume === undefined;
}
