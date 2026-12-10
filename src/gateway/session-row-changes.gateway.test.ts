import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { InternalSessionEntry } from "../config/sessions.js";
import type { applySessionEntryTargetOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { projectSessionEntryPatch } from "../config/sessions/session-entry-patch-operation.js";
import type { SessionLifecyclePatchEffects } from "../config/sessions/session-run-lifecycle-projection.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import type { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

const persistence = vi.hoisted(() => ({
  patch: vi.fn<typeof applySessionEntryTargetOperation>(),
  load: vi.fn<typeof loadGatewaySessionEntryReadOnlyInWorker>(),
}));
vi.mock("../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-accessor.js")>()),
  loadSessionEntryReadOnly: vi.fn(),
  readSessionTranscriptWatermark: vi.fn(),
  appendSessionTranscriptReport: vi.fn(async () => ({ ok: true, value: undefined })),
}));
vi.mock("../config/sessions/session-accessor.sqlite-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/session-accessor.sqlite-entry.js")>()),
  applySessionEntryTargetOperation: persistence.patch,
}));
vi.mock("./session-utils-store-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils-store-worker.js")>()),
  loadGatewaySessionEntryReadOnlyInWorker: persistence.load,
}));

const target = {
  sessionKey: "agent:main:owner-publications",
  agentId: "main",
  storePath: "/tmp/owner-publications/sessions.json",
};
let entry: InternalSessionEntry;
let rejectCommit: boolean;
beforeEach(() => {
  setRuntimeConfigSnapshot({}, {});
  entry = { sessionId: "owner-publications", updatedAt: 1_000 };
  rejectCommit = false;
  persistence.load.mockReset().mockImplementation(async ({ cfg }) => ({
    cfg,
    ...target,
    canonicalKey: target.sessionKey,
    storeKeys: [target.sessionKey],
    store: { [target.sessionKey]: entry },
    entry,
    legacyKey: undefined,
  }));
  persistence.patch.mockReset().mockImplementation(async (_target, operation, options) => {
    let effects: SessionLifecyclePatchEffects | undefined;
    const next = projectSessionEntryPatch({
      existing: entry,
      writeBase: entry,
      sessionKey: target.sessionKey,
      operation,
      onLifecycleProjection: (value) => {
        effects = value;
      },
    });
    if (next) {
      if (rejectCommit) {
        throw new Error("commit rejected");
      }
      entry = next;
      options?.onCommitted?.({ ...entry }, undefined, effects);
    }
    return { ...entry };
  });
});

function observeChanges() {
  const changed = vi.fn();
  const facts = vi.fn();
  onTestFinished(sessionChanges.subscribe(changed));
  onTestFinished(sessionChanges.subscribeFacts(facts));
  return { changed, facts };
}

it("publishes lifecycle errors only after an accepted commit", async () => {
  const { changed, facts } = observeChanges();
  const write = (sessionId = entry.sessionId) =>
    persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      event: { sessionId, runId: "row-run", ts: 2_000, data: { phase: "error" } },
    });
  rejectCommit = true;
  await expect(write()).rejects.toThrow("commit rejected");
  expect(changed).not.toHaveBeenCalled();
  expect(facts).not.toHaveBeenCalled();
  rejectCommit = false;
  await write();
  const publication = { ...target, scope: "runtime" };
  expect(changed).toHaveBeenCalledExactlyOnceWith(publication);
  expect(facts).toHaveBeenCalledExactlyOnceWith({ ...publication, facts: { kind: "unchanged" } });
  await write("replaced-generation");
  expect(changed).toHaveBeenCalledTimes(1);
  expect(facts).toHaveBeenCalledTimes(1);
});
