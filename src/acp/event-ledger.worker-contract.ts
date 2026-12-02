import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type {
  AcpEventLedger,
  AcpEventLedgerReplay,
  AcpReplayLookup,
} from "./event-ledger.types.js";

export type AcpReplayStartInput = {
  session: Parameters<AcpEventLedger["startSession"]>[0];
  now: number;
};
export type AcpReplayAppendInput = {
  session: { sessionId: string; sessionKey: string; runId?: string };
  events: Array<{ update: SessionUpdate; createdAt: number; at: number }>;
};
export type AcpReplayWorkerOperations = {
  "acpReplay.start": { input: AcpReplayStartInput; output: void };
  "acpReplay.append": { input: AcpReplayAppendInput; output: void };
  "acpReplay.incomplete": {
    input: { sessionId: string; sessionKey: string; now: number };
    output: void;
  };
  "acpReplay.read": { input: AcpReplayLookup; output: AcpEventLedgerReplay };
  "acpReplay.sessionKey": { input: { sessionId: string }; output: string | undefined };
};
