import { Type, type Static } from "typebox";
import { PlacedSessionsSendSchema as WorkerSendFields } from "../../../packages/gateway-protocol/src/schema/worker-session-tools.js";
import {
  SESSIONS_SEND_BUSY_PEER_GUIDANCE,
  SESSIONS_SEND_RESULT_GUIDANCE,
} from "../tool-description-presets.js";
import { SessionsSendToolSchema } from "./sessions-send-tool.schema.js";

export {
  PlacedSessionsSpawnSchema,
  type PlacedSessionsSpawnArguments,
} from "../../../packages/gateway-protocol/src/schema/worker-session-tools.js";

export const PlacedSessionsSendSchema = Type.Object(
  { ...WorkerSendFields.properties, description: SessionsSendToolSchema.properties.description },
  { additionalProperties: false },
);
export type PlacedSessionsSendArguments = Static<typeof PlacedSessionsSendSchema>;

export const PLACED_SESSIONS_SPAWN_DESCRIPTION =
  "Spawn a visible child session with the current placement profile and attenuated tool policy. From an existing device folder, the child shares that folder and its files on the same device; otherwise it gets a fresh managed worktree. The whole brief (objective, output, write scope, verification) goes in task; label is for UI. Use for delegated child work, not independent session creation. Follow the receipt's accepted completion mode and synthesize child outputs. Never loop-poll subagents list or sessions_list; check status only on demand, debug, or intervention.";
export const PLACED_SESSIONS_SEND_DESCRIPTION = `Send a message to an authorized parent, child, or sibling session on this Gateway, whether it runs on the Gateway, a paired device, or a cloud worker. Cross-tree and stale-incarnation targets are denied by the Gateway. For routine coordination, omit timeoutSeconds: ${SESSIONS_SEND_BUSY_PEER_GUIDANCE} timeoutSeconds above 0 starts a separate turn that waits until a busy peer finishes its active run; set it only when you cannot continue without the reply. A send to your own busy child steers its active run without a separate completion turn. ${SESSIONS_SEND_RESULT_GUIDANCE} Status "no_reply" is terminal; do not wait for another result.`;
