import type { AcpSessionControlConstraint } from "../acp/runtime/session-meta-control.types.js";
import type { SessionEntryCurrentSource } from "../config/sessions/session-entry-current.types.js";
import type { SessionWatchCursorProvenance } from "../state/session-watch-cursor-provenance.js";
import type {
  SessionStateEventInput,
  SessionStateEventRow,
  SessionStateNotice,
} from "./session-state-events.kernel.js";
import type { SessionStateSweepAddress } from "./session-state-events.types.js";
import type { SessionUpstreamLink } from "./session-upstream-links.kernel.js";

export type SessionStateWatchAddress = {
  targetSessionKey: string;
  watcherStorePath: string | null;
};

export type SessionStateEventWrite = {
  event: SessionStateEventInput;
  now: number;
  onlyIfWatched?: boolean;
  expectedUpstream?: SessionUpstreamLink;
  acpControl?: AcpSessionControlConstraint;
  sessionEntryCurrentSource?: SessionEntryCurrentSource;
};

export type SessionStateWorkerOperations = {
  "sessionState.cleanup": {
    input:
      | { kind: "reset"; sessionKey: string }
      | { kind: "delete"; sessionKey: string; agentId: string };
    output: void;
  };
  "sessionState.sweep": {
    input: {
      cursors: readonly SessionStateSweepAddress[];
      now: number;
    };
    output: SessionStateNotice[];
  };
  "sessionState.registerWatch": {
    input: {
      watcherSessionKey: string;
      watcherStorePath: string;
      targetSessionKey: string;
      targetAgentId: string;
      provenance: SessionWatchCursorProvenance;
      now: number;
      sessionEntryCurrentSources?: readonly SessionEntryCurrentSource[];
    };
    output: { registered: boolean; pendingNotice?: SessionStateNotice };
  };
  "sessionState.consumeAmbient": {
    input: {
      watcherSessionKey: string;
      watcherStorePath: string | null;
      cursors: readonly SessionStateWatchAddress[];
      now: number;
    };
    output: SessionStateNotice[];
  };
  "sessionState.acknowledge": {
    input: {
      watcherSessionKey: string;
      cursors: readonly SessionStateWatchAddress[];
      now: number;
      sessionEntryCurrentSources?: readonly SessionEntryCurrentSource[];
    };
    output: SessionStateNotice[];
  };
  "sessionState.record": {
    input: Omit<SessionStateEventWrite, "event"> & { events: readonly SessionStateEventInput[] };
    output: { rows: SessionStateEventRow[]; notices: SessionStateNotice[] };
  };
  "sessionState.prune": {
    input: { now: number; sessionEntryCurrentSource?: SessionEntryCurrentSource };
    output: void;
  };
};
