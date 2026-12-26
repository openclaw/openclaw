import { vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import * as history from "../config/sessions/session-transcript-worker-runtime.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { createSessionRowProjection } from "./session-row-projection.js";

export async function createTestProjection(
  params: Parameters<typeof createSessionRowProjection>[0],
) {
  const projection = await createSessionRowProjection(params);
  return Object.assign(projection, { [Symbol.dispose]: () => projection.dispose() });
}

export async function acquireIncognitoInput(agentId: string, sessionKey: string, path: string) {
  const owner = memorySessionActorOwners.read({ agentId, path });
  const actor = await owner?.acquireExisting(sessionKey, {
    assertCurrent() {},
    assertReadable() {},
  });
  if (!owner || !actor) {
    throw new Error("Incognito fixture was not acquired");
  }
  let retired = false;
  const authority = {
    assertCurrent() {
      if (retired) {
        throw new Error("agent input admission no longer owns this run");
      }
    },
    authorize() {},
  };
  const binding = { actor, agentId, path, authority };
  return {
    binding,
    closeSession: () => owner.closeSession(sessionKey),
    run: (emit: () => void) => runWithSessionActorStorage(binding, emit),
    release() {
      retired = true;
      return actor.release();
    },
  };
}

export function holdSubagentExecution(runId: string, sessionKey: string) {
  const claim = claimAgentRunContext(runId, { sessionKey }, { trackOwner: true });
  if (!claim) {
    throw new Error("Expected a current execution claim for the controlled child fixture");
  }
  return { [Symbol.dispose]: () => releaseAgentRunContext(runId, claim) };
}

export function holdForeground() {
  const release = retainSessionListForegroundWork();
  return Object.assign(release, { [Symbol.dispose]: release });
}

export function seedRow(
  query: string | { agentId: string; key: string; storePath?: string },
  entry: SessionEntry,
) {
  const { key, ...scope } = typeof query === "string" ? { agentId: "main", key: query } : query;
  return replaceSessionEntrySync({ ...scope, sessionKey: key }, entry);
}

export function watchRowFacts(
  wrap: (
    owner: history.SessionHistoryWorkerDatabase,
  ) => history.SessionHistoryWorkerDatabase["readRowFacts"],
  once = false,
) {
  return watchHistoryOwners((owner) => ({ ...owner, readRowFacts: wrap(owner) }), once);
}

function watchHistoryOwners(
  wrap: (owner: history.SessionHistoryWorkerDatabase) => history.SessionHistoryWorkerDatabase,
  once = false,
) {
  const read = history.withSessionHistoryWorkerDatabases;
  const observe: typeof read = (targets, consume, lane) =>
    read(targets, (owners) => consume(owners.map(wrap)), lane);
  const spy = vi.spyOn(history, "withSessionHistoryWorkerDatabases");
  return once ? spy.mockImplementationOnce(observe) : spy.mockImplementation(observe);
}

export function waitForRead(
  gate: Promise<unknown>,
  pending: Promise<unknown>,
  signal: AbortSignal,
  message: string,
) {
  return withinTest(awaitGateBeforeSettlement(gate, pending, message), signal);
}
