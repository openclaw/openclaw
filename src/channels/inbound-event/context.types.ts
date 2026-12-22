import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import type { ChatType } from "../chat-type.js";
import type { InboundEventKind } from "./kind.js";

export type BuiltChannelInboundEventContext = FinalizedMsgContext & {
  Body: string;
  BodyForAgent: string;
  BodyForCommands: string;
  ChatType: ChatType;
  CommandAuthorized: boolean;
  CommandBody: string;
  From: string;
  RawBody: string;
  SessionKey: string;
  To: string;
  InboundEventKind: InboundEventKind;
};
