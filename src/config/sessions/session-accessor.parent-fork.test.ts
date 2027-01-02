import fs from "node:fs/promises";
import path from "node:path";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { afterAll, afterEach, assert, expect, it, vi } from "vitest";
import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import { rewriteTranscriptEntriesInSessionManager } from "../../agents/embedded-agent-runner/transcript-rewrite.js";
import { sanitizeToolUseResultPairingForModel } from "../../agents/session-transcript-repair.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import {
  createUsageFixture,
  createZeroUsageFixture,
} from "../../agents/test-helpers/usage-fixtures.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import * as agentExecution from "../../state/openclaw-agent-execution.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { parseSqliteSessionFileMarker } from "./legacy-sqlite-marker.js";
import {
  appendTranscriptMessage,
  forkSessionAtMessage,
  forkSessionEntryFromParentTarget,
  forkSessionFromParentTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.js";
import { withoutHostSql } from "./session-accessor.observation.test-support.js";
import {
  forkSessionEntryFromParentTargetWithPatch as forkWithPatch,
  prepareSessionForkTranscript,
} from "./session-accessor.sqlite-parent-session.js";
import { resolveSqliteStoreScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { withTranscriptWriteSequence } from "./session-accessor.sqlite-transcript-write.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import * as storeTargetRuntime from "./session-store-target-runtime.js";
import { waitForSessionTranscriptRebuild } from "./session-transcript-projection-recovery.js";
import * as readiness from "./session-transcript-reconcile-readiness.js";
import * as reconcile from "./session-transcript-reconcile.js";
import { messageEvent as createMessageEvent } from "./transcript-message.test-support.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "./types.js";

const forkableClaudeCliBackend = {
  id: "claude-cli",
  pluginId: "anthropic",
  modelProvider: "anthropic",
  config: { command: "claude", forkArg: "--fork-session", resumeAtArg: "--resume-session-at" },
  bundleMcp: false,
  ownsNativeCompaction: false,
} satisfies ReturnType<
  (typeof import("../../plugins/cli-backends.runtime.js"))["resolveRuntimeCliBackends"]
>[number];

afterEach(() => cliBackendsTesting.resetDepsForTest());

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-parent-fork-");

async function createStore() {
  const root = sessionDirs.make();
  const sessionsDir = path.join(root, "sessions");
  await fs.mkdir(sessionsDir);
  return { root, storePath: path.join(sessionsDir, "sessions.json") };
}

const header = (id: string, cwd: string, timestamp = "2026-06-15T00:00:00.000Z") => ({
  type: "session",
  version: 3,
  id,
  timestamp,
  cwd,
});
const event = (type: string, id: string, fields: Record<string, unknown>) => ({
  type,
  id,
  ...fields,
});
const messageEvent = (
  id: string,
  parentId: string | null | undefined,
  role: string,
  content: unknown,
) =>
  event("message", id, {
    ...(parentId === undefined ? {} : { parentId }),
    timestamp: "2026-06-15T00:00:01.000Z",
    message: { role, content },
  });
const labelEvent = (id: string, parentId: string, targetId: string, label: string) =>
  event("label", id, { parentId, targetId, label, timestamp: "2026-06-15T00:00:02.000Z" });
const leafEvent = (
  id: string,
  parentId: string,
  targetId: string | null,
  extra: { appendParentId?: string | null; appendMode?: "side" } = {},
) => event("leaf", id, { parentId, targetId, timestamp: "2026-06-15T00:00:03.000Z", ...extra });
const metadata = (id: string, parentId: string) =>
  event("metadata", id, { parentId, payload: { source: "plugin" } });
const cliBinding = (sessionId: string, resumeCheckpointId: string) => ({
  sessionId,
  resumeCheckpointId,
});
const appendUser = (session: SessionManager, content = "continued") =>
  session.appendMessageAsync({ role: "user", content, timestamp: Date.now() });
const childEvents = async (storePath: string, sessionId: string) =>
  (await loadTranscriptEvents({
    agentId: "main",
    sessionId,
    sessionKey: "agent:main:child",
    storePath,
  })) as Record<string, unknown>[];

async function seedParentTranscript(
  storePath: string,
  parentSessionId: string,
  events: Record<string, unknown>[],
): Promise<void> {
  await withTranscriptWriteSequence(
    {
      agentId: "main",
      sessionId: parentSessionId,
      sessionKey: "agent:main:main",
      storePath,
    },
    (transcript) => transcript.replaceEvents(events),
  );
}

async function forkChildTranscript(
  storePath: string,
  parentSessionId: string,
  targetStorePath?: string,
) {
  const forked = await forkSessionFromParentTranscript({
    parentEntry: { sessionId: parentSessionId, updatedAt: Date.now() },
    agentId: "main",
    parentSessionKey: "agent:main:main",
    sessionKey: "agent:main:child",
    storePath,
    targetStorePath,
  });
  if (forked.status !== "created") {
    throw new Error("expected forked session");
  }
  return forked.transcript;
}

async function openForkedChildSession(
  storePath: string,
  fork: { sessionId: string; sessionFile: string },
): Promise<SessionManager> {
  await replaceSessionEntry(
    { sessionKey: "agent:main:child", storePath },
    { sessionId: fork.sessionId, sessionFile: fork.sessionFile, updatedAt: Date.now() },
  );
  return SessionManager.openAsync({
    agentId: "main",
    sessionId: fork.sessionId,
    sessionKey: "agent:main:child",
    storePath,
  });
}

async function forkFixture(parentId: string, events: Record<string, unknown>[]) {
  const { root, storePath } = await createStore();
  await seedParentTranscript(storePath, parentId, [header(parentId, root), ...events]);
  const fork = await forkChildTranscript(storePath, parentId);
  return {
    scope: {
      agentId: "main",
      sessionId: fork.sessionId,
      sessionKey: "agent:main:child",
      storePath,
    },
    records: () => childEvents(storePath, fork.sessionId),
    open: () => openForkedChildSession(storePath, fork),
  };
}

it("checks authority inside same- and cross-database transcript commits", async () => {
  const root = sessionDirs.make();
  const storePath = path.join(root, "sessions.json");
  const parentSessionId = "parent-guarded";
  await seedParentTranscript(storePath, parentSessionId, [
    header(parentSessionId, root, "2026-08-18T00:00:00.000Z"),
    messageEvent("private-message", null, "user", "private context"),
  ]);

  for (const agentId of ["main", "work"]) {
    const target = {
      agentId,
      sessionId: `${agentId === "main" ? "same" : "cross"}-database-child`,
      sessionKey: `agent:${agentId}:guarded-child`,
      targetStorePath: agentId === "main" ? undefined : path.join(root, "work-sessions.json"),
    };
    const commitGuard = () => {
      throw new Error("session participation changed");
    };
    await expect(
      forkSessionFromParentTranscript({
        agentId: "main",
        commitGuard,
        parentEntry: { sessionId: parentSessionId, updatedAt: 1 },
        parentSessionKey: "agent:main:main",
        sessionKey: target.sessionKey,
        storePath,
        targetSessionId: target.sessionId,
        ...(target.targetStorePath ? { targetStorePath: target.targetStorePath } : {}),
      }),
    ).rejects.toThrow("session participation changed");
    await expect(
      loadTranscriptEvents({
        agentId: target.agentId,
        sessionId: target.sessionId,
        sessionKey: target.sessionKey,
        storePath: target.targetStorePath ?? storePath,
      }),
    ).resolves.toEqual([]);
  }
});

it.each([undefined, "missing-ancestor"])(
  "forks the active branch across stores (ancestor=%s)",
  async (ancestor) => {
    const { root, storePath } = await createStore();
    const targetStorePath = path.join(root, "target-sessions.json");
    const cwd = path.join(root, "workspace");
    await fs.mkdir(cwd);
    const parentSessionId = "parent-session";
    const lines: Record<string, unknown>[] = [
      header(parentSessionId, cwd, "2026-05-01T00:00:00.000Z"),
      messageEvent("user-1", ancestor, "user", "hello"),
      messageEvent("assistant-1", undefined, "assistant", [{ type: "text", text: "hi" }]),
      labelEvent("label-1", "assistant-1", "user-1", "start"),
      messageEvent("delivery-side-branch", "label-1", "assistant", "side delivery"),
      leafEvent("active-leaf", "delivery-side-branch", "label-1"),
    ];
    await seedParentTranscript(storePath, parentSessionId, lines);

    const fork = await withoutHostSql(() =>
      forkChildTranscript(storePath, parentSessionId, targetStorePath),
    );
    expect(fork.sessionFile).toBe("agent:main:child");
    expect(fork.sessionId).not.toBe(parentSessionId);
    const forkedEntries = await childEvents(targetStorePath, fork.sessionId);
    const forkedHeader = forkedEntries[0];
    expect(
      parseSqliteSessionFileMarker(
        typeof forkedHeader?.parentSession === "string" ? forkedHeader.parentSession : undefined,
      ),
    ).toMatchObject({
      agentId: "main",
      sessionId: parentSessionId,
    });
    expect(forkedEntries).toMatchObject([
      { type: "session", version: 3, id: fork.sessionId, cwd },
      { type: "message", id: "user-1", parentId: null },
      { type: "message", id: "assistant-1", parentId: "user-1" },
      { type: "label", targetId: "user-1", label: "start" },
      { type: "leaf", targetId: "label-1", appendParentId: "label-1" },
    ]);
    expect(JSON.stringify(forkedEntries)).not.toContain("side delivery");
  },
);

it("admits a recording at the visible leaf even when a fork appends after metadata", async () => {
  const { scope, open, records } = await forkFixture("recorded-fork", [
    messageEvent("visible", null, "assistant", "Earlier"),
    metadata("hidden", "visible"),
    leafEvent("selection", "hidden", "visible", { appendParentId: "hidden", appendMode: "side" }),
  ]);
  await open();
  await appendTranscriptMessage(scope, {
    recordingLeaf: "visible",
    message: { role: "user", content: "Recording", timestamp: 2, idempotencyKey: "clip:user" },
  });
  expect((await records()).at(-1)).toMatchObject({ type: "message", parentId: "hidden" });
});

it("keeps opaque append-parent metadata on the active fork branch", async () => {
  const { records, open } = await forkFixture("parent-opaque", [
    messageEvent("active-root", null, "assistant", [{ type: "text", text: "active root" }]),
    labelEvent("active-label", "active-root", "active-root", "selected"),
    messageEvent("side-delivery", "active-root", "assistant", "side delivery"),
    metadata("plugin-metadata", "side-delivery"),
    leafEvent("active-leaf", "side-delivery", "active-root", {
      appendParentId: "plugin-metadata",
      appendMode: "side",
    }),
  ]);
  const forkedRecords = await records();
  expect(JSON.stringify(forkedRecords)).not.toContain("side delivery");
  expect(forkedRecords.find((entry) => entry.id === "plugin-metadata")).toMatchObject({
    parentId: "active-root",
  });
  expect(forkedRecords.find((entry) => entry.type === "label")).toMatchObject({
    targetId: "active-root",
    label: "selected",
  });
  expect(forkedRecords.at(-1)).toMatchObject({
    type: "leaf",
    targetId: "active-root",
    appendParentId: "plugin-metadata",
    appendMode: "side",
  });
  const reopened = await open();
  await appendUser(reopened);
  const continued = (await records()).at(-1);
  expect(continued).toMatchObject({ type: "message", parentId: "plugin-metadata" });
  expect(continued).not.toHaveProperty("appendMode");
  expect(reopened.buildSessionContext().messages).toMatchObject([
    { role: "assistant", content: [{ type: "text", text: "active root" }] },
    { role: "user", content: "continued" },
  ]);
});

it("keeps an explicit empty visible branch separate from its opaque append parent", async () => {
  const { records, open } = await forkFixture("parent-empty-opaque", [
    messageEvent("inactive-root", null, "user", "inactive history"),
    leafEvent("empty-leaf", "inactive-root", null, {
      appendParentId: null,
    }),
    metadata("plugin-metadata", "inactive-root"),
  ]);

  const reopened = await open();
  expect(reopened.buildSessionContext().messages).toEqual([]);
  const continuedId = await appendUser(reopened);
  await reopened.appendMessageAsync({
    role: "assistant",
    content: "done",
    api: "responses",
    provider: "openai",
    model: "gpt-test",
    timestamp: Date.now(),
  } as unknown as AssistantMessage);
  const continued = await records();
  expect(continued.some((record) => record.id === "inactive-root")).toBe(false);
  expect(continued.find((record) => record.id === continuedId)).toMatchObject({
    type: "message",
    parentId: "plugin-metadata",
  });
});

it("keeps visible history when the next append explicitly starts a root branch", async () => {
  const { records, open } = await forkFixture("parent-root-append", [
    messageEvent("visible-root", null, "assistant", "visible history"),
    leafEvent("root-append-control", "inactive-tail", "visible-root", { appendParentId: null }),
  ]);
  const reopened = await open();
  expect(reopened.buildSessionContext().messages).toHaveLength(1);
  await appendUser(reopened, "new root");
  expect((await records()).at(-1)).toMatchObject({ type: "message", parentId: null });
});

it.each(["transcript", "last-completed", "entry", "message"] as const)(
  "keeps rewritten messages when forking by %s",
  async (mode) => {
    const { root, storePath } = await createStore();
    const sessionId = "parent-rewritten";
    const parentSessionKey = "agent:main:main";
    const sessionKey = "agent:main:child";
    const parentEntry = { sessionId, updatedAt: 1 };
    const parentScope = { agentId: "main", sessionKey: parentSessionKey, storePath };
    await replaceSessionEntry(parentScope, parentEntry);
    await seedParentTranscript(storePath, sessionId, [
      header(sessionId, root),
      messageEvent("user-1", null, "user", "first question"),
      messageEvent("assistant-1", "user-1", "assistant", "unedited answer"),
      messageEvent("user-2", "assistant-1", "user", "second question"),
    ]);
    const parent = await SessionManager.openAsync({ ...parentScope, sessionId });
    const answer = (text: string): AssistantMessage => ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-test",
      usage: createZeroUsageFixture(),
      stopReason: "stop",
      timestamp: 1,
    });
    const rewrite = await rewriteTranscriptEntriesInSessionManager({
      sessionManager: parent,
      replacements: [{ entryId: "assistant-1", message: answer("rewritten answer") }],
    });
    expect(rewrite.changed).toBe(true);
    await parent.appendMessageAsync(answer("second answer"));
    const entryId = await appendUser(parent, "third question");
    assert(entryId);

    let childSessionId: string | undefined;
    if (mode === "entry") {
      const forked = await forkSessionEntryFromParentTarget({
        storePath,
        parentTarget: { canonicalKey: parentSessionKey, storeKeys: [parentSessionKey] },
        sessionTarget: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        fallbackEntry: { sessionId: "", updatedAt: 1 },
      });
      childSessionId = forked.status === "forked" ? forked.fork.sessionId : undefined;
    } else if (mode === "message") {
      const forked = await forkSessionAtMessage({ ...parentScope, entryId, targetKey: sessionKey });
      childSessionId = forked.status === "created" ? forked.entry.sessionId : undefined;
    } else {
      const forked = await forkSessionFromParentTranscript({
        agentId: "main",
        parentEntry,
        parentSessionKey,
        sessionKey,
        storePath,
        ...(mode === "last-completed" ? { forkFrom: mode } : {}),
      });
      childSessionId = forked.status === "created" ? forked.transcript.sessionId : undefined;
    }
    assert(childSessionId);
    const child = await openForkedChildSession(storePath, {
      sessionId: childSessionId,
      sessionFile: sessionKey,
    });

    expect(child.buildSessionContext().messages).toMatchObject([
      { role: "user", content: "first question" },
      { role: "assistant", content: [{ type: "text", text: "rewritten answer" }] },
      { role: "user", content: "second question" },
      { role: "assistant", content: [{ type: "text", text: "second answer" }] },
      ...(mode === "transcript" || mode === "entry"
        ? [{ role: "user", content: "third question" }]
        : []),
    ]);
  },
);

it("branches the current parent CLI session and preserves writes made during preparation", async () => {
  const root = sessionDirs.make();
  const storePath = path.join(root, "sessions.json");
  const parentKey = "agent:main:main";
  const childKey = "agent:main:child";
  const parentSessionId = "parent-cli-binding";
  const scope = (sessionKey: string) => ({ sessionKey, storePath });
  const patch = (
    sessionKey: string,
    fields: Partial<NonNullable<ReturnType<typeof loadSessionEntry>>>,
  ) =>
    replaceSessionEntrySync(scope(sessionKey), {
      ...loadSessionEntry(scope(sessionKey))!,
      ...fields,
    });
  await replaceSessionEntry(scope(parentKey), {
    sessionId: parentSessionId,
    updatedAt: 1,
    cliSessionBindings: {
      "claude-cli": cliBinding("native-parent", "parent-checkpoint"),
      "codex-cli": cliBinding("codex-parent", "codex-checkpoint"),
    },
  });
  await replaceSessionEntry(scope(childKey), {
    sessionId: "old-child",
    updatedAt: 1,
    usageReport: { state: "available" },
    inputTokens: 75,
    cacheRead: 25,
    estimatedCostUsd: 1,
    promptCacheExpiresAt: 123,
    totalTokens: 88_876,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
  });
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteStoreScope(storePath)));
  let preparedWrite = false;
  cliBackendsTesting.setDepsForTest({
    resolveRuntimeCliBackends: () => [
      {
        ...forkableClaudeCliBackend,
        normalizeConfig: (config) => {
          expect(database.db.isTransaction).toBe(false);
          if (!preparedWrite) {
            preparedWrite = true;
            patch(childKey, { label: "concurrent child" });
            patch(parentKey, {
              cliSessionBindings: {
                "claude-cli": cliBinding("current-parent", "current-checkpoint"),
                "codex-cli": cliBinding("codex-parent", "codex-checkpoint"),
              },
            });
          }
          return config;
        },
      },
    ],
    resolvePluginSetupCliBackend: () => undefined,
  });
  await seedParentTranscript(storePath, parentSessionId, [
    { type: "session", version: 3, id: parentSessionId, timestamp: "2026-05-01T00:00:00Z" },
    event("message", "parent-user", {
      parentId: null,
      message: { role: "user", content: "fork me" },
    }),
  ]);

  const result = await forkSessionEntryFromParentTarget({
    storePath,
    parentTarget: { canonicalKey: parentKey, storeKeys: [parentKey] },
    sessionTarget: { canonicalKey: childKey, storeKeys: [childKey] },
  });

  expect(result.status).toBe("forked");
  const childEntry = loadSessionEntry(scope(childKey));
  const binding = cliBinding("current-parent", "current-checkpoint");
  expect(childEntry).toMatchObject({
    label: "concurrent child",
    totalTokensFresh: false,
  });
  expect(childEntry?.usageReport).toBeUndefined();
  expect(childEntry?.inputTokens).toBeUndefined();
  expect(childEntry?.cacheRead).toBeUndefined();
  expect(childEntry?.estimatedCostUsd).toBeUndefined();
  expect(childEntry?.promptCacheExpiresAt).toBeUndefined();
  expect([childEntry?.totalTokens, childEntry?.totalTokensVersion]).toEqual([undefined, undefined]);
  expect(childEntry?.cliSessionBindings).toEqual({
    "claude-cli": { ...binding, forkNextResume: true },
  });
  expect(loadSessionEntry(scope(parentKey))?.cliSessionBindings?.["claude-cli"]).toEqual(binding);
});

it.each(["executor", "discovery"] as const)(
  "commits bundled fork and existing-child patches without caller-thread SQL (cleanupFailure=%s)",
  async (cleanupFailure) => {
    const storePath = path.join(sessionDirs.make(), "shared.sqlite");
    const agentId = "research";
    const parentKey = "agent:research:main";
    const childKey = "agent:research:typed-child";
    const parentScope = { agentId, sessionKey: parentKey, storePath };
    const childScope = { agentId, sessionKey: childKey, storePath };
    const parentTranscriptScope = { ...parentScope, sessionId: "typed-parent" };
    expect(openOpenClawAgentDatabase({ agentId: "main", path: storePath }).agentId).toBe("main");
    await replaceSessionEntry(parentScope, { sessionId: "typed-parent", updatedAt: 1 });
    await replaceTranscriptEvents(parentTranscriptScope, [
      { type: "session", version: 3, id: "typed-parent", timestamp: "2026-09-15T00:00:00Z" },
      createMessageEvent("assistant", null, { role: "assistant", content: "parent context" }),
    ]);
    const parentEntry = loadSessionEntry(parentScope);
    const parentEvents = await loadTranscriptEvents(parentTranscriptScope);
    const params = {
      agentId,
      storePath,
      parentTarget: { canonicalKey: parentKey, storeKeys: [parentKey] },
      sessionTarget: { canonicalKey: childKey, storeKeys: [childKey] },
      fallbackEntry: { sessionId: "", updatedAt: 1 },
    };
    const cleanupError = new Error(`synthetic fork ${cleanupFailure} cleanup failure`);
    let cleanupFailures = 0;
    const capture = agentExecution.captureOpenClawAgentDatabaseExecutionAsync;
    const discover = storeTargetRuntime.withSessionStoreTarget;
    const cleanupSpy =
      cleanupFailure === "executor"
        ? vi
            .spyOn(agentExecution, "captureOpenClawAgentDatabaseExecutionAsync")
            .mockImplementation(async (...args): ReturnType<typeof capture> => {
              const owner = await capture(...args);
              const release = owner.release.bind(owner);
              owner.release = async () => {
                await release();
                cleanupFailures++;
                throw cleanupError;
              };
              return owner;
            })
        : vi
            .spyOn(storeTargetRuntime, "withSessionStoreTarget")
            .mockImplementation(async <T>(...args: Parameters<typeof discover<T>>): Promise<T> => {
              await discover(...args);
              cleanupFailures++;
              throw cleanupError;
            });
    let fork: Awaited<ReturnType<typeof forkWithPatch>>;
    try {
      fork = await withoutHostSql(async () => {
        const result = await forkWithPatch(params, { forked: { label: "forked child" } });
        expect(result).toMatchObject({ status: "forked", sessionEntry: { label: "forked child" } });
        expect(
          await forkWithPatch(params, {
            skipExisting: true,
            skipped: { label: "existing child" },
          }),
        ).toMatchObject({
          status: "skipped",
          reason: "existing-entry",
          sessionEntry: { label: "existing child" },
        });
        return result;
      });
    } finally {
      cleanupSpy.mockRestore();
    }
    expect(cleanupFailures).toBeGreaterThan(0);
    assert(fork.status === "forked", "expected forked session");
    expect(fork.fork.sessionFile).toBe(childKey);
    expect(fork.fork.sessionId).not.toBe("typed-parent");
    expect(fork.parentEntry).toEqual(parentEntry);
    expect(loadSessionEntry(childScope)).toMatchObject({
      sessionId: fork.fork.sessionId,
      label: "existing child",
      forkedFromParent: true,
      forkSource: { sessionKey: parentKey, sessionId: "typed-parent" },
    });
    const forkEvents = (await loadTranscriptEvents({
      ...childScope,
      sessionId: fork.fork.sessionId,
    })) as Record<string, unknown>[];
    const forkHeader = forkEvents[0];
    expect(forkHeader).toMatchObject({ type: "session", id: fork.fork.sessionId });
    expect(
      parseSqliteSessionFileMarker(
        typeof forkHeader?.parentSession === "string" ? forkHeader.parentSession : undefined,
      ),
    ).toEqual({ agentId, sessionId: "typed-parent", storePath });
    expect(forkEvents.slice(1)).toEqual(parentEvents.slice(1));
    expect(loadSessionEntry(parentScope)).toEqual(parentEntry);
    await expect(loadTranscriptEvents(parentTranscriptScope)).resolves.toEqual(parentEvents);
  },
);

it.each(["linear", "side", "root"] as const)(
  "keeps an in-flight fork's missing tool results neutral (cursor=%s)",
  async (cursor) => {
    const { root, storePath } = await createStore();
    const parentSessionId = "parent-in-flight";
    const calls = ["completed", "spawn", "parallel"].map((id) => ({
      type: "toolCall",
      id,
      name: id === "spawn" ? "sessions_spawn" : "read",
      arguments: {},
    }));
    const completed = {
      role: "toolResult",
      toolCallId: "completed",
      toolName: "read",
      content: [{ type: "text", text: "real tool failure" }],
      isError: true,
      timestamp: 0,
    };
    await seedParentTranscript(storePath, parentSessionId, [
      header(parentSessionId, root),
      messageEvent("context", null, "user", "CONTEXT_MARKER"),
      event("message", "calls", {
        parentId: "context",
        timestamp: "2026-06-15T00:00:01.000Z",
        message: { role: "assistant", content: calls, stopReason: "toolUse", timestamp: 0 },
      }),
      event("message", "done", {
        parentId: "calls",
        timestamp: "2026-06-15T00:00:02.000Z",
        message: completed,
      }),
      ...(cursor === "linear"
        ? []
        : [
            metadata("opaque", "done"),
            leafEvent("selected", "opaque", "done", {
              appendParentId: cursor === "root" ? null : "opaque",
              ...(cursor === "side" ? { appendMode: "side" as const } : {}),
            }),
          ]),
    ]);
    const parentTarget = {
      agentId: "main",
      sessionId: parentSessionId,
      sessionKey: "agent:main:main",
      storePath,
    };
    const before = await loadTranscriptEvents(parentTarget);
    const fork = await forkChildTranscript(storePath, parentSessionId);
    const child = await openForkedChildSession(storePath, fork);
    if (cursor !== "linear") {
      expect(child.getAppendParentId()).toBe(cursor === "root" ? null : "opaque");
      expect(child.getAppendMode()).toBe(cursor === "side" ? "side" : undefined);
    }
    await appendUser(child, "Read the file and return its contents and CONTEXT_MARKER.");
    if (cursor !== "linear") {
      expect((await childEvents(storePath, fork.sessionId)).at(-1)).toMatchObject({
        type: "message",
        parentId: cursor === "root" ? null : "opaque",
      });
    }
    const messages = sanitizeToolUseResultPairingForModel(
      child.buildSessionContext().messages,
      true,
    );
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(3);
    expect(results.find((message) => message.toolCallId === "completed")).toEqual(completed);
    for (const id of ["spawn", "parallel"]) {
      const result = results.find((message) => message.toolCallId === id);
      expect(result).toMatchObject({ isError: false });
      expect(JSON.stringify(result?.content)).toContain(
        "not available when this conversation was forked",
      );
      expect(JSON.stringify(result?.content)).not.toContain("aborted");
    }
    expect(messages[0]).toMatchObject({ role: "user", content: "CONTEXT_MARKER" });
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      content: "Read the file and return its contents and CONTEXT_MARKER.",
    });
    expect(await loadTranscriptEvents(parentTarget)).toEqual(before);
  },
);

it.each([false, true])(
  "retries a rejected fork once and replays its committed snapshot after the source changes (crossStore=%s)",
  async (crossStore) => {
    const { root, storePath } = await createStore();
    const parentSessionId = "retry-source";
    const targetStorePath = crossStore ? path.join(root, "other.sqlite") : storePath;
    const target = {
      agentId: crossStore ? "work" : "main",
      sessionKey: crossStore ? "agent:work:retry" : "agent:main:retry",
      sessionId: "retry-child",
      storePath: targetStorePath,
    };
    const request = {
      agentId: "main",
      parentEntry: { sessionId: parentSessionId, updatedAt: 1 },
      parentSessionKey: "agent:main:main",
      sessionKey: target.sessionKey,
      storePath,
      targetSessionId: target.sessionId,
      ...(crossStore ? { targetStorePath } : {}),
    };
    const seed = (text: string) =>
      seedParentTranscript(storePath, parentSessionId, [
        header(parentSessionId, root),
        messageEvent("question", null, "user", text),
      ]);
    await seed("rejected version");
    await expect(
      forkSessionFromParentTranscript({
        ...request,
        commitGuard() {
          throw new Error("publication withdrawn");
        },
      }),
    ).rejects.toThrow("publication withdrawn");
    expect(await loadTranscriptEvents(target)).toEqual([]);
    await seed("committed version");
    const created = await forkSessionFromParentTranscript(request);
    expect(created).toMatchObject({
      status: "created",
      transcript: { sessionId: target.sessionId },
    });
    const snapshot = await loadTranscriptEvents(target);
    expect(snapshot).toMatchObject([
      { type: "session", id: target.sessionId },
      { type: "message", message: { content: "committed version" } },
    ]);
    await seed("later version");
    expect(await forkSessionFromParentTranscript(request)).toEqual(created);
    expect(await loadTranscriptEvents(target)).toEqual(snapshot);
  },
);
const turn = (id: string, stopReason: "stop" | "toolUse" = "stop") => [
  messageEvent(`${id}-user`, undefined, "user", `${id} question`),
  event("message", `${id}-reply`, {
    message: {
      role: "assistant",
      provider: "openai",
      model: "gpt-test",
      stopReason,
      content:
        stopReason === "stop"
          ? [{ type: "text", text: `${id} answer` }]
          : [{ type: "toolCall", id: `${id}-call`, name: "read", arguments: {} }],
    },
  }),
];
const compaction = (id: string, firstKeptEntryId: string) =>
  event("compaction", id, { summary: `${id} summary`, firstKeptEntryId, tokensBefore: 100 });
const custom = (id: string, customType: string, data: Record<string, unknown>) =>
  event("custom", id, { customType, data });
const frozen = { prunedToolResults: [{ key: "result", mode: "soft" }] };
const beforeWindow = [
  event("model_change", "model", { provider: "openai", modelId: "gpt-test" }),
  event("thinking_level_change", "thinking", { thinkingLevel: "high" }),
  custom("saved", "openclaw.code-mode-store", { set: {}, delete: [], networkContent: {} }),
  custom("pruned", "openclaw.cache-ttl", frozen),
  ...turn("retired"),
];
const carried = ["model", "thinking", "saved"];

async function prepareContext(
  storePath: string,
  sessionId: string,
  contextOnly: boolean,
  forkFrom?: "last-completed",
) {
  const fork = await prepareSessionForkTranscript({
    agentId: "main",
    parentEntry: { sessionId, updatedAt: 1 },
    parentSessionKey: "agent:main:main",
    sessionKey: "agent:main:child",
    storePath,
    contextOnly,
    ...(forkFrom ? { forkFrom } : {}),
  });
  assert(fork.status === "prepared");
  return describeCopy(fork.events);
}

async function forkHelperContext(storePath: string, sessionId: string) {
  const parentKey = "agent:main:main";
  const childKey = "agent:main:child";
  if (!loadSessionEntry({ sessionKey: parentKey, storePath })) {
    await replaceSessionEntry({ sessionKey: parentKey, storePath }, { sessionId, updatedAt: 1 });
  }
  const fork = await forkWithPatch({
    contextOnly: true,
    storePath,
    parentTarget: { canonicalKey: parentKey, storeKeys: [parentKey] },
    sessionTarget: { canonicalKey: childKey, storeKeys: [childKey] },
    fallbackEntry: { sessionId: "", updatedAt: 1 },
  });
  assert(fork.status === "forked");
  return describeCopy(await childEvents(storePath, fork.fork.sessionId));
}

function describeCopy(events: unknown[]) {
  const tree = scanSessionTranscriptTree(events);
  const nodes = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  return {
    header: events[0],
    leaf: tree.leafId,
    append: tree.appendParentId,
    path: nodes.map((node) => node.id),
    ids: events.slice(1).map((entry) => (entry as { id: string }).id),
    context: buildSessionContext(nodes.map((node) => node.entry).filter(isIndexedSessionEntry)),
  };
}

it.each<{
  name: string;
  forkFrom?: "last-completed";
  unindexed?: boolean;
  rebuilding?: boolean;
  rewritten?: boolean;
  events: Record<string, unknown>[];
  copied: string[];
  helperKeeps?: string[];
}>([
  {
    name: "a compaction that kept an old system prompt first",
    events: [
      custom("prompt", "openclaw.system-prompt", { renderedPrefix: "old" }),
      ...turn("kept"),
      compaction("cut", "prompt"),
      ...turn("later"),
    ],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
  },
  {
    name: "the latest compaction",
    events: [...turn("kept"), compaction("cut", "kept-user"), ...turn("later")],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
  },
  {
    name: "the latest compaction of an upgraded chat with unindexed rows",
    unindexed: true,
    events: [
      event("model_change", "malformed", { provider: "openai" }),
      ...turn("kept"),
      compaction("cut", "kept-user"),
      ...turn("later"),
    ],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
  },
  {
    name: "the latest compaction while the transcript index is rebuilding",
    rebuilding: true,
    events: [...turn("kept"), compaction("cut", "kept-user"), ...turn("later")],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
  },
  {
    name: "the latest compaction of rewritten history",
    rewritten: true,
    events: [...turn("kept"), compaction("cut", "kept-user"), ...turn("later")],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
  },
  {
    name: "a reset that keeps recent messages",
    events: [
      custom("unselected", "example.note", {}),
      ...turn("kept"),
      event("reset", "cut", { reason: "reset", firstKeptEntryId: "unselected" }),
      ...turn("later"),
    ],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
    helperKeeps: ["unselected"],
  },
  {
    name: "the last completed reply when the active turn has compacted",
    forkFrom: "last-completed",
    events: [
      ...turn("kept"),
      compaction("cut", "kept-user"),
      ...turn("later"),
      ...turn("active", "toolUse"),
      compaction("busy-cut", "active-user"),
      messageEvent("active-tail", undefined, "user", "steer"),
    ],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
  },
  {
    name: "a reset that keeps a placed background result",
    events: [
      ...turn("kept"),
      event("message", "background", {
        message: {
          role: "assistant",
          provider: "openclaw",
          model: "automation-result",
          excludeFromContext: true,
          openclawModelPlacement: "pending",
          content: [{ type: "text", text: "background answer" }],
          stopReason: "stop",
        },
      }),
      custom("placed", "openclaw.background-result-placement", {
        afterEntryId: "kept-reply",
        resultEntryIds: ["background"],
      }),
      event("reset", "cut", { reason: "reset", firstKeptEntryId: "kept-user" }),
      ...turn("later"),
    ],
    copied: [
      "pruned",
      "kept-user",
      "kept-reply",
      "background",
      "placed",
      "cut",
      "later-user",
      "later-reply",
    ],
  },
  {
    name: "the last completed reply before a malformed model change",
    forkFrom: "last-completed",
    events: [
      ...turn("kept"),
      compaction("cut", "kept-user"),
      ...turn("later"),
      event("model_change", "malformed", { provider: "openai" }),
      compaction("busy-cut", "later-user"),
      ...turn("active", "toolUse"),
    ],
    copied: ["pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"],
  },
  {
    name: "a reset with nothing after it",
    events: [event("reset", "cut", { reason: "reset" })],
    copied: ["cut"],
  },
  {
    name: "a compaction that keeps no messages",
    forkFrom: "last-completed",
    events: [compaction("cut", "cut"), ...turn("active", "toolUse")],
    copied: ["pruned", "cut"],
  },
])(
  "copies only the model context for $name",
  async ({ forkFrom, unindexed, rebuilding, rewritten, events, copied, helperKeeps = [] }) => {
    const { root, storePath } = await createStore();
    const sessionId = "parent-context";
    const parent: Record<string, unknown>[] = [header(sessionId, root)];
    let parentId: unknown = null;
    for (const entry of [...beforeWindow, ...events]) {
      parent.push({
        timestamp: "2026-06-15T00:00:01.000Z",
        ...entry,
        parentId,
        ...(rewritten ? { appendMode: "side" } : {}),
      });
      parentId = entry.id;
    }
    if (rewritten) {
      parent.push({
        ...event("leaf", "selected", { targetId: parentId, appendParentId: parentId }),
        timestamp: "2026-06-15T00:00:02.000Z",
        parentId,
      });
    }
    await seedParentTranscript(storePath, sessionId, parent);
    if (unindexed) {
      openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteStoreScope(storePath)))
        .db.prepare("DELETE FROM transcript_event_identities WHERE session_id = ? AND seq <= ?")
        .run(sessionId, beforeWindow.length);
    }
    if (rebuilding) {
      openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteStoreScope(storePath)))
        .db.prepare(
          "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
        )
        .run(sessionId);
      await waitForSessionTranscriptRebuild(
        { agentId: "main", sessionId, sessionKey: "agent:main:main", storePath },
        () => {},
      );
    }
    const side = await prepareContext(storePath, sessionId, true, forkFrom);
    const full = await prepareContext(storePath, sessionId, false, forkFrom);
    expect(side.ids).toEqual([...carried, ...copied]);
    expect(side.header).toMatchObject({ inheritedThrough: [copied.at(-1)] });
    expect([side.leaf, full.leaf]).toEqual([copied.at(-1), copied.at(-1)]);
    expect(full.ids).toEqual(expect.arrayContaining(["retired-user", "retired-reply"]));
    expect(side.context).toEqual(full.context);
    if (!forkFrom) {
      const helper = await forkHelperContext(storePath, sessionId);
      expect(helper.ids).toEqual([...carried, ...helperKeeps, ...copied]);
      expect(helper.leaf).toBe(full.leaf);
      expect(helper.context).toEqual(full.context);
    }
  },
);

it.each<{
  name: string;
  events?: Record<string, unknown>[];
  index?: "rebuilding" | "stale";
  checkpoint?: string;
  short?: boolean;
}>([
  {
    name: "its native checkpoint is kept",
    checkpoint: "later",
    short: true,
  },
  { name: "the chat has no compaction or reset", events: turn("later") },
  { name: "the transcript index is being rebuilt", index: "rebuilding", short: true },
  { name: "the transcript index is stale and nothing rebuilds it", index: "stale" },
  { name: "its native checkpoint came before the compaction", checkpoint: "retired" },
])("chooses how much a helper copies when $name", async ({ events, index, checkpoint, short }) => {
  const { root, storePath } = await createStore();
  const sessionId = "parent-helper";
  const parent: Record<string, unknown>[] = [header(sessionId, root)];
  let parentId: unknown = null;
  for (const entry of [
    ...beforeWindow,
    ...(events ?? [...turn("kept"), compaction("cut", "kept-user"), ...turn("later")]),
  ]) {
    parent.push({ timestamp: "2026-06-15T00:00:01.000Z", ...entry, parentId });
    parentId = entry.id;
  }
  if (checkpoint) {
    const reply = parent.find((entry) => entry.id === `${checkpoint}-reply`);
    assert(reply);
    reply.message = {
      ...(reply.message as object),
      provider: "claude-cli",
      __openclaw: {
        importedFrom: "claude-cli",
        cliSessionId: "native-parent",
        externalId: "checkpoint",
      },
    };
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [forkableClaudeCliBackend],
      resolvePluginSetupCliBackend: () => undefined,
    });
    await replaceSessionEntry(
      { sessionKey: "agent:main:main", storePath },
      {
        sessionId,
        updatedAt: 1,
        cliSessionBindings: { "claude-cli": cliBinding("native-parent", "checkpoint") },
      },
    );
  }
  await seedParentTranscript(storePath, sessionId, parent);
  const full = await prepareContext(storePath, sessionId, false);
  expect(full.ids).toEqual(expect.arrayContaining(["retired-user", "retired-reply"]));
  if (index) {
    const database = toDatabaseOptions(resolveSqliteStoreScope(storePath));
    openOpenClawAgentDatabase(database)
      .db.prepare(
        "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
      )
      .run(sessionId);
    if (index === "rebuilding") {
      reconcile.startSessionTranscriptIndexReconcile(database);
    }
  }
  const helper = await forkHelperContext(storePath, sessionId);
  expect(helper.ids).toEqual(
    short
      ? [...carried, "pruned", "kept-user", "kept-reply", "cut", "later-user", "later-reply"]
      : full.ids,
  );
  expect(helper.context).toEqual(full.context);
});

it.each(["cancelled", "too large", "without a compaction or reset"] as const)(
  "stops a helper waiting for the index rebuild when %s",
  async (stop) => {
    const { root, storePath } = await createStore();
    const sessionId = "parent-waiting";
    const usage = createUsageFixture(stop === "too large" ? 150_000 : 10, 10, 0);
    const cut =
      stop === "without a compaction or reset"
        ? []
        : [{ ...compaction("cut", "only-user"), parentId: "only-user" }];
    await seedParentTranscript(storePath, sessionId, [
      header(sessionId, root),
      messageEvent("only-user", null, "user", "only question"),
      ...cut,
      event("message", "only-reply", {
        parentId: cut.length > 0 ? "cut" : "only-user",
        message: { role: "assistant", content: [{ type: "text", text: "only answer" }], usage },
      }),
    ]);
    await replaceSessionEntry(
      { sessionKey: "agent:main:main", storePath },
      { sessionId, updatedAt: 1 },
    );
    const waiting = Promise.withResolvers<void>();
    const running = vi
      .spyOn(reconcile, "isSessionTranscriptIndexReconcileRunning")
      .mockReturnValue(true);
    const wait = vi
      .spyOn(reconcile, "waitForPreparedSessionTranscriptProjection")
      .mockImplementation((_id, _options, signal) => {
        waiting.resolve();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new Error("index wait cancelled", { cause: signal.reason })),
            { once: true },
          );
        });
      });
    const controller = new AbortController();
    try {
      const fork = forkWithPatch({
        contextOnly: true,
        signal: controller.signal,
        storePath,
        parentTarget: { canonicalKey: "agent:main:main", storeKeys: ["agent:main:main"] },
        sessionTarget: { canonicalKey: "agent:main:child", storeKeys: ["agent:main:child"] },
        fallbackEntry: { sessionId: "", updatedAt: 1 },
      });
      if (stop !== "cancelled") {
        await expect(fork).resolves.toMatchObject(
          stop === "too large"
            ? { status: "skipped", reason: "decision-skip" }
            : { status: "forked" },
        );
        expect(wait).not.toHaveBeenCalled();
        return;
      }
      await waiting.promise;
      controller.abort();
      await expect(fork).rejects.toMatchObject({ name: "AbortError" });
      expect(loadSessionEntry({ sessionKey: "agent:main:child", storePath })).toBeUndefined();
    } finally {
      running.mockRestore();
      wait.mockRestore();
    }
  },
);

it("does not start an index rebuild for a side chat whose access ended", async () => {
  const { root, storePath } = await createStore();
  const sessionId = "parent-access-ended";
  await seedParentTranscript(storePath, sessionId, [header(sessionId, root), ...turn("only")]);
  openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteStoreScope(storePath)))
    .db.prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?")
    .run(sessionId);
  const start = vi.spyOn(reconcile, "startSessionTranscriptIndexReconcile");
  const readStatus = readiness.readSessionTranscriptProjectionStatus;
  let accessEnded = false;
  const status = vi
    .spyOn(readiness, "readSessionTranscriptProjectionStatus")
    .mockImplementation(async (...args) => {
      const pending = await readStatus(...args);
      accessEnded = true;
      return pending;
    });
  try {
    await expect(
      waitForSessionTranscriptRebuild(
        { agentId: "main", sessionId, sessionKey: "agent:main:main", storePath },
        () => {
          if (accessEnded) {
            throw new Error("operator access ended");
          }
        },
      ),
    ).rejects.toThrow("operator access ended");
    expect(start).not.toHaveBeenCalled();
  } finally {
    start.mockRestore();
    status.mockRestore();
  }
});

it.each([undefined, "last-completed"] as const)(
  "keeps the message order of imported history stored before its parents (forkFrom=%s)",
  async (forkFrom) => {
    const { root, storePath } = await createStore();
    const sessionId = "parent-imported";
    const [question, answer] = turn("imported");
    const [nextQuestion, nextAnswer] = turn("next");
    const rows: Record<string, unknown>[] = [
      messageEvent("first", null, "user", "first question"),
      { ...answer, parentId: "imported-user", appendMode: "side" },
      { ...question, parentId: "first", appendMode: "side" },
      leafEvent("selected", "imported-user", "imported-reply", {
        appendParentId: "imported-reply",
      }),
      { ...compaction("cut", "imported-user"), parentId: "imported-reply" },
      { ...nextQuestion, parentId: "cut" },
      { ...nextAnswer, parentId: "next-user" },
      messageEvent("busy-user", "next-reply", "user", "busy question"),
    ];
    for (const row of rows) {
      row.timestamp ??= "2026-06-15T00:00:01.000Z";
    }
    await seedParentTranscript(storePath, sessionId, [header(sessionId, root), ...rows]);
    const side = await prepareContext(storePath, sessionId, true, forkFrom);
    const full = await prepareContext(storePath, sessionId, false, forkFrom);
    expect(side.path).toEqual([
      "first",
      "imported-user",
      "imported-reply",
      "cut",
      "next-user",
      "next-reply",
      ...(forkFrom ? [] : ["busy-user"]),
    ]);
    expect(side.path).toEqual(full.path);
    expect(side.context).toEqual(full.context);
    if (!forkFrom) {
      const helper = await forkHelperContext(storePath, sessionId);
      expect(helper.path).toEqual(full.path);
      expect(helper.context).toEqual(full.context);
    }
  },
);

it("copies the whole chat when a compaction keeps messages from an entry of an unknown type", async () => {
  const { root, storePath } = await createStore();
  const sessionId = "parent-unknown-entry";
  const [question, answer] = turn("kept");
  const parent: Record<string, unknown>[] = [header(sessionId, root)];
  let parentId: unknown = null;
  for (const entry of [
    ...beforeWindow,
    question,
    event("opaque-synthetic", "opaque", {}),
    answer,
    compaction("cut", "opaque"),
    ...turn("later"),
  ]) {
    assert(entry);
    parent.push({ timestamp: "2026-06-15T00:00:01.000Z", ...entry, parentId });
    parentId = entry.id;
  }
  await seedParentTranscript(storePath, sessionId, parent);
  const side = await prepareContext(storePath, sessionId, true);
  const full = await prepareContext(storePath, sessionId, false);
  expect(full.ids).toEqual(expect.arrayContaining(["retired-user", "retired-reply", "kept-reply"]));
  expect(side.context).toEqual(full.context);
  expect(side.ids).toEqual(full.ids);
});

it("keeps the append position when a side chat's parent has no compaction or reset", async () => {
  const { root, storePath } = await createStore();
  const sessionId = "parent-side-root-append";
  await seedParentTranscript(storePath, sessionId, [
    header(sessionId, root),
    messageEvent("visible-root", null, "assistant", "visible history"),
    leafEvent("root-append-control", "visible-root", "visible-root", { appendParentId: null }),
  ]);
  const side = await prepareContext(storePath, sessionId, true);
  const full = await prepareContext(storePath, sessionId, false);
  expect(side.append).toBeNull();
  expect(side.append).toEqual(full.append);
  expect(side.path).toEqual(["visible-root"]);
  expect(side.context).toEqual(full.context);
});

it("starts an ordinary fork fresh when its parent only holds a reset", async () => {
  const { records } = await forkFixture("parent-reset-only", [
    {
      ...event("reset", "cut", { reason: "reset" }),
      parentId: null,
      timestamp: "2026-06-15T00:00:01.000Z",
    },
  ]);
  const forked = await records();
  expect(forked).toHaveLength(1);
  expect(forked[0]).toMatchObject({ type: "session" });
  expect(forked[0]).not.toHaveProperty("inheritedThrough");
});
