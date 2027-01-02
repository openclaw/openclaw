import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import timers from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  ensureSessionEntrySync,
  rewindSessionToMessage,
  switchSessionBranch,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as completeSessionEntries from "./complete-session-entries.js";
import {
  cleanupManagedOutgoingMediaRecords,
  MANAGED_OUTGOING_IMAGE_ARTIFACT_ID_PREFIX,
  resolveManagedOutgoingMediaArtifactDownload,
} from "./managed-image-attachments.js";
import { createFixture } from "./managed-image-attachments.test-support.js";
import { readManagedImageRecord } from "./managed-image-record-store.js";
import { readSessionMessageCountAsync } from "./session-transcript-readers.js";

const ordering = vi.hoisted(() => ({ afterRead: undefined as (() => Promise<void>) | undefined }));
vi.mock("./session-transcript-readers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-transcript-readers.js")>();
  return {
    ...actual,
    readSessionMessagesWithSourceAsync: async (
      ...args: Parameters<typeof actual.readSessionMessagesWithSourceAsync>
    ) => {
      const result = await actual.readSessionMessagesWithSourceAsync(...args);
      const hook = ordering.afterRead;
      ordering.afterRead = undefined;
      await hook?.();
      return result;
    },
  };
});

const timestamp = "2026-09-04T00:00:00.000Z";
let state: Awaited<ReturnType<typeof createOpenClawTestState>>;

function message(id: string, parentId: string | null, content: unknown, role = "assistant") {
  return { type: "message", id, parentId, timestamp, message: { role, content } };
}
const control = { type: "custom", customType: "branch-control", data: {} };
function chain(prefix: string, count: number, fields: Record<string, unknown>) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    parentId: index === 0 ? "user" : `${prefix}-${index - 1}`,
    timestamp,
    ...fields,
  }));
}

beforeEach(async () => {
  state = await createOpenClawTestState({ label: "managed-branch-retention" });
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
});

afterEach(async () => {
  ordering.afterRead = undefined;
  await state.cleanup();
});

describe("managed attachment branch retention", () => {
  it.each(["after transcript read", "after cleanup", "between hidden-tail pages"] as const)(
    "retains media when the real branch owner restores it %s",
    async (switchAt) => {
      const { stateDir } = state;
      const sessionId = randomUUID();
      const sessionKey = `agent:main:${sessionId}`;
      const scope = {
        agentId: "main",
        sessionId,
        sessionKey,
        storePath: path.join(stateDir, "agents", "main", "sessions", "sessions.json"),
      };
      expect(ensureSessionEntrySync(scope, { sessionId, updatedAt: Date.now() })).toBe(true);
      const body = Buffer.from("synthetic branch-owned media\n");
      const messageId = "attached";
      const { attachmentId, originalPath } = await createFixture(stateDir, {
        attachmentId: randomUUID(),
        sessionKey,
        agentId: "main",
        messageId,
        createdAt: timestamp,
        body,
      });
      const url = `/api/chat/media/outgoing/${encodeURIComponent(sessionKey)}/${attachmentId}/full`;
      const branchMessages = chain(
        "branch",
        switchAt === "after transcript read" ? 0 : 128,
        switchAt === "between hidden-tail pages"
          ? control
          : { type: "message", message: { role: "assistant", content: "branch context" } },
      );
      await replaceTranscriptEvents(scope, [
        { type: "session", version: 3, id: sessionId, timestamp, cwd: stateDir },
        message("root", null, "root"),
        message("user", "root", "make an image", "user"),
        ...branchMessages,
        message(messageId, branchMessages.at(-1)?.id ?? "user", [
          { type: "image", url, openUrl: url },
        ]),
        ...chain("active-control", switchAt === "between hidden-tail pages" ? 130 : 0, control),
      ]);
      await readSessionMessageCountAsync(scope);
      const download = () =>
        resolveManagedOutgoingMediaArtifactDownload({
          sessionKey,
          agentId: "main",
          stateDir,
          artifactId: `${MANAGED_OUTGOING_IMAGE_ARTIFACT_ID_PREFIX}${attachmentId}`,
        });
      if (switchAt !== "between hidden-tail pages") {
        expect(await download()).not.toBeNull();
        expect((await rewindSessionToMessage({ ...scope, entryId: "user" })).status).toBe(
          "created",
        );
      }
      expect(await download()).toBeNull();
      let switched = false;
      const restoreBranch = async () => {
        if (switchAt === "between hidden-tail pages") {
          const manager = await SessionManager.openAsync(scope, stateDir);
          await manager.appendLeafControlAsync({ targetId: messageId, appendParentId: messageId });
          expect(await readSessionMessageCountAsync(scope)).toBe(3);
        } else {
          expect((await switchSessionBranch({ ...scope, leafEntryId: messageId })).status).toBe(
            "created",
          );
        }
        switched = true;
      };
      if (switchAt !== "after cleanup") {
        ordering.afterRead = restoreBranch;
      }
      await cleanupManagedOutgoingMediaRecords({ stateDir, sessionKey });
      expect(switched).toBe(switchAt !== "after cleanup");
      expect(await readManagedImageRecord(attachmentId, stateDir)).not.toBeNull();
      expect(fs.readFileSync(originalPath)).toEqual(body);
      if (switchAt === "after cleanup") {
        expect(await download()).toBeNull();
        await restoreBranch();
      }
      expect(await download()).not.toBeNull();
    },
  );
});

describe("managed attachment fork retention", () => {
  const sessionKey = "agent:main:deleted-original";
  const attachmentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const url = `/api/chat/media/outgoing/${encodeURIComponent(sessionKey)}/${attachmentId}/full`;
  const cleanup = () => cleanupManagedOutgoingMediaRecords({ stateDir: state.stateDir });
  const seedChat = async (
    agentId: string,
    name: string,
    entry: { forkSource?: { sessionKey: string; sessionId: string }; forkedFromParent?: true },
    messageId = "attached",
    storePath = state.statePath("agents", agentId, "sessions", "sessions.json"),
  ) => {
    const sessionId = randomUUID();
    const scope = {
      agentId,
      sessionId,
      sessionKey: `agent:${agentId}:${name}`,
      storePath,
    };
    ensureSessionEntrySync(scope, { sessionId, updatedAt: Date.now(), ...entry });
    await replaceTranscriptEvents(scope, [
      { type: "session", version: 3, id: sessionId, timestamp, cwd: state.stateDir },
      message("user", null, "make an image", "user"),
      message(messageId, "user", [{ type: "image", url, openUrl: url }]),
    ]);
    await readSessionMessageCountAsync(scope);
    const download = () =>
      resolveManagedOutgoingMediaArtifactDownload({
        sessionKey: scope.sessionKey,
        agentId,
        stateDir: state.stateDir,
        artifactId: `${MANAGED_OUTGOING_IMAGE_ARTIFACT_ID_PREFIX}${attachmentId}`,
      });
    return { scope, download };
  };

  beforeEach(async () => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {}, ops: {} } } });
    await createFixture(state.stateDir, {
      attachmentId,
      sessionKey,
      agentId: "main",
      messageId: "attached",
      createdAt: timestamp,
    });
  });

  it.each([
    ["another agent", "ops", { forkSource: { sessionKey, sessionId: "deleted" } }],
    ["a fork recorded before sources were", "main", { forkedFromParent: true }],
    [
      "a fork with a stale source",
      "main",
      { forkSource: { sessionKey: "agent:main:elsewhere", sessionId: "other" } },
    ],
  ] as const)("keeps and serves a file shown by %s", async (_, agentId, entry) => {
    const fork = await seedChat(agentId, "fork", entry);
    await cleanup();
    expect(await readManagedImageRecord(attachmentId, state.stateDir)).not.toBeNull();
    expect(await fork.download()).toMatchObject({ sessionKey: fork.scope.sessionKey });
  });

  it("neither serves nor keeps a file for a chat that did not inherit its message", async () => {
    const unrelated = await seedChat("main", "unrelated", {});
    const copied = await seedChat(
      "main",
      "copied",
      { forkSource: { sessionKey, sessionId: "deleted" } },
      "another-message",
    );
    expect(await unrelated.download()).toBeNull();
    expect(await copied.download()).toBeNull();
    await cleanup();
    expect(await readManagedImageRecord(attachmentId, state.stateDir)).toBeNull();
  });

  it("keeps a file shown by a fork of an agent removed from a shared store's config", async () => {
    const store = state.statePath("shared", "sessions.json");
    const configure = (entries: Record<string, object>) =>
      setRuntimeConfigSnapshot({ agents: { entries }, session: { store } });
    configure({ main: {}, ops: {} });
    await seedChat("main", "other", {}, "another-message", store);
    await seedChat("ops", "unrelated", {}, "another-message");
    await seedChat(
      "ops",
      "fork",
      { forkSource: { sessionKey, sessionId: "deleted" } },
      "attached",
      store,
    );
    configure({ main: {} });
    await cleanup();
    expect(await readManagedImageRecord(attachmentId, state.stateDir)).not.toBeNull();
  });

  it("looks again for forks that a changing chat list hid from one pass", async () => {
    await seedChat("main", "fork", { forkSource: { sessionKey, sessionId: "deleted" } });
    const read = completeSessionEntries.readCompleteSessionEntries;
    using entries = vi.spyOn(completeSessionEntries, "readCompleteSessionEntries");
    entries.mockImplementationOnce(async function* (...args) {
      for await (const row of read(...args)) {
        if (!row.entry.forkSource) {
          yield row;
        }
      }
    });
    await cleanup();
    expect(await readManagedImageRecord(attachmentId, state.stateDir)).not.toBeNull();
  });

  it("keeps pauses within half the interval while checking original chats and forks", async () => {
    const intervalMs = 1200;
    for (const name of ["first", "second", "third"]) {
      await createFixture(state.stateDir, {
        attachmentId: randomUUID(),
        sessionKey: `agent:main:deleted-${name}`,
        agentId: "main",
        messageId: "attached",
        createdAt: timestamp,
      });
      await seedChat(
        "main",
        name,
        { forkSource: { sessionKey, sessionId: "deleted" } },
        "another-message",
      );
    }
    const pauses: number[] = [];
    using delays = vi.spyOn(timers, "setTimeout");
    delays.mockImplementation(async (ms) => {
      pauses.push(ms ?? 0);
      return undefined as never;
    });
    await cleanupManagedOutgoingMediaRecords({
      stateDir: state.stateDir,
      scheduledSweep: { intervalMs, signal: new AbortController().signal },
    });
    expect(pauses.length).toBeGreaterThan(3);
    expect(pauses.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(intervalMs / 2);
    expect(await readManagedImageRecord(attachmentId, state.stateDir)).toBeNull();
  });

  it("deletes nothing after the sweep is stopped while it looks for forks", async () => {
    await seedChat("main", "other", {}, "another-message");
    const stop = new AbortController();
    const read = completeSessionEntries.readCompleteSessionEntries;
    using entries = vi.spyOn(completeSessionEntries, "readCompleteSessionEntries");
    entries.mockImplementationOnce(async function* (...args) {
      yield* read(...args);
      stop.abort();
    });
    await cleanupManagedOutgoingMediaRecords({
      stateDir: state.stateDir,
      scheduledSweep: { intervalMs: 20, signal: stop.signal },
    });
    expect(stop.signal.aborted).toBe(true);
    expect(await readManagedImageRecord(attachmentId, state.stateDir)).not.toBeNull();
  });

  it("keeps files while another agent's chats cannot be read", async () => {
    await seedChat("ops", "fork", { forkSource: { sessionKey, sessionId: "deleted" } });
    await seedChat("main", "other", {});
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    closeOpenClawAgentDatabasesForTest(state.stateDir);
    const database = resolveOpenClawAgentSqlitePath({ agentId: "ops" });
    const contents = fs.readFileSync(database);
    fs.writeFileSync(database, "unreadable");
    await cleanup();
    expect(await readManagedImageRecord(attachmentId, state.stateDir)).not.toBeNull();
    fs.writeFileSync(database, contents);
  });
});
