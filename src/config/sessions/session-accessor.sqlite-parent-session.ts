import { randomUUID } from "node:crypto";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import type {
  ForkSessionEntryFromParentTargetParams,
  ForkSessionEntryFromParentTargetResult,
  ForkSessionFromParentTranscriptParams,
  ForkSessionFromParentTranscriptResult,
  SessionParentForkDecision,
} from "./session-accessor.sqlite-contract.js";
import {
  buildForkedChildTranscriptEvents,
  estimateParentForkPromptTokens,
  planParentForkDecision,
  resolveParentForkContextSource,
  resolveParentForkSourceTranscript,
  resolveParentForkLimitDecision,
  type ParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import {
  formatLegacySqliteSessionMarkerForScope,
  prepareSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
  type SessionActorStorageBinding,
} from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import type { SessionTranscriptContextSelection } from "./session-history-read.types.js";
import {
  forkMemorySessionEntryFromParent,
  readMemoryParentForkSource,
} from "./session-parent-fork-memory.js";
import {
  forkParentEntryInWorker,
  forkParentTranscriptInWorker,
  prepareSharedParentForkInWorker,
} from "./session-parent-fork.js";
import type { ParentForkEntryPatch, ParentForkEntryParams } from "./session-parent-fork.types.js";
import type { SessionSharedForkIntent } from "./session-shared-fork.js";
import { loadSessionTranscriptEvents } from "./session-transcript-events.js";
import { withSessionTranscriptHydrationCaller } from "./session-transcript-hydration-caller.js";
import { prepareSessionTranscriptHydration } from "./session-transcript-hydration.js";
import { recoverSessionTranscriptProjection } from "./session-transcript-projection-recovery.js";
import { isRebuildingSessionTranscript } from "./session-transcript-projection-unavailable.js";
import { hasSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import { newTranscriptStorage } from "./transcript-storage-policy.js";
import type { SessionEntry } from "./types.js";

const PROJECTION_RECOVERY_TIMEOUT_MS = 30_000;

export async function prepareSessionForkTranscript(
  input: ForkSessionFromParentTranscriptParams & {
    sessionActor?: SessionActorStorageBinding;
    contextOnly?: boolean;
  },
): Promise<
  | { status: "missing-parent" }
  | { status: "failed" }
  | { status: "too-large"; decision: Extract<SessionParentForkDecision, { status: "skip" }> }
  | {
      status: "prepared";
      transcript: { sessionId: string; sessionFile: string };
      events: ReturnType<typeof buildForkedChildTranscriptEvents>;
      sharedFork?: SessionSharedForkIntent;
    }
> {
  const memory = getSessionActorStorageBinding({ sessionActor: input.sessionActor });
  const assertCurrent = () => input.commitGuard?.();
  const authority = { assertCurrent, authorize() {} };
  const scope = { ...input, sessionKey: input.parentSessionKey };
  if (!memory && captureSessionActorStorageOwner(scope, authority)) {
    return (
      (await withSessionActorStorage(
        scope,
        {
          authority,
          lifetime: { assertCurrent, assertReadable: assertCurrent },
        },
        (selected) => prepareSessionForkTranscript({ ...input, sessionActor: selected }),
      )) ?? { status: "missing-parent" as const }
    );
  }
  if (!input.parentEntry.sessionId) {
    return { status: "missing-parent" as const };
  }
  const { commitGuard, sessionActor: _sessionActor, ...data } = input;
  const params = { ...structuredClone(data), commitGuard };
  const transcriptStorage = newTranscriptStorage();
  params.commitGuard?.();
  const memorySource = memory ? await readMemoryParentForkSource(params, memory) : undefined;
  if (memory && !memorySource) {
    return { status: "missing-parent" as const };
  }
  const resolved =
    memorySource?.scope ??
    (await prepareSqliteScope({
      agentId: params.agentId,
      sessionKey: params.parentSessionKey,
      storePath: params.storePath,
    }));
  const sourceScope = {
    ...resolved,
    sessionKey: normalizeStoreSessionKey(params.parentSessionKey),
    sessionId: params.parentEntry.sessionId,
    storePath: resolved.path ?? params.storePath,
  };
  const sessionId = params.targetSessionId ?? randomUUID();
  let source: ParentForkSourceTranscript | null = null;
  if (memorySource) {
    source = memorySource.source;
  } else {
    const target =
      params.targetStorePath || transcriptStorage === "v2"
        ? await prepareSqliteScope({
            sessionKey: params.sessionKey,
            storePath: params.targetStorePath ?? params.storePath,
          })
        : undefined;
    if (
      transcriptStorage === "v2" &&
      !isIncognitoSessionKey(params.sessionKey) &&
      !hasSessionTranscriptReadFence() &&
      target !== undefined &&
      target.path === resolved.path &&
      target.agentId === resolved.agentId
    ) {
      const shared = await prepareSharedParentForkInWorker({
        agentId: resolved.agentId,
        storePath: sourceScope.storePath,
        sessionKey: sourceScope.sessionKey,
        sessionId: sourceScope.sessionId,
        targetSessionId: sessionId,
        forkFrom: params.forkFrom,
        ...(params.enforceTokenLimit
          ? { limit: { parentEntry: params.parentEntry, maxTokens: params.maxTokens } }
          : {}),
        commitGuard: params.commitGuard,
      });
      if (shared) {
        if ("decision" in shared) {
          return { status: "too-large", decision: shared.decision };
        }
        return {
          status: "prepared",
          transcript: { sessionId, sessionFile: params.sessionKey },
          ...shared,
        };
      }
    }
    const { readRestoredSessionTranscript } = await import("./session-cold-storage-read.js");
    const read = async (selection?: SessionTranscriptContextSelection) => {
      const hydration = withSessionTranscriptHydrationCaller("parent-fork", () =>
        prepareSessionTranscriptHydration(sourceScope, selection),
      );
      const prepared = await readRestoredSessionTranscript(sourceScope, hydration.read, {
        assertCurrent: params.commitGuard,
      });
      hydration.assertCurrent();
      return prepared;
    };
    const readContext = async () => {
      const selection = { compaction: true, forkFrom: params.forkFrom ?? "current" } as const;
      try {
        return await read(selection);
      } catch (error) {
        if (!isRebuildingSessionTranscript(error, sourceScope)) {
          throw error;
        }
        const deadline = AbortSignal.timeout(PROJECTION_RECOVERY_TIMEOUT_MS);
        try {
          await recoverSessionTranscriptProjection(sourceScope, deadline, () =>
            params.commitGuard?.(),
          );
        } catch (recoveryError) {
          if (!deadline.aborted) {
            throw recoveryError;
          }
        }
        params.commitGuard?.();
        return await read(selection);
      }
    };
    let snapshot = await (params.contextOnly ? readContext() : read());
    if (snapshot.kind === "bounded") {
      source = resolveParentForkContextSource(snapshot.snapshot);
      if (!source) {
        snapshot = await read();
      }
    }
    if (snapshot.kind !== "bounded") {
      source = resolveParentForkSourceTranscript(snapshot.snapshot.events, params.forkFrom);
    }
  }
  params.commitGuard?.();
  if (!source) {
    return { status: "failed" as const };
  }
  const decision = resolveParentForkLimitDecision(params, source);
  if (decision) {
    return { status: "too-large" as const, decision };
  }
  return {
    status: "prepared" as const,
    transcript: {
      sessionId,
      sessionFile: params.sessionKey,
    },
    events: buildForkedChildTranscriptEvents({
      parentSessionFile: formatLegacySqliteSessionMarkerForScope({ ...resolved, ...sourceScope }),
      source,
      targetSessionId: sessionId,
    }),
  };
}

export async function forkSessionTranscriptFromParent(
  params: ForkSessionFromParentTranscriptParams,
): Promise<ForkSessionFromParentTranscriptResult> {
  const assertCurrent = () => params.commitGuard?.();
  const authority = { assertCurrent, authorize() {} };
  const scope = { ...params, sessionKey: params.parentSessionKey };
  if (captureSessionActorStorageOwner(scope, authority)) {
    const prepared = await prepareSessionForkTranscript(params);
    if (prepared.status !== "prepared") {
      return prepared;
    }
    const target = {
      sessionKey: params.sessionKey,
      storePath: params.targetStorePath ?? params.storePath,
    };
    return (
      (await withSessionActorStorage(
        target,
        {
          authority,
          lifetime: { assertCurrent, assertReadable: assertCurrent },
          create: true,
        },
        async (memory) =>
          readSessionActorStorageResult(
            await memory.actor.storage.mutate(
              {
                type: "session.parentFork.transcript",
                input: { sessionId: prepared.transcript.sessionId, events: prepared.events },
              },
              memory.authority,
            ),
          ),
      )) ?? { status: "failed" }
    );
  }
  return forkParentTranscriptInWorker(params);
}

export async function forkSessionEntryFromParentTarget(
  params: ForkSessionEntryFromParentTargetParams,
): Promise<ForkSessionEntryFromParentTargetResult> {
  return forkSessionEntryFromParentTargetWithPatch(params);
}

export async function forkSessionEntryFromParentTargetWithPatch(
  params: ParentForkEntryParams & { commitGuard?: () => void; signal?: AbortSignal },
  patch?: ParentForkEntryPatch,
): Promise<ForkSessionEntryFromParentTargetResult> {
  const memory = forkMemorySessionEntryFromParent(params, patch);
  if (memory) {
    return memory;
  }
  return forkParentEntryInWorker(params, patch);
}

export async function resolveSessionParentForkDecision(params: {
  parentEntry: SessionEntry;
  parentSessionKey?: string;
  storePath: string;
}): Promise<SessionParentForkDecision> {
  const parentSessionId =
    typeof params.parentEntry.sessionId === "string" ? params.parentEntry.sessionId : "";
  if (parentSessionId.length === 0) {
    return planParentForkDecision(params.parentEntry);
  }
  const parentEntry = structuredClone(params.parentEntry);
  const authority = { assertCurrent() {}, authorize() {} };
  const scope = { ...params, sessionKey: params.parentSessionKey, sessionId: parentSessionId };
  const captured = captureSessionActorStorageOwner(scope, authority);
  const source = captured
    ? ((await withSessionActorStorage(
        scope,
        {
          authority,
          lifetime: {
            assertCurrent: () => authority.assertCurrent(),
            assertReadable: () => authority.assertCurrent(),
          },
        },
        (memory) =>
          memory.actor.storage.read(
            {
              type: "session.parentFork.source",
              input: { sessionId: parentSessionId },
            },
            memory.authority,
          ),
      )) ?? null)
    : resolveParentForkSourceTranscript(
        await withSessionTranscriptHydrationCaller("parent-fork", () =>
          loadSessionTranscriptEvents({
            storePath: params.storePath,
            sessionId: parentSessionId,
          }),
        ),
      );
  return planParentForkDecision(parentEntry, estimateParentForkPromptTokens(source));
}
