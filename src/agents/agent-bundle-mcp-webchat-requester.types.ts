export type WebchatMcpRequester = Readonly<{
  sessionId: string;
  initiatingProfile?: Readonly<{ id: string }>;
  requesterSenderId: string;
  assertCurrent: () => void;
}>;
