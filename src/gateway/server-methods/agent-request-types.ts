import type { Static } from "typebox";
import type { AgentParamsSchema } from "../../../packages/gateway-protocol/src/schema/agent.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { ChatAttachment } from "../chat-attachments.js";

export type AgentRunRequest = Omit<
  Static<typeof AgentParamsSchema>,
  "attachments" | "inputProvenance"
> & {
  attachments?: Array<Pick<ChatAttachment, "type" | "mimeType" | "fileName" | "content">>;
  inputProvenance?: InputProvenance;
  workspaceDir?: string;
};
