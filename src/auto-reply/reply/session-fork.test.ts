import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, describe, expect, it } from "vitest";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { observeSessionMaintenanceCompletion } from "../../config/sessions/session-accessor.sqlite-maintenance-completion.test-support.js";
import {
  resolveSqliteStoreScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import {
  SESSION_TOTAL_TOKENS_VERSION,
  type InternalSessionEntry,
} from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readCodexSessionContext } from "../../plugin-sdk/codex-session-transcript-runtime.js";
import { ModelSelectionLockedError } from "../../sessions/model-selection-error.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  forkSessionEntryFromParent,
  forkSessionFromParent,
  MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE,
  resolveParentForkDecision,
} from "./session-fork.js";
import { prepareReplySessionParentFork } from "./session-parent-fork-prepare.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-session-fork-boundary-");

function replaceParentTranscript(
  root: string,
  storePath: string,
  sessionId: string,
  events: Parameters<typeof replaceTranscriptEvents>[1],
) {
  return replaceTranscriptEvents(
    { agentId: "main", sessionId, sessionKey: "agent:main:main", storePath },
    [
      {
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-06-27T00:00:00.000Z",
        cwd: root,
      },
      ...events,
    ],
  );
}

describe("forkSessionEntryFromParent", () => {
  it("rejects model-selection-locked parent context", async () => {
    const parentEntry = {
      sessionId: "locked-parent",
      modelSelectionLocked: true,
      updatedAt: 1,
    };
    await expect(
      resolveParentForkDecision({ parentEntry, storePath: "/tmp/unused-sessions.json" }),
    ).rejects.toThrow(MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE);
    await expect(
      forkSessionFromParent({
        agentId: "main",
        parentEntry,
        parentSessionKey: "agent:main:main",
        sessionKey: "agent:main:subagent:child",
        storePath: "/tmp/unused-sessions.json",
      }),
    ).rejects.toThrow(MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE);
  });

  it("rejects a newer locked parent alias shadowed by a stale canonical row", async () => {
    const root = sessionDirs.make();
    const storePath = path.join(root, "sessions.json");
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "agent:main:main", storePath },
      { sessionId: "stale-canonical-parent", updatedAt: 1 },
    );
    await replaceSessionEntry(
      { agentId: "main", sessionKey: "main", storePath },
      {
        sessionId: "fresh-locked-parent",
        modelSelectionLocked: true,
        updatedAt: 2,
      },
    );

    const fork = forkSessionEntryFromParent({
      agentId: "main",
      fallbackEntry: { sessionId: "", updatedAt: 3 },
      parentSessionKey: "agent:main:main",
      parentStoreKeys: ["agent:main:main", "main"],
      sessionKey: "agent:main:subagent:child",
      storePath,
    });
    await expect(fork).rejects.toBeInstanceOf(ModelSelectionLockedError);
    await expect(fork).rejects.toThrow(MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE);
    expect(
      loadSessionEntry({ agentId: "main", sessionKey: "agent:main:subagent:child", storePath }),
    ).toBeUndefined();
  });

  it("forks the active parent branch into SQLite and persists the child entry", async () => {
    const root = sessionDirs.make();
    const activeStoreDir = path.join(root, "active-store");
    const configStoreDir = path.join(root, "config-store");
    fs.mkdirSync(activeStoreDir, { recursive: true });
    fs.mkdirSync(configStoreDir, { recursive: true });
    const storePath = path.join(activeStoreDir, "sessions.json");
    const configStorePath = path.join(configStoreDir, "sessions.json");
    const parentSessionKey = "agent:main:main";
    const sessionKey = "agent:main:subagent:child";
    const staleSessionKey = "agent:main:subagent:stale-child";

    replaceSessionEntrySync(
      {
        agentId: "main",
        sessionKey: staleSessionKey,
        storePath,
      },
      {
        sessionId: "stale-child-session",
        updatedAt: 2,
      },
    );
    const databasePath = resolveOpenClawAgentSqlitePath(
      toDatabaseOptions(resolveSqliteStoreScope(storePath, { agentId: "main" })),
    );
    const maintained = observeSessionMaintenanceCompletion(databasePath);
    await replaceSessionEntry(
      {
        agentId: "main",
        sessionKey: parentSessionKey,
        storePath,
      },
      {
        sessionId: "parent-session",
        totalTokens: 10,
        totalTokensFresh: true,
        updatedAt: 10,
      },
    );
    await replaceParentTranscript(root, storePath, "parent-session", [
      {
        type: "message",
        id: "root",
        parentId: null,
        timestamp: "2026-06-27T00:00:01.000Z",
        message: { role: "user", content: "root prompt" },
      },
      {
        type: "message",
        id: "inactive-answer",
        parentId: "root",
        timestamp: "2026-06-27T00:00:02.000Z",
        message: { role: "assistant", content: "stale answer" },
      },
      {
        type: "message",
        id: "active-answer",
        parentId: "root",
        timestamp: "2026-06-27T00:00:03.000Z",
        message: { role: "assistant", content: "active answer" },
      },
      {
        type: "leaf",
        id: "active-leaf",
        parentId: "inactive-answer",
        timestamp: "2026-06-27T00:00:04.000Z",
        targetId: "active-answer",
      },
    ]);
    await maintained;
    expect(loadSessionEntry({ agentId: "main", sessionKey: staleSessionKey, storePath })).toBe(
      undefined,
    );

    const fallbackEntry: InternalSessionEntry = {
      lifecycleRunId: "pre-fork-run",
      sessionId: "",
      updatedAt: 2,
    };
    const result = await forkSessionEntryFromParent({
      agentId: "main",
      config: { session: { store: configStorePath } } as OpenClawConfig,
      fallbackEntry,
      parentSessionKey,
      parentStoreKeys: [parentSessionKey],
      sessionKey,
      sessionStoreKeys: [sessionKey, staleSessionKey],
      storePath,
      entryPatch: { forked: { label: "forked child", updatedAt: 3 } },
    });

    expect(result.status).toBe("forked");
    if (result.status !== "forked") {
      throw new Error("expected fork");
    }
    expect(result.fork.sessionId).not.toBe("parent-session");
    expect(result.fork.sessionFile).toBe(sessionKey);
    expect(fs.existsSync(storePath)).toBe(false);

    const stored = loadSessionEntry({ agentId: "main", sessionKey, storePath });
    expect(stored).toMatchObject({
      forkedFromParent: true,
      forkSource: {
        sessionKey: parentSessionKey,
        sessionId: "parent-session",
      },
      label: "forked child",
      sessionId: result.fork.sessionId,
      updatedAt: expect.any(Number),
    });
    expect((stored as InternalSessionEntry | undefined)?.lifecycleRunId).toBeUndefined();
    expect(loadSessionEntry({ agentId: "main", sessionKey: staleSessionKey, storePath })).toBe(
      undefined,
    );

    const events = (await loadTranscriptEvents({
      agentId: "main",
      sessionId: result.fork.sessionId,
      sessionKey,
      storePath,
    })) as Array<{ id?: string; message?: { content?: string }; type?: string }>;
    const branchEvents = events.filter((event) => event.type !== "session");
    expect(branchEvents.map((event) => event.id).filter(Boolean)).toEqual([
      "root",
      "active-answer",
      expect.any(String),
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        id: "active-answer",
        message: expect.objectContaining({ content: "active answer" }),
      }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({
        id: "inactive-answer",
      }),
    );
  });

  it("keeps a child forked from a private parent private", async () => {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    await replaceSessionEntry({ agentId: "main", sessionKey: "agent:main:main", storePath }, {
      sessionId: "private-parent",
      privateSession: true,
      updatedAt: 10,
    } as InternalSessionEntry);
    await replaceParentTranscript(path.dirname(storePath), storePath, "private-parent", [
      {
        type: "message",
        id: "root",
        parentId: null,
        timestamp: "2026-06-27T00:00:01.000Z",
        message: { role: "user", content: "private prompt" },
      },
    ]);
    const result = await forkSessionEntryFromParent({
      agentId: "main",
      config: {} as OpenClawConfig,
      fallbackEntry: { sessionId: "", updatedAt: 2 },
      parentSessionKey: "agent:main:main",
      parentStoreKeys: ["agent:main:main"],
      sessionKey: "agent:main:main:thread:1",
      sessionStoreKeys: ["agent:main:main:thread:1"],
      storePath,
    });
    expect(result.status).toBe("forked");
    const stored = loadSessionEntry({
      agentId: "main",
      sessionKey: "agent:main:main:thread:1",
      storePath,
    }) as InternalSessionEntry | undefined;
    expect(stored?.privateSession).toBe(true);
    const events = await loadTranscriptEvents({
      agentId: "main",
      sessionId: stored?.sessionId ?? "",
      sessionKey: "agent:main:main:thread:1",
      storePath,
    });
    expect(events[0]).toMatchObject({ sessionKey: "dreaming-narrative-private-session" });
  });

  it.each([
    { engine: undefined, copied: ["kept", "cut", "later"] },
    { engine: "legacy", copied: ["kept", "cut", "later"] },
    { engine: "example-engine", copied: ["retired", "kept", "cut", "later"] },
  ])("copies what context engine $engine can read", async ({ engine, copied }) => {
    const root = sessionDirs.make();
    const storePath = path.join(root, "sessions.json");
    const parentSessionKey = "agent:main:main";
    const sessionKey = "agent:main:subagent:child";
    const timestamp = "2026-06-27T00:00:01.000Z";
    const message = (id: string, parentId: string | null) => ({
      type: "message",
      id,
      parentId,
      timestamp,
      message: { role: "user", content: id },
    });
    await replaceSessionEntry(
      { agentId: "main", sessionKey: parentSessionKey, storePath },
      { sessionId: "parent-session", updatedAt: 1 },
    );
    await replaceParentTranscript(root, storePath, "parent-session", [
      message("retired", null),
      message("kept", "retired"),
      {
        type: "compaction",
        id: "cut",
        parentId: "kept",
        timestamp,
        summary: "earlier work",
        firstKeptEntryId: "kept",
        tokensBefore: 10,
      },
      message("later", "cut"),
    ]);

    const result = await forkSessionEntryFromParent({
      agentId: "main",
      config: engine ? { plugins: { slots: { contextEngine: engine } } } : {},
      fallbackEntry: { sessionId: "", updatedAt: 2 },
      parentSessionKey,
      sessionKey,
      storePath,
    });

    if (result.status !== "forked") {
      throw new Error("expected fork");
    }
    const events = (await loadTranscriptEvents({
      agentId: "main",
      sessionId: result.fork.sessionId,
      sessionKey,
      storePath,
    })) as Array<{ id: string }>;
    const parentIds = new Set(["retired", "kept", "cut", "later"]);
    expect(events.map((event) => event.id).filter((id) => parentIds.has(id))).toEqual(copied);
  });

  it("leaves the child unmaterialized when the SQLite parent is over the fork limit", async () => {
    const root = sessionDirs.make();
    const storePath = path.join(root, "sessions.json");
    const parentSessionKey = "agent:main:main";
    const sessionKey = "agent:main:subagent:child";
    await replaceSessionEntry(
      {
        agentId: "main",
        sessionKey: parentSessionKey,
        storePath,
      },
      {
        sessionId: "parent-session",
        totalTokens: 150_000,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        updatedAt: 1,
      },
    );

    const result = await forkSessionEntryFromParent({
      agentId: "main",
      fallbackEntry: { sessionId: "", updatedAt: 2 },
      parentSessionKey,
      sessionKey,
      storePath,
    });

    expect(result).toMatchObject({
      status: "skipped",
      reason: "decision-skip",
      decision: {
        status: "skip",
        reason: "parent-too-large",
        parentTokens: 150_000,
      },
      sessionEntry: {
        sessionId: "",
        updatedAt: expect.any(Number),
      },
    });
    expect(loadSessionEntry({ agentId: "main", sessionKey, storePath })).toBeUndefined();
  });

  it("skips stale-token SQLite parents using transcript usage estimates", async () => {
    const root = sessionDirs.make();
    const storePath = path.join(root, "sessions.json");
    const parentEntry = {
      sessionId: "parent-session",
      totalTokens: 1,
      totalTokensFresh: false,
      updatedAt: 1,
    };
    await replaceParentTranscript(root, storePath, parentEntry.sessionId, [
      {
        type: "message",
        id: "large-answer",
        parentId: null,
        timestamp: "2026-06-27T00:00:01.000Z",
        message: {
          role: "assistant",
          content: "x".repeat(420_000),
        },
      },
    ]);

    await expect(resolveParentForkDecision({ parentEntry, storePath })).resolves.toMatchObject({
      status: "skip",
      reason: "parent-too-large",
      parentTokens: expect.any(Number),
    });
  });

  it("does not reconstruct SQLite parent context from billing buckets when context is unavailable", async () => {
    const root = sessionDirs.make();
    const storePath = path.join(root, "sessions.json");
    const parentEntry = {
      sessionId: "parent-session",
      totalTokens: 4_567,
      totalTokensFresh: false,
      updatedAt: 1,
    };
    await replaceParentTranscript(root, storePath, parentEntry.sessionId, [
      {
        type: "message",
        id: "usage",
        parentId: null,
        timestamp: "2026-06-27T00:00:01.000Z",
        message: {
          role: "assistant",
          content: "latest",
          usage: {
            input: 12,
            output: 15_104,
            cacheRead: 819_661,
            cacheWrite: 93_130,
            contextUsage: { state: "unavailable" },
            total: 927_907,
          },
        },
      },
    ]);

    const decision = await resolveParentForkDecision({ parentEntry, storePath });
    expect(decision).toMatchObject({ status: "fork", parentTokens: expect.any(Number) });
    if (decision.status !== "fork" || decision.parentTokens === undefined) {
      throw new Error("expected a transcript-estimated fork decision");
    }
    expect(decision.parentTokens).toBeLessThan(parentEntry.totalTokens);
  });

  it("uses exact SQLite context usage instead of stale cached totals", async () => {
    const root = sessionDirs.make();
    const storePath = path.join(root, "sessions.json");
    const parentEntry = {
      sessionId: "parent-session",
      totalTokens: 900_000,
      totalTokensFresh: false,
      updatedAt: 1,
    };
    await replaceParentTranscript(root, storePath, parentEntry.sessionId, [
      {
        type: "message",
        id: "usage",
        parentId: null,
        timestamp: "2026-06-27T00:00:01.000Z",
        message: {
          role: "assistant",
          content: "latest",
          usage: {
            input: 12,
            output: 15_104,
            cacheRead: 819_661,
            cacheWrite: 93_130,
            contextUsage: {
              state: "available",
              promptTokens: 148_874,
              totalTokens: 163_978,
            },
            total: 927_907,
          },
        },
      },
      {
        type: "message",
        id: "side-branch",
        parentId: "usage",
        timestamp: "2026-06-27T00:00:02.000Z",
        message: {
          role: "assistant",
          content: `side branch ${"x".repeat(1_100_000)}`,
          usage: {
            input: 9_000,
            output: 1_000,
            contextUsage: {
              state: "available",
              promptTokens: 9_000,
              totalTokens: 10_000,
            },
          },
        },
      },
      {
        type: "leaf",
        id: "active-leaf",
        parentId: "side-branch",
        timestamp: "2026-06-27T00:00:03.000Z",
        targetId: "usage",
      },
    ]);

    await expect(resolveParentForkDecision({ parentEntry, storePath })).resolves.toMatchObject({
      status: "skip",
      reason: "parent-too-large",
      parentTokens: 163_978,
    });
  });

  it.each(["compaction", "reset"] as const)(
    "forks retained messages without reviving their usage before %s",
    async (boundaryType) => {
      const root = sessionDirs.make();
      const storePath = path.join(root, "sessions.json");
      const parentSessionKey = "agent:main:main";
      const sessionKey = "agent:main:subagent:child";
      const parentEntry = {
        sessionId: "parent-session",
        totalTokens: 10_000,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        updatedAt: 1,
      };
      await replaceParentTranscript(root, storePath, parentEntry.sessionId, [
        {
          type: "message",
          id: "retained",
          parentId: null,
          timestamp: "2026-06-27T00:00:01.000Z",
          message: {
            role: "assistant",
            content: "retained answer",
            __openclaw: { upstreamUserText: "private replay ".repeat(35_000) },
            providerReplay: {
              v: 1,
              type: "openai-responses-compaction",
              data: "retired checkpoint ".repeat(25_000),
              provider: "openai",
              api: "openai-responses",
              model: "gpt-5.6-luna",
              baseUrlHash: "synthetic",
            },
            usage: { contextUsage: { state: "available", totalTokens: 150_000 } },
          },
        },
        { type: "opaque-synthetic", id: "opaque-keep", parentId: "retained" },
        {
          type: boundaryType,
          id: "boundary",
          parentId: "opaque-keep",
          timestamp: "2026-06-27T00:00:02.000Z",
          firstKeptEntryId: "opaque-keep",
          ...(boundaryType === "compaction"
            ? { summary: "compact context", tokensBefore: 150_000 }
            : { reason: "reset" }),
        },
      ]);
      await replaceSessionEntry(
        { agentId: "main", sessionKey: parentSessionKey, storePath },
        parentEntry,
      );

      await expect(resolveParentForkDecision({ parentEntry, storePath })).resolves.toMatchObject({
        status: "fork",
        parentTokens: 10_000,
      });
      const result = await forkSessionEntryFromParent({
        agentId: "main",
        parentSessionKey,
        sessionKey,
        storePath,
        fallbackEntry: { sessionId: "", updatedAt: 2 },
      });
      expect(result).toMatchObject({
        status: "forked",
        decision: { status: "fork", parentTokens: 10_000 },
      });
      if (result.status !== "forked") {
        throw new Error("expected fork");
      }
      await expect(
        loadTranscriptEvents({
          agentId: "main",
          sessionId: result.fork.sessionId,
          sessionKey,
          storePath,
        }),
      ).resolves.toContainEqual(expect.objectContaining({ id: "retained" }));
      const context = readCodexSessionContext(
        { agentId: "main", sessionId: result.fork.sessionId, sessionKey, storePath },
        (messages) => Array.from(messages),
      );
      expect(context).toContainEqual(expect.objectContaining({ content: "retained answer" }));
    },
  );

  it.each([
    { fresh: false, side: false },
    { fresh: true, side: false },
    { fresh: true, side: true },
  ])(
    "rejects post-usage transcript growth with freshness $fresh and selected side append $side",
    async ({ fresh, side }) => {
      const root = sessionDirs.make();
      const storePath = path.join(root, "sessions.json");
      const parentSessionKey = "agent:main:main";
      const sessionKey = "agent:main:subagent:child";
      const parentEntry = {
        sessionId: "parent-session",
        totalTokens: 80_000,
        totalTokensFresh: fresh,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        updatedAt: 1,
      };
      const parentScope = {
        agentId: "main",
        sessionId: parentEntry.sessionId,
        sessionKey: parentSessionKey,
        storePath,
      };
      await replaceParentTranscript(root, storePath, parentEntry.sessionId, [
        {
          type: "message",
          id: "usage",
          parentId: null,
          timestamp: "2026-06-27T00:00:01.000Z",
          message: {
            role: "assistant",
            content: "latest model call",
            usage: {
              input: 12,
              output: 10_000,
              contextUsage: {
                state: "available",
                promptTokens: 70_000,
                totalTokens: 80_000,
              },
            },
          },
        },
      ]);
      await replaceSessionEntry(
        { agentId: "main", sessionKey: parentSessionKey, storePath },
        parentEntry,
      );
      await appendTranscriptMessage(parentScope, {
        eventId: "tool-call",
        parentId: "usage",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            {
              type: "toolCall",
              id: "tail-call",
              name: "exec",
              arguments: { command: "synthetic tail" },
            },
          ],
        },
      });
      const tailText = `large appended tool result ${"x".repeat(100_000)}`;
      await appendTranscriptMessage(parentScope, {
        eventId: "tail",
        parentId: "tool-call",
        message: {
          role: "toolResult",
          toolCallId: "tail-call",
          toolName: "exec",
          content: [{ type: "text", text: tailText }],
          isError: false,
        },
      });
      if (side) {
        const events = await loadTranscriptEvents(parentScope);
        for (const event of events) {
          if (isRecord(event) && (event.id === "tool-call" || event.id === "tail")) {
            event.appendMode = "side";
          }
        }
        await replaceTranscriptEvents(parentScope, events);
        await appendTranscriptEvent(parentScope, {
          type: "leaf",
          id: "selected-tail",
          parentId: "tail",
          targetId: "tail",
          appendParentId: "tail",
        });
      }
      const storedParent = loadSessionEntry({
        agentId: "main",
        sessionKey: parentSessionKey,
        storePath,
      });
      expect(storedParent).toMatchObject({
        totalTokens: 80_000,
        totalTokensFresh: fresh,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });

      await expect(resolveParentForkDecision({ parentEntry, storePath })).resolves.toMatchObject({
        status: "skip",
        reason: "parent-too-large",
      });

      const result = await forkSessionEntryFromParent({
        agentId: "main",
        parentSessionKey,
        sessionKey,
        storePath,
        fallbackEntry: { sessionId: "", updatedAt: 2 },
      });
      const decision =
        result.status === "forked" || result.status === "skipped" ? result.decision : undefined;
      expect(result).toMatchObject({
        status: "skipped",
        reason: "decision-skip",
        decision: { status: "skip", reason: "parent-too-large", parentTokens: expect.any(Number) },
      });
      expect(decision?.parentTokens).toBeGreaterThan(100_000);
      expect(decision?.parentTokens).toBeLessThan(110_000);
    },
  );
});

it.each([undefined, "another-parent"])(
  "prepares a populated thread without overwriting its transcript (parent: %s)",
  async (parentSession) => {
    const root = sessionDirs.make();
    const storePath = path.join(root, "sessions.json");
    const parentSessionKey = "agent:main:mattermost:channel:dev";
    const scope = { agentId: "main", sessionKey: `${parentSessionKey}:thread:post`, storePath };
    const child = { sessionId: "posted-thread", updatedAt: 2 };
    const target = { ...scope, sessionId: child.sessionId };
    await replaceSessionEntry(
      { ...scope, sessionKey: parentSessionKey },
      {
        sessionId: "channel",
        updatedAt: 1,
      },
    );
    await replaceSessionEntry(scope, child);
    const timestamp = "2026-12-08T00:00:00.000Z";
    await replaceTranscriptEvents(
      { ...target, sessionKey: parentSessionKey, sessionId: "channel" },
      [
        { type: "session", id: "channel", version: 3, cwd: root, timestamp },
        {
          type: "message",
          id: "q",
          parentId: null,
          timestamp,
          message: { role: "user", content: "Channel" },
        },
      ],
    );
    await replaceTranscriptEvents(target, [
      { type: "session", id: child.sessionId, version: 3, cwd: root, timestamp, parentSession },
      {
        type: "message",
        id: "post",
        parentId: null,
        timestamp,
        message: { role: "assistant", content: "Thread starter" },
      },
    ]);
    const before = await loadTranscriptEvents(target);
    expect(before).toHaveLength(2);
    const prepare = (entry = child, sessionKey = scope.sessionKey) =>
      prepareReplySessionParentFork({
        ...scope,
        sessionKey,
        parentSessionKey,
        sessionEntry: entry,
        alreadyForked: false,
        config: {},
        readEntry: (key) => loadSessionEntry({ ...scope, sessionKey: key }),
        warn: () => {},
      });
    const prepared = prepare();
    if (parentSession) {
      await expect(prepared).rejects.toThrow(
        "Parent fork target already contains another transcript",
      );
      expect(await loadTranscriptEvents(target)).toEqual(before);
      return;
    }
    const entry = await prepared;
    expect(entry).toEqual(child);
    await replaceSessionEntry(scope, entry);
    expect(loadSessionEntry(scope)?.forkedFromParent).toBeUndefined();
    expect(loadSessionEntry(scope)?.forkSource).toBeUndefined();
    await appendTranscriptMessage(target, {
      eventId: "reply",
      parentId: "post",
      message: { role: "user", content: "Reply", timestamp: Date.now() },
    });
    expect(await loadTranscriptEvents(target)).toEqual([
      ...before,
      expect.objectContaining({ id: "reply", parentId: "post" }),
    ]);

    await appendTranscriptMessage(
      { ...scope, sessionKey: parentSessionKey, sessionId: "channel" },
      {
        eventId: "large-turn",
        parentId: "q",
        message: {
          role: "assistant",
          content: "Channel update",
          timestamp: Date.now(),
          usage: { contextUsage: { state: "available", totalTokens: 150_000 } },
        },
      },
    );
    const fresh = { sessionId: "fresh-thread", updatedAt: 3 };
    const freshKey = `${parentSessionKey}:thread:fresh`;
    await replaceSessionEntry({ ...scope, sessionKey: freshKey }, fresh);
    expect((await prepare(fresh, freshKey)).forkedFromParent).toBe(true);
    const empty = { sessionId: "empty-thread", updatedAt: 4 };
    const emptyKey = `${parentSessionKey}:thread:empty`;
    await replaceSessionEntry({ ...scope, sessionKey: emptyKey }, empty);
    await replaceTranscriptEvents({ ...scope, sessionKey: emptyKey, sessionId: empty.sessionId }, [
      { type: "session", id: empty.sessionId, version: 3, cwd: root, timestamp },
    ]);
    expect(await prepare(empty, emptyKey)).toEqual(empty);
    expect(await prepare()).toEqual(child);
  },
);

it("reuses the recorded thread window and its committed fork on retry", async () => {
  const root = sessionDirs.make();
  const storePath = path.join(root, "sessions.json");
  const parentSessionKey = "agent:main:main";
  const scope = { agentId: "main", sessionKey: "agent:main:thread:child", storePath };
  const parent = {
    sessionId: "parent",
    updatedAt: 1,
    cliSessionBindings: {
      "claude-cli": { sessionId: "native-parent", resumeCheckpointId: "checkpoint" },
    },
  };
  const child = { sessionId: "recorded-child", updatedAt: 2 };
  await replaceSessionEntry({ ...scope, sessionKey: parentSessionKey }, parent);
  await replaceSessionEntry(scope, child);
  const history = [
    {
      type: "message",
      id: "question",
      parentId: null,
      timestamp: "2026-12-08T00:00:00.000Z",
      message: { role: "user", content: "Keep this" },
    },
  ];
  await replaceParentTranscript(root, storePath, parent.sessionId, history);
  const prepare = () =>
    prepareReplySessionParentFork({
      ...scope,
      parentSessionKey,
      sessionEntry: child,
      alreadyForked: false,
      config: {},
      readEntry: (sessionKey) => loadSessionEntry({ ...scope, sessionKey }),
      warn: () => {},
    });
  const forked = await prepare();
  expect(forked.sessionId).toBe(child.sessionId);
  expect(forked.cliSessionBindings).toBeUndefined();
  const target = { ...scope, sessionId: child.sessionId };
  const copied = await loadTranscriptEvents(target);
  expect(copied).toEqual(expect.arrayContaining(history));
  await replaceParentTranscript(root, storePath, parent.sessionId, [
    ...history,
    {
      type: "message",
      id: "later",
      parentId: "question",
      timestamp: "2026-12-08T00:00:01.000Z",
      message: { role: "user", content: "Not in the original fork" },
    },
  ]);
  expect(await prepare()).toEqual(forked);
  expect(await loadTranscriptEvents(target)).toEqual(copied);
  await replaceSessionEntry(scope, forked);
  const database = new DatabaseSync(
    resolveOpenClawAgentSqlitePath(
      toDatabaseOptions(resolveSqliteStoreScope(storePath, { agentId: "main" })),
    ),
    { readOnly: true },
  );
  try {
    expect(
      database
        .prepare("SELECT count(*) AS count FROM session_windows WHERE session_key = ?")
        .get(scope.sessionKey)?.count,
    ).toBe(1);
  } finally {
    database.close();
  }
});

it("rejects an unavailable parent transcript instead of continuing without it", async () => {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const scope = { agentId: "main", sessionKey: "agent:main:thread:child", storePath };
  const parentSessionKey = "agent:main:main";
  const child = { sessionId: "recorded-child", updatedAt: 2 };
  await replaceSessionEntry(
    { ...scope, sessionKey: parentSessionKey },
    { sessionId: "empty-parent", updatedAt: 1 },
  );
  await replaceSessionEntry(scope, child);
  await expect(
    prepareReplySessionParentFork({
      ...scope,
      parentSessionKey,
      sessionEntry: child,
      alreadyForked: false,
      config: {},
      readEntry: (sessionKey) => loadSessionEntry({ ...scope, sessionKey }),
      warn: () => {},
    }),
  ).rejects.toThrow("Could not copy the parent conversation");
  expect(await loadTranscriptEvents({ ...scope, sessionId: child.sessionId })).toEqual([]);
  expect(loadSessionEntry(scope)?.sessionId).toBe(child.sessionId);
});
