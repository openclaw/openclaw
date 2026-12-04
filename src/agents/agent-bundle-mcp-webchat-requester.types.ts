/** This assertion belongs to one run's view, never the cached session MCP runtime. */
export type WebchatMcpRequester = Readonly<{
  sessionId: string;
  /** Attribution for the initiating Control UI person, not authority for a resource. */
  initiatingProfile?: Readonly<{ id: string }>;
  requesterSenderId: string;
  assertCurrent: () => void;
}>;
