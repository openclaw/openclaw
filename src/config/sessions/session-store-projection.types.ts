import type { DatabaseFileIdentity } from "../../infra/sqlite-worker-identity.js";

export type SessionStoreProjectionWorkerInput = {
  kind: "session-store-projection";
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  expectedIdentity: DatabaseFileIdentity;
};

export type SessionStoreProjectionWorkerResult = {
  kind: "session-store-projection";
  source?: { identity: string; birthtime?: string; filename: string };
  membership?: { writeToken: string; unseededKeys: string[] };
};
