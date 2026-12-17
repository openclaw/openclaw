import type { MessagePort } from "node:worker_threads";

export type SharedWorkerHostKind =
  | "sqlite-store"
  | "session-transcript"
  | "state-read"
  | "plugin-model-catalog-read";

export type SharedWorkerHostRequest =
  | {
      type: "attach";
      id: number;
      kind: SharedWorkerHostKind;
      port: MessagePort;
      workerData: unknown;
      ready: boolean;
    }
  | { type: "stop"; id: number };

export type SharedWorkerHostReply =
  | { type: "started" | "stopping" | "stopped"; id: number }
  | { type: "failed"; id: number; reason: string };

export const sharedHostSqliteKeys = {
  agent: "sqlite-store:agent",
  "shared-state": "sqlite-store:shared-state",
} as const;
