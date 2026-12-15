import path from "node:path";
import { afterAll, afterEach, beforeEach } from "vitest";
import type { WorkerLiveEventParams as Params } from "../../../packages/gateway-protocol/src/schema.js";
import { drainStoreWriterQueuesForTest } from "../../../test/helpers/promise.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
  type SessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import {
  onAgentRuntimeEvent,
  type AgentEventRuntimePayload as Event,
} from "../../infra/agent-events.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { SQLITE_SESSION_WRITER_QUEUES } from "../../state/openclaw-agent-write-admission-state.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { trajectoryLogQueue, trajectoryLogPath } from "../../trajectory/runtime-log.js";
import type { WorkerConnectionIdentity as Identity } from "./connection-identity.js";
import { createWorkerConnectionIdentity } from "./connection-identity.test-support.js";
import { createWorkerLiveEventReceiver } from "./live-events.js";
import { prepareWorkerTurnTranscriptSource } from "./worker-turn-transcript-target.js";

export const SID = "session-worker-live";
export const KEY = "agent:main:worker-live";
export const EPOCH = 7;
export const RUN = "run-worker-live";
export const LOCAL = { agentId: "main", sessionId: SID, sessionKey: KEY };
function connectionIdentity(n?: number): Identity {
  const suffix = n === undefined ? "worker-live" : `farm-${n}`;
  const environmentId = n === undefined ? "environment-live" : `environment-${suffix}`;
  const turnClaim: NonNullable<Identity["turnClaim"]> = {
    sessionId: `session-${suffix}`,
    claimId: `claim-${suffix}`,
    runId: `run-${suffix}`,
    placementGeneration: 4,
    owner: { kind: "worker", environmentId, ownerEpoch: EPOCH },
  };
  return createWorkerConnectionIdentity(turnClaim, {
    credentialHash: ["credential", "hash", "live"].join("-"),
    bundleHash: "b".repeat(64),
    protocolFeatures: ["worker-live-event-v1"],
  });
}
export const ID = connectionIdentity();
export const farmIdentity = (n: number) => connectionIdentity(n);

export const msg = (seq: number, delta = "hello", ack = 0, runId = RUN, epoch = EPOCH): Params => ({
  ...live(seq, { kind: "assistant", payload: { text: delta, delta } }, runId),
  runEpoch: epoch,
  lastAckedSeq: ack,
});

export function live(seq: number, event: Params["event"], runId = RUN): Params {
  return { runEpoch: EPOCH, lastAckedSeq: seq - 1, seq, runId, event };
}

export type WireEvent = Params["event"];
type Payload<K extends WireEvent["kind"]> = Extract<WireEvent, { kind: K }>["payload"];
export const tool = (payload: Payload<"tool">): WireEvent => ({ kind: "tool", payload });
export const approval = (payload: Payload<"approval">): WireEvent => ({
  kind: "approval",
  payload,
});
export const lifecycle = (payload: Payload<"lifecycle">): WireEvent => ({
  kind: "lifecycle",
  payload,
});

export async function captureWorkerTranscriptSource(target: SessionTranscriptRuntimeTarget) {
  const entry = loadSessionEntry(target);
  if (!entry || entry.sessionId !== target.sessionId) {
    throw new Error("expected admitted worker session");
  }
  const sessionTarget = {
    ...captureSessionTranscriptTargetBinding(target),
    expectedLifecycleRevision: entry.lifecycleRevision,
    expectedWriterRunId: entry.activeWriterRunId,
  };
  const authority = await prepareWorkerTurnTranscriptSource(sessionTarget);
  return { sessionTarget, receiptAuthority: authority, release: () => authority.release() };
}

export function useWorkerLiveReceiver(label: string) {
  const sessionDirs = useSessionStoreTempDirs(afterAll, `openclaw-worker-live-${label}-`);
  let source: Awaited<ReturnType<typeof captureWorkerTranscriptSource>>;
  let rx: ReturnType<typeof createWorkerLiveEventReceiver>;
  let events: Event[];
  let unsubscribe: () => void;
  beforeEach(async () => {
    const storePath = path.join(sessionDirs.make(), "agents", "main", "sessions", "sessions.json");
    const target = { ...LOCAL, storePath };
    await upsertSessionEntryCore(target, {
      sessionId: LOCAL.sessionId,
      updatedAt: 10,
      lifecycleRevision: `live-${label}-10`,
      activeWriterRunId: RUN,
    });
    source = await captureWorkerTranscriptSource(target);
    setRuntimeConfigSnapshot({ session: { store: storePath } });
    rx = createWorkerLiveEventReceiver();
    events = [];
    unsubscribe = onAgentRuntimeEvent((event) => events.push(event));
  });
  afterEach(async () => {
    unsubscribe();
    rx.clear();
    await source.release();
    clearRuntimeConfigSnapshot();
    await drainStoreWriterQueuesForTest(SQLITE_SESSION_WRITER_QUEUES, `live ${label} test cleanup`);
    closeOpenClawAgentDatabasesForTest();
  });
  return {
    get rx() {
      return rx;
    },
    get events() {
      return events;
    },
    apply: (request: Params) => rx.apply({ identity: ID, request, source, readAckedSeq: () => 0 }),
  };
}

export function holdWorkerTrajectoryWriter(storePath: string, sessionId = SID) {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const done = trajectoryLogQueue.enqueue(
    trajectoryLogPath(
      resolveOpenClawAgentSqlitePath(
        toDatabaseOptions(resolveSqliteReadScope({ agentId: "main", storePath })),
      ),
      sessionId,
    ),
    async () => {
      entered.resolve();
      await release.promise;
    },
  );
  return { entered: entered.promise, release: release.resolve, done };
}

export async function seedWorkerLiveSession(storePath: string, n: number, updatedAt = 20) {
  const target = {
    agentId: "main",
    sessionId: `session-farm-${n}`,
    sessionKey: `agent:main:farm-${n}`,
    storePath,
  };
  await upsertSessionEntryCore(target, {
    sessionId: target.sessionId,
    updatedAt,
    lifecycleRevision: `farm-lifecycle-${n}-${updatedAt}`,
    activeWriterRunId: `run-farm-${n}`,
  });
  return captureWorkerTranscriptSource(target);
}

export const farmEvent = (n: number, seq: number, event: Params["event"]): Params =>
  live(seq, event, `run-farm-${n}`);
