import type { CensusTrigger } from "../infra/turn-object-census.js";
import { isSubagentSessionKey } from "../routing/session-key.js";
import {
  isCronExecutionInputProvenance,
  type InputProvenance,
} from "../sessions/input-provenance.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";

export function resolveRunCensusTrigger(params: {
  trigger?: EmbeddedRunTrigger;
  spawnedBy?: string | null;
  sessionKey?: string;
  trustedInternalHandoff?: unknown;
  messageChannel?: string;
  inputProvenance?: InputProvenance;
  currentInboundEventKind?: string;
}): CensusTrigger {
  if (params.trigger === "cron" || isCronExecutionInputProvenance(params.inputProvenance)) {
    return "cron";
  }
  if (params.trustedInternalHandoff) {
    return "announce";
  }
  if (
    params.messageChannel === "heartbeat" ||
    (params.inputProvenance?.kind === "internal_system" &&
      (params.inputProvenance.sourceTool === "session_goal_continue" ||
        params.inputProvenance.sourceTool === "session_goal_resume"))
  ) {
    return "heartbeat";
  }
  if (params.spawnedBy || isSubagentSessionKey(params.sessionKey)) {
    return "subagent";
  }
  if (
    params.trigger === "user" ||
    params.currentInboundEventKind === "user_request" ||
    params.inputProvenance?.kind === "external_user"
  ) {
    return "chat";
  }
  return "other";
}
