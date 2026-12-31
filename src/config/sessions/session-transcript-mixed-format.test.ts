import path from "node:path";
import { afterAll, afterEach, assert, expect, it } from "vitest";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { parseSqliteSessionFileMarker } from "./legacy-sqlite-marker.js";
import {
  createSessionEntryWithTranscript,
  forkSessionFromParentTranscript,
} from "./session-accessor.entry-mutation.js";
import { withoutHostSql } from "./session-accessor.observation.test-support.js";
import { loadSessionEntry, replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import { prepareSessionForkTranscript } from "./session-accessor.sqlite-parent-session.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { loadSessionTranscriptEvents } from "./session-transcript-events.js";
import { createExactAssistantMessage } from "./transcript-message.test-support.js";
import { isTranscriptV2 } from "./transcript-v2-read.js";

type Format = "v1" | "v2";
type TranscriptScope = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
};

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-mixed-format-fork-");

function fixture(crossStore: boolean) {
  const root = sessionDirs.make();
  const storePath = path.join(root, "source.sqlite");
  const childAgentId = crossStore ? "work" : "main";
  return {
    parent: {
      agentId: "main",
      sessionId: "mixed-parent",
      sessionKey: "agent:main:mixed-parent",
      storePath,
    },
    child: {
      agentId: childAgentId,
      sessionId: "mixed-child",
      sessionKey: `agent:${childAgentId}:mixed-child`,
      storePath: crossStore ? path.join(root, "target.sqlite") : storePath,
    },
  };
}

afterEach(() => clearRuntimeConfigSnapshot());

function selectStorage(format: Format) {
  setRuntimeConfigSnapshot({ session: { transcriptStorage: format } });
}

function expectFormat(scope: TranscriptScope, format: Format) {
  const resolved = resolveSqliteTranscriptScope(scope);
  expect(resolved.agentId).toBe(scope.agentId);
  expect(resolved.path).toBe(scope.storePath);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  expect(isTranscriptV2(database.db, scope.sessionId)).toBe(format === "v2");
}

async function seedTranscript(scope: TranscriptScope, format: Format) {
  selectStorage(format);
  const created = await withoutHostSql(() =>
    createSessionEntryWithTranscript(scope, () => ({
      ok: true,
      entry: { sessionId: scope.sessionId, updatedAt: 1 },
    })),
  );
  expect(created).toMatchObject({ ok: true, entry: { sessionId: scope.sessionId } });
  const session = await SessionManager.openAsync(scope);
  await session.appendMessageAsync({ role: "user", content: "Shared question", timestamp: 1 });
  const leafId = await session.appendMessageAsync(
    createExactAssistantMessage({ text: "Shared answer" }),
  );
  expectFormat(scope, format);
  expect(await loadSessionTranscriptEvents(scope)).toMatchObject([
    { type: "session", id: scope.sessionId },
    { type: "message", message: { role: "user", content: "Shared question" } },
    {
      type: "message",
      id: leafId,
      message: { role: "assistant", content: [{ type: "text", text: "Shared answer" }] },
    },
  ]);
  return leafId;
}

async function reopenUnderPolicy(scope: TranscriptScope, format: Format) {
  selectStorage(format);
  const result = await withoutHostSql(() =>
    createSessionEntryWithTranscript(scope, ({ existingEntry }) => {
      assert(existingEntry?.sessionId === scope.sessionId);
      return { ok: true, entry: existingEntry };
    }),
  );
  expect(result).toMatchObject({ ok: true, entry: { sessionId: scope.sessionId } });
  return SessionManager.openAsync(scope);
}

function forkRequest(parent: TranscriptScope, child: TranscriptScope) {
  const parentEntry = loadSessionEntry(parent);
  assert(parentEntry?.sessionId === parent.sessionId);
  return {
    agentId: parent.agentId,
    parentEntry,
    parentSessionKey: parent.sessionKey,
    sessionKey: child.sessionKey,
    storePath: parent.storePath,
    targetSessionId: child.sessionId,
    ...(child.storePath !== parent.storePath ? { targetStorePath: child.storePath } : {}),
  };
}

async function createPreparedFork(
  parent: TranscriptScope,
  child: TranscriptScope,
  format: Format,
  options: { afterPreparation?: () => void; commitGuard?: () => void } = {},
) {
  selectStorage(format);
  const request = forkRequest(parent, child);
  return withoutHostSql(() =>
    createSessionEntryWithTranscript(
      child,
      async () => {
        const prepared = await prepareSessionForkTranscript(request);
        assert(prepared.status === "prepared");
        options.afterPreparation?.();
        return {
          ok: true,
          entry: {
            sessionId: prepared.transcript.sessionId,
            sessionFile: prepared.transcript.sessionFile,
            updatedAt: 1,
          },
          transcriptEvents: prepared.events,
        };
      },
      { commitGuard: options.commitGuard },
    ),
  );
}

it.each([
  { source: "v1", destination: "v2", crossStore: false },
  { source: "v2", destination: "v1", crossStore: false },
  { source: "v1", destination: "v2", crossStore: true },
  { source: "v2", destination: "v1", crossStore: true },
  { source: "v2", destination: "v2", crossStore: true },
] as const)(
  "creates an independent $source → $destination fork and keeps both formats writable after policy reversal (crossStore=$crossStore)",
  async ({ source, destination, crossStore }) => {
    const { parent, child } = fixture(crossStore);
    const inheritedLeafId = await seedTranscript(parent, source);
    const parentBefore = await loadSessionTranscriptEvents(parent);

    expect(await createPreparedFork(parent, child, destination)).toMatchObject({
      ok: true,
      entry: { sessionId: child.sessionId },
      sessionFile: child.sessionKey,
    });
    const childBefore = await loadSessionTranscriptEvents(child);
    expect(childBefore[0]).toMatchObject({ type: "session", id: child.sessionId });
    const childHeader = childBefore[0];
    assert(
      typeof childHeader === "object" && childHeader !== null && "parentSession" in childHeader,
    );
    assert(typeof childHeader.parentSession === "string");
    expect(parseSqliteSessionFileMarker(childHeader.parentSession)).toMatchObject({
      agentId: parent.agentId,
      sessionId: parent.sessionId,
      storePath: parent.storePath,
    });
    expect(childBefore.slice(1)).toEqual(parentBefore.slice(1));
    expect(await loadSessionTranscriptEvents(parent)).toEqual(parentBefore);
    expectFormat(parent, source);
    expectFormat(child, destination);

    const reopenedParent = await reopenUnderPolicy(parent, source === "v1" ? "v2" : "v1");
    expect(await loadSessionTranscriptEvents(parent)).toEqual(parentBefore);
    expectFormat(parent, source);
    const parentTailId = await reopenedParent.appendMessageAsync({
      role: "user",
      content: "Parent only after policy reversal",
      timestamp: 2,
    });
    const parentAfter = await loadSessionTranscriptEvents(parent);
    expect(parentAfter.slice(0, -1)).toEqual(parentBefore);
    expect(parentAfter.at(-1)).toMatchObject({
      id: parentTailId,
      parentId: inheritedLeafId,
      message: { role: "user", content: "Parent only after policy reversal" },
    });
    expect(await loadSessionTranscriptEvents(child)).toEqual(childBefore);

    const reopenedChild = await reopenUnderPolicy(child, destination === "v1" ? "v2" : "v1");
    expect(await loadSessionTranscriptEvents(child)).toEqual(childBefore);
    expectFormat(child, destination);
    const childTailId = await reopenedChild.appendMessageAsync({
      role: "user",
      content: "Child only after policy reversal",
      timestamp: 3,
    });
    const childAfter = await loadSessionTranscriptEvents(child);
    expect(childAfter.slice(0, -1)).toEqual(childBefore);
    expect(childAfter.at(-1)).toMatchObject({
      id: childTailId,
      parentId: inheritedLeafId,
      message: { role: "user", content: "Child only after policy reversal" },
    });
    expect(await loadSessionTranscriptEvents(parent)).toEqual(parentAfter);
    expectFormat(parent, source);
    expectFormat(child, destination);
  },
);

it("rejects a prepared V1 → V2 creation without publishing history or V2 ownership, then retries with fresh history", async () => {
  const { parent, child } = fixture(false);
  await seedTranscript(parent, "v1");
  const before = await loadSessionTranscriptEvents(parent);
  let publicationAllowed = true;
  await expect(
    createPreparedFork(parent, child, "v2", {
      afterPreparation: () => {
        publicationAllowed = false;
      },
      commitGuard: () => {
        if (!publicationAllowed) {
          throw new Error("fork publication withdrawn");
        }
      },
    }),
  ).rejects.toThrow("fork publication withdrawn");
  expect(loadSessionEntry(child)).toBeUndefined();
  expect(await loadSessionTranscriptEvents(child)).toEqual([]);
  expectFormat(child, "v1");
  expect(await loadSessionTranscriptEvents(parent)).toEqual(before);
  expectFormat(parent, "v1");

  const parentSession = await SessionManager.openAsync(parent);
  await parentSession.appendMessageAsync({
    role: "user",
    content: "Fresh retry context",
    timestamp: 2,
  });
  const currentParent = await loadSessionTranscriptEvents(parent);
  expect(await createPreparedFork(parent, child, "v2")).toMatchObject({ ok: true });
  const retried = await loadSessionTranscriptEvents(child);
  expect(retried.slice(1)).toEqual(currentParent.slice(1));
  expect(retried.at(-1)).toMatchObject({ message: { content: "Fresh retry context" } });
  expectFormat(parent, "v1");
  expectFormat(child, "v2");
});

it.each([false, true])(
  "replays a V2 → V1 worker fork after rejection and later independent writes without copying again (crossStore=%s)",
  async (crossStore) => {
    const { parent, child } = fixture(crossStore);
    await seedTranscript(parent, "v2");
    selectStorage("v1");
    const request = forkRequest(parent, child);
    await expect(
      forkSessionFromParentTranscript({
        ...request,
        commitGuard() {
          throw new Error("worker fork withdrawn");
        },
      }),
    ).rejects.toThrow("worker fork withdrawn");
    expect(await loadSessionTranscriptEvents(child)).toEqual([]);
    expectFormat(child, "v1");

    const created = await withoutHostSql(() => forkSessionFromParentTranscript(request));
    expect(created).toMatchObject({
      status: "created",
      transcript: { sessionId: child.sessionId, sessionFile: child.sessionKey },
    });
    const copied = await loadSessionTranscriptEvents(child);
    const source = await loadSessionTranscriptEvents(parent);
    expect(copied.slice(1)).toEqual(source.slice(1));
    expectFormat(parent, "v2");
    expectFormat(child, "v1");
    await replaceSessionEntry(child, {
      sessionId: child.sessionId,
      sessionFile: child.sessionKey,
      updatedAt: 1,
    });

    const parentSession = await reopenUnderPolicy(parent, "v1");
    await parentSession.appendMessageAsync({
      role: "user",
      content: "Later source history",
      timestamp: 2,
    });
    const parentAfter = await loadSessionTranscriptEvents(parent);
    expect(await loadSessionTranscriptEvents(child)).toEqual(copied);
    const childSession = await reopenUnderPolicy(child, "v2");
    await childSession.appendMessageAsync({
      role: "user",
      content: "Child retry tail",
      timestamp: 3,
    });
    const committed = await loadSessionTranscriptEvents(child);
    expect(committed.slice(0, -1)).toEqual(copied);
    expect(committed.at(-1)).toMatchObject({ message: { content: "Child retry tail" } });

    expect(await withoutHostSql(() => forkSessionFromParentTranscript(request))).toEqual(created);
    expect(await loadSessionTranscriptEvents(child)).toEqual(committed);
    expect(await loadSessionTranscriptEvents(parent)).toEqual(parentAfter);
    expectFormat(parent, "v2");
    expectFormat(child, "v1");
  },
);
