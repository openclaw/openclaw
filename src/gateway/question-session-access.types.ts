import type { SessionEntry } from "../config/sessions/types.js";
import type { GatewayClient } from "./server-methods/client-types.js";

export type QuestionClientAuthorization = (
  client: GatewayClient | null,
  target?: { agentId: string; canonicalKey: string; entry: SessionEntry } | null,
) => boolean;

type QuestionSessionCurrentRead = {
  readonly target: {
    agentId: string;
    canonicalKey: string;
    storePath: string;
    entry: {
      sessionId: string;
      lifecycleRevision?: string;
      incognito?: boolean;
    };
  } | null;
  readonly read: {
    database: { path: string };
    result: {
      databaseIdentity?: { identity: string; birthtime?: string };
    };
  };
  assertCurrent: () => void;
};

export type QuestionSessionAccess = {
  readonly agentId: string;
  readonly sessionKey: string;
  canSelect: (client: GatewayClient | null) => boolean;
  assertSourceCurrent: () => void;
  assertCurrent: (read: QuestionSessionCurrentRead) => void;
  release: () => void;
};
