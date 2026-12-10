import type { ChatSendDiagnostics } from "./chat-send-diagnostics.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { LoadedChatSendSession, PreparedChatSendSession } from "./chat-send-session.js";
import type { GatewayRequestHandlerOptions, SessionMutationAuthorization } from "./types.js";

export type ChatSendPreAdmissionParams = {
  assertCurrentAsync?: () => Promise<void>;
  withCurrent?: <T>(consume: () => T) => Promise<T>;
  request: NormalizedChatSendRequest;
  session: LoadedChatSendSession;
  respond: GatewayRequestHandlerOptions["respond"];
  context: GatewayRequestHandlerOptions["context"];
  client: GatewayRequestHandlerOptions["client"];
  assertCurrent?: () => void;
  /** The request's admitted session authority; a typed /stop authorizes against it like chat.abort. */
  sessionMutationAuthorization?: SessionMutationAuthorization;
};

export type ChatSendAdmissionParams = ChatSendPreAdmissionParams & {
  sessionCreate?: boolean;
  parentSourceOnly?: boolean;
  diagnostics?: ChatSendDiagnostics;
  session: PreparedChatSendSession;
  withPreparedCurrent?: SessionMutationAuthorization["withPreparedCurrent"];
  followRegistration?: SessionMutationAuthorization["followRegistration"];
  hasCurrentClientAuthority?: GatewayRequestHandlerOptions["hasCurrentClientAuthority"];
  onAdmissionOwned?: () => Promise<boolean>;
};
