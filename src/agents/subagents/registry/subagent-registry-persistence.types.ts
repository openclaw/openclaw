import type { createDeferredCore } from "../../../shared/deferred.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { DomainScope } from "../../../state/openclaw-state-worker-store.types.js";
import type { SubagentRunMutation } from "./subagent-registry-mutation.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type SubagentRegistryWriteFailure = Error & {
  readonly outcome: "not-committed" | "committed" | "unknown";
  readonly publication?: "published" | "superseded";
};

export type PendingRegistryWrite = {
  runIds: ReadonlySet<string>;
  admission: OpenClawStateWorkerContext["admission"];
  settled: ReturnType<typeof createDeferredCore<void>>;
  uncertain?: SubagentRegistryWriteFailure;
  finishReadback?: () => void;
  onReconciled?: (
    rows: ReadonlyMap<string, SubagentRunRecord>,
    context: OpenClawStateWorkerContext,
  ) => void;
  killClaim?: SubagentRunRecord;
  rekeys?: Array<{
    from: string;
    to: string;
    owner: object;
    sourceIdentity: string;
    destinationIdentity: string;
  }>;
};

export type RegistrySourceQueue = {
  admission: OpenClawStateWorkerContext["admission"];
  tails: Map<string, Promise<void>>;
  restore?: Promise<void>;
};

export type SubagentRegistryWriteAuthority = {
  assertCurrent: () => void;
  assertDatabase: () => void;
};

export type SubagentRunMutationOptions<P extends SubagentRunMutation<unknown>> = {
  runs?: Map<string, SubagentRunRecord>;
  deleteOnly?: boolean;
  preparedRows?: () => ReadonlyMap<string, SubagentRunRecord>;
  context?: OpenClawStateWorkerContext;
  assertCurrent?: () => void;
  pendingKillClaim?: SubagentRunRecord;
  onCommitted?: (value: P["value"]) => void;
  onUncertain?: () => void;
  onReconciled?: (
    rows: ReadonlyMap<string, SubagentRunRecord>,
    context: OpenClawStateWorkerContext,
  ) => void;
  onPublished?: (
    postimages: ReadonlyMap<string, SubagentRunRecord | null>,
    value: P["value"],
  ) => void;
  commit?: (
    planned: P,
    authority: SubagentRegistryWriteAuthority,
  ) => Promise<SubagentRunMutation<P["value"]>>;
};

export type SubagentRegistryWorkerWrite<T> = {
  writeId: string;
  assertCurrent: () => void;
} & (
  | {
      kind: "registry";
      execute: (scope: DomainScope) => Promise<unknown>;
      decode: (value: unknown) => T;
      terminalEvents: SubagentRunMutation<unknown>["terminalEvents"];
    }
  | {
      kind: "completion" | "requester";
      execute: (scope: DomainScope) => Promise<T | undefined>;
      decodeCommitted: (value: unknown, transferred?: true) => T;
    }
);
