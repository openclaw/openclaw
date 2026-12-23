export type WebchatMcpRequester = Readonly<{
  sessionId: string;
  requesterSenderId: string;
  assertCurrent: () => void;
}>;
