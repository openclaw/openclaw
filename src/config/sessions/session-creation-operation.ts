export type SessionCreationOperation = {
  digest: string;
  fingerprint: string;
  authorization: { role: string | null; scopes: readonly string[] };
};

export type SessionCreationReceipt = {
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | null;
  fingerprint: string;
  authorization: SessionCreationOperation["authorization"];
  expiresAt: number;
};

export class SessionEntryCreationNotCommittedError extends Error {
  constructor(cause: unknown) {
    super("session entry creation did not commit", { cause });
  }
}
