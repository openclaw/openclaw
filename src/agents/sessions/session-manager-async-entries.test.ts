import fs from "node:fs/promises";
import path from "node:path";
import { serialize } from "node:v8";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { persistCompactionBoundaryWithSessionEntryAsync } from "../../config/sessions/session-accessor.sqlite-compaction-runtime.js";
import * as hostTranscriptWriter from "../../config/sessions/session-accessor.sqlite-transcript-write.kernel.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { readPreparedSessionCompactionInWorker } from "../../config/sessions/session-compaction-prepared.js";
import { readAgentToolUsageStatus } from "../../config/sessions/tool-usage.js";
import {
  getOwnedSessionTranscriptActor,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../../infra/diagnostic-events.js";
import { SessionManager } from "../../plugin-sdk/agent-sessions.js";
import { withPluginRuntimePluginScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createRunToolUsageRecorder } from "../tool-usage-recorder.js";
import { withSessionCompactionPersistenceAsync } from "./session-compaction-persistence.js";
import * as actorAppend from "./session-manager-actor-append.js";
import { sessionScope } from "./session-manager-fixtures.test-support.js";
import * as persistenceReceipt from "./session-manager-persistence-error.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import type { SessionEntry } from "./session-manager-types.js";

afterEach(() => vi.restoreAllMocks());

it("carries admitted usage through manager and direct appends for a logical session-store locator", () =>
  withOpenClawTestState({ label: "usage-actor-locator", scenario: "minimal" }, async (state) => {
    const target = {
      ...sessionScope(state.statePath("agents", "main", "sessions", "sessions.json"), "usage"),
      env: state.env,
    };
    const now = Date.UTC(2026, 10, 1);
    const toolId = "openclaw:core:read";
    await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: now });
    const recorder = expectDefined(
      createRunToolUsageRecorder({
        agentId: "main",
        runId: "synthetic-usage-run",
        config: { agents: { defaults: { experimental: { usageRankedToolIndex: true } } } },
        log: {
          warn: (message) => {
            throw new Error(message);
          },
        },
        now: () => now,
      }),
      "enabled recorder",
    );
    try {
      await withSelectedTranscriptReader(
        target,
        async () => {
          const binding = expectDefined(getOwnedSessionTranscriptActor(target), "admitted actor");
          expect(binding.database.path).not.toBe(target.storePath);
          await recorder.bindTranscript(binding.database);
          binding.toolUsageRecorder = recorder;
          const manager = await SessionManager.openAsync(target, state.workspaceDir);
          await manager.appendCustomEntryAsync("usage-admission", {});
          const options = { agentId: "main", env: state.env, now };
          expect(await readAgentToolUsageStatus(options)).toMatchObject({
            liveSince: now,
            rows: [],
          });
          recorder.record(toolId);
          await manager.appendMessageAsync(makeUserMessage("Synthetic manager append", now));
          expect((await readAgentToolUsageStatus(options)).rows).toEqual([
            { toolId, score: 1, updatedAt: now },
          ]);
          recorder.record(toolId);
          await SessionManager.appendMessageToTranscriptAsync(target, {
            role: "custom",
            customType: "usage-direct-append",
            content: "Synthetic direct append",
            display: true,
            timestamp: now,
          });
          expect((await readAgentToolUsageStatus(options)).rows).toEqual([
            { toolId, score: 2, updatedAt: now },
          ]);
        },
        true,
      );
    } finally {
      await recorder.settle();
    }
  }));

async function withFixture(
  name: string,
  run: (fixture: {
    target: Parameters<typeof SessionManager.openAsync>[0];
    manager: SessionManager;
    seed: string;
    reopen: () => Promise<SessionManager>;
  }) => Promise<void>,
  guardHostWrites = true,
) {
  await withOpenClawTestState({ label: `async-entry-${name}` }, async (state) => {
    const target = sessionScope(path.join(state.agentDir("main"), "openclaw-agent.sqlite"), name);
    await replaceSessionEntry(target, { sessionId: name, updatedAt: 1 });
    const reopen = () => SessionManager.openAsync(target, state.workspaceDir);
    const manager = await reopen();
    if (guardHostWrites) {
      refuseHostWrites();
    }
    const seed = expectDefined(
      await manager.appendMessageAsync(makeUserMessage("Seed", 1)),
      "committed seed entry id",
    );
    await run({ target, manager, seed, reopen });
  });
}

const rawEntry = (id: string, parentId: string): Extract<SessionEntry, { type: "custom" }> => ({
  type: "custom",
  customType: id,
  id,
  parentId,
  timestamp: new Date(0).toISOString(),
});
function refuseHostWrites() {
  const refuse = () => {
    throw new Error("Transcript persistence ran on the host");
  };
  vi.spyOn(hostTranscriptWriter, "appendTranscriptEventSnapshotSync").mockImplementation(refuse);
  vi.spyOn(hostTranscriptWriter, "appendTranscriptMessageSnapshotSync").mockImplementation(refuse);
}

function entryCases(manager: SessionManager, seed: string) {
  const data = () => ({ source: "fixture" });
  return Object.entries({
    custom: () => manager.appendCustomEntryAsync("plugin-state", { count: 1 }),
    session_info: () => manager.appendSessionInfoAsync("  Name\ncontinued  "),
    custom_message: () =>
      manager.appendCustomMessageEntryAsync("notice", "Visible custom entry", true, data()),
    reset: () => manager.appendResetBoundaryAsync("reset", seed),
    compaction: () =>
      manager.appendCompactionAsync("Summary", seed, 120, data(), true, undefined, 20),
    label: () => manager.appendLabelChangeAsync(seed, "bookmark"),
  }).map(([type, append]) => ({ type, append }));
}

it("commits every awaited entry family in call order with stable ids, ancestry, and reopened state", async () => {
  await withFixture("family", async ({ manager, seed, reopen }) => {
    const cases = entryCases(manager, seed);
    const settled: string[] = [];
    const ids = await Promise.all(
      cases.map(({ type, append }) =>
        append().then((id) => {
          expect(manager.getEntry(id)).toMatchObject({ id, type });
          settled.push(type);
          return id;
        }),
      ),
    );
    expect(settled).toEqual(cases.map(({ type }) => type));
    expect(new Set(ids).size).toBe(cases.length);
    expect(manager.getEntries().map(({ id, parentId, type }) => ({ id, parentId, type }))).toEqual([
      { id: seed, parentId: null, type: "message" },
      ...ids.map((id, index) => ({
        id,
        parentId: index === 0 ? seed : ids[index - 1],
        type: cases[index]!.type,
      })),
    ]);
    expect(manager.getLeafId()).toBe(ids.at(-1));
    expect(manager.getAppendParentId()).toBe(ids.at(-1));
    expect(manager.getSessionName()).toBe("Name continued");
    expect(manager.getLabel(seed)).toBe("bookmark");
    expect(manager.getBoundaryCount()).toBe(2);
    const reopened = await reopen();
    expect(reopened.getEntries()).toEqual(manager.getEntries());
    expect(reopened.getLeafId()).toBe(manager.getLeafId());
    expect(reopened.getLabel(seed)).toBe("bookmark");
  });
});

it("awaits leaf, branch, raw persistence, and static transcript operations without host writes", async () => {
  await withFixture("navigation", async ({ target, manager, seed, reopen }) => {
    const tail = await manager.appendCustomEntryAsync("tail", { retained: true });
    const selectedLeaf = {
      targetId: seed,
      appendParentId: tail,
      appendMode: "side" as const,
    };
    expect(await manager.appendLeafControlAsync(selectedLeaf)).toMatchObject({
      ...selectedLeaf,
      type: "leaf",
    });
    const leafReopened = await reopen();
    expect(leafReopened.getLeafId()).toBe(seed);
    expect(leafReopened.getAppendParentId()).toBe(tail);
    expect(leafReopened.getAppendMode()).toBe("side");

    const newerUser = expectDefined(
      await leafReopened.appendMessageAsync(makeUserMessage("Newer turn", 2)),
      "committed newer user id",
    );
    const beforeStaleLeaf = await loadTranscriptEvents(target);
    await expect(manager.appendLeafControlAsync(selectedLeaf)).rejects.toThrow(
      "Transcript changed",
    );
    expect(manager.getLeafId()).toBe(seed);
    expect(manager.getAppendParentId()).toBe(tail);
    expect(await loadTranscriptEvents(target)).toEqual(beforeStaleLeaf);
    await manager.reloadPersistedTranscriptAsync();
    expect(manager.getLeafId()).toBe(newerUser);

    for (const branchTarget of [seed, null]) {
      const directSummary = await manager.branchWithSummaryAsync(branchTarget, "Explicit branch");
      expect(manager.getEntry(directSummary)).toMatchObject({
        type: "branch_summary",
        parentId: branchTarget,
        fromId: branchTarget ?? "root",
      });
      expect(manager.getBranch().map((entry) => entry.id)).toEqual(
        branchTarget === null ? [directSummary] : [seed, directSummary],
      );
      const directReopened = await reopen();
      expect(directReopened.getBranch()).toEqual(manager.getBranch());
    }

    await manager.branchAsync(seed);
    const summary = await manager.branchWithSummaryAsync(
      seed,
      "Selected branch",
      { source: "fixture" },
      true,
    );
    expect(manager.getEntry(summary)).toMatchObject({
      type: "branch_summary",
      parentId: seed,
      fromId: seed,
    });
    expect(manager.getLeafId()).toBe(summary);
    await manager.resetLeafAsync();
    const root = await manager.appendCustomEntryAsync("new-root");
    expect(manager.getEntry(root)?.parentId).toBeNull();

    const raw = { ...rawEntry("raw-entry-id", root), customType: "raw-entry", data: 7 };
    expect(await manager.persistAsync(raw)).toBeUndefined();
    await manager.reloadPersistedTranscriptAsync();
    expect(manager.getEntry(raw.id)).toEqual(raw);
    const staticId = await SessionManager.appendMessageToTranscriptAsync(target, {
      role: "custom",
      customType: "static-note",
      content: "Committed static note",
      display: true,
      timestamp: 2,
    });
    const reopened = await reopen();
    expect(reopened.getEntry(staticId)).toMatchObject({
      id: staticId,
      parentId: raw.id,
      type: "message",
      message: { content: "Committed static note" },
    });
    expect(reopened.getLeafId()).toBe(staticId);
  });
});

it.each(["actor", "worker"] as const)(
  "keeps raw %s persist receipts bounded without rebuilding the caller's retained view",
  async (backend) => {
    const receiptBytes: number[] = [];
    for (const count of [16, 512, 4096]) {
      await withFixture(
        `raw-receipt-${count}`,
        async ({ target, manager: seedManager, reopen }) => {
          const header = seedManager.getHeader();
          const history = Array.from({ length: count }, (_, index) => ({
            ...rawEntry(`history-${index}`, index ? `history-${index - 1}` : ""),
            parentId: index ? `history-${index - 1}` : null,
            data: { text: "x".repeat(1024) },
          }));
          await replaceTranscriptEvents(target, [header, ...history]);
          const persist = async () => {
            const manager = await reopen();
            const before = manager.getEntries();
            const entry = rawEntry("raw-append", "history-0");
            const capture = vi.spyOn(persistenceReceipt, "receiveSessionManagerCommit");
            const actorCapture = vi.spyOn(actorAppend, "appendSessionManagerActor");
            try {
              await expect(
                manager.persistAsync(entry, { appendIntent: "active-branch" }),
              ).resolves.toMatchObject({
                appended: true,
                effectiveParentId: `history-${count - 1}`,
              });
              const value =
                backend === "actor"
                  ? (await expectDefined(actorCapture.mock.results.at(-1), "actor reply").value)
                      .committed.value
                  : (await expectDefined(capture.mock.results.at(-1), "metadata reply").value)
                      .value;
              receiptBytes.push(serialize(value).byteLength);
            } finally {
              capture.mockRestore();
              actorCapture.mockRestore();
            }
            expect(manager.getEntries()).toEqual(before);
            expect(manager.getEntry(entry.id)).toBeUndefined();
            expect(entry.parentId).toBe("history-0");
            const expected = [...history, { ...entry, parentId: `history-${count - 1}` }];
            expect((await reopen()).getEntries()).toEqual(expected);
            await manager.reloadPersistedTranscriptAsync();
            expect(manager.getEntries()).toEqual(expected);
          };
          if (backend === "actor") {
            await withSelectedTranscriptReader(target, persist, true);
          } else {
            await persist();
          }
        },
      );
    }
    expect(
      receiptBytes.every((bytes) => bytes < 4096),
      JSON.stringify(receiptBytes),
    ).toBe(true);
    expect(Math.max(...receiptBytes) - Math.min(...receiptBytes)).toBeLessThan(128);
  },
);

it("propagates queued write revocation and user/custom commit failures without publishing or falling back", async () => {
  await withFixture("failure", async ({ target, manager, seed }) => {
    const before = await loadTranscriptEvents(target);
    const entries = manager.getEntries();
    const appenders: Array<() => Promise<unknown>> = [
      ...entryCases(manager, seed).map(({ append }) => append),
      () => manager.appendLeafControlAsync({ targetId: seed, appendParentId: seed }),
      () => manager.branchWithSummaryAsync(seed, "Refused branch"),
      () => manager.persistAsync(rawEntry("refused-raw", seed)),
    ];
    for (const append of appenders) {
      let active = true;
      const pending = withSessionTranscriptWriteAssertion(
        target,
        () => {
          if (!active) {
            throw new Error("write owner revoked");
          }
        },
        append,
      );
      active = false;
      await expect(pending).rejects.toThrow("write owner revoked");
    }
    for (const message of [
      makeUserMessage("Refused user", 2),
      {
        role: "custom" as const,
        customType: "refused-note",
        content: "Refused custom",
        display: true,
        timestamp: 3,
      },
    ]) {
      const commit = vi.fn(() => {
        throw new Error("fresh commit refused");
      });
      await expect(
        manager.appendMessageAsync(message, { beforeFreshMessageCommit: commit }),
      ).rejects.toThrow("fresh commit refused");
      expect(commit).toHaveBeenCalledOnce();
    }
    await expect(
      manager.persistAsync(rawEntry("stale-write", seed), { expectedMutationAt: null }),
    ).rejects.toThrow();
    expect(manager.getEntries()).toEqual(entries);
    expect(await loadTranscriptEvents(target)).toEqual(before);
    const recovered = await manager.appendCustomEntryAsync("after-failure");
    expect(manager.getEntry(recovered)?.parentId).toBe(seed);
  });
});

it("prepares current compaction facts in one native extraction after source custody probes", async () => {
  await withFixture("compaction-preparation", async ({ target, manager }) => {
    await manager.appendCustomEntryAsync("retained-plugin-data", { value: 42 });
    await replaceSessionEntry(target, {
      sessionId: target.sessionId,
      updatedAt: 2,
      label: "Updated after opening",
      compactionCount: 3,
    });
    await waitForDiagnosticEventsDrained();
    const requests: string[] = [];
    const unsubscribe = onInternalDiagnosticEvent(
      (event) => {
        if (
          event.type === "worker.request" &&
          event.phase === "queued" &&
          event.kind === "sessionTranscript"
        ) {
          requests.push(event.requestClass);
        }
      },
      { include: ["worker.request"] },
    );
    const sql = observeHostDataSql();
    try {
      const prepared = await readPreparedSessionCompactionInWorker(target, { kind: "preflight" });
      if (prepared.status !== "preflight") {
        throw new Error("expected preflight facts");
      }
      await waitForDiagnosticEventsDrained();
      expect(requests).toEqual(["execute", "execute", "task"]);
      expect(prepared.reads.extractedRows).toBe(prepared.eventCount + 1);
      expect(sql.queries).toEqual([]);
      expect(prepared.sessionTarget).toEqual(target);
      expect(prepared.entry).toMatchObject({
        sessionId: target.sessionId,
        label: "Updated after opening",
        compactionCount: 3,
      });
      expect(prepared.runtimeEntry).toEqual(prepared.entry);
      expect(prepared).not.toHaveProperty("sessionManager");
      expect(prepared.eventCount).toBeGreaterThan(0);
    } finally {
      sql.restore();
      unsubscribe();
    }
  });
});

it("keeps the requested entry separate from the persisted compaction window owner", async () => {
  await withOpenClawTestState({ label: "compaction-window-owner" }, async (state) => {
    const requested = {
      agentId: "main",
      sessionId: "window-owner",
      sessionKey: "agent:main:window-alias",
      storePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
    };
    await replaceSessionEntry(requested, {
      sessionId: requested.sessionId,
      updatedAt: 2,
      label: "Alias metadata",
    });
    const target = sessionScope(requested.storePath, requested.sessionId);
    await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage("Window-owned content", 1));
    const prepared = await readPreparedSessionCompactionInWorker(requested, { kind: "preflight" });
    if (prepared.status !== "preflight") {
      throw new Error("expected preflight facts");
    }
    expect(prepared.sessionTarget).toEqual(target);
    expect(prepared.entry).toMatchObject({ label: "Alias metadata" });
    expect(prepared.runtimeEntry?.label).toBeUndefined();
    expect(prepared).not.toHaveProperty("sessionManager");
  });
});

it("adopts a compaction owner's canonical parent without a host reload", async () => {
  await withFixture(
    "compaction-parent",
    async ({ target, manager, seed: first, reopen }) => {
      const tail = await manager.appendCustomEntryAsync("side-history");
      const sql = observeHostDataSql();
      let boundary: string;
      try {
        boundary = await withSessionCompactionPersistenceAsync(
          manager,
          (prepared) =>
            persistCompactionBoundaryWithSessionEntryAsync(target, {
              prepared: {
                ...prepared,
                event: { ...prepared.event, parentId: first },
                appendIntent: undefined,
              },
              transcriptByteCompactionLatch: {
                activeBytes: 2048,
                sessionId: target.sessionId,
                maxBytes: 1024,
              },
            }),
          () => manager.appendCompactionAsync("Summary", first, 100),
        );
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
      expect(manager.getBranch().map(({ id }) => id)).toEqual([first, boundary]);
      expect(manager.getEntry(tail)).toMatchObject({ id: tail });
      expect(manager.getEntry(boundary)).toMatchObject({ parentId: first, type: "compaction" });
      const reopened = await reopen();
      expect(reopened.getEntries()).toEqual(manager.getEntries());
      expect(reopened.getBranch()).toEqual(manager.getBranch());
    },
    false,
  );
});

it("deduplicates legacy session methods across managers while preserving immediate results", () => {
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  withPluginRuntimePluginScope({ pluginId: "session-compat-family" }, () => {
    for (let index = 0; index < 2; index++) {
      const manager = SessionManager.inMemory();
      const id = manager.appendCustomEntry("legacy", { index });
      expect(manager.getEntry(id)).toMatchObject({ id, customType: "legacy", data: { index } });
      const info = manager.appendSessionInfo("Legacy name");
      expect(manager.getEntry(info)).toMatchObject({ id: info, type: "session_info" });
    }
  });
  expect(warning).toHaveBeenCalledTimes(2);
  for (const method of ["appendCustomEntry", "appendSessionInfo"]) {
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining(
        `Plugin session-compat-family: SessionManager.${method} is deprecated; use ${method}Async`,
      ),
      { code: "DEP_SESSION_PERSISTENCE", type: "DeprecationWarning" },
    );
  }
});

it("preserves budgeted split-turn eligibility for large single-turn sessions in worker preflight", async () => {
  await withOpenClawTestState({ label: "compaction-worker-large-single" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const largeTarget = sessionScope(storePath, "large-single-turn");
    await replaceSessionEntry(largeTarget, { sessionId: largeTarget.sessionId, updatedAt: 1 });
    const largeManager = await SessionManager.openAsync(largeTarget, state.workspaceDir);
    await largeManager.appendMessageAsync(makeUserMessage("Analyze large tool output", 1));
    await largeManager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
      api: "openai-responses",
      provider: "openai",
      model: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    });
    await largeManager.appendMessageAsync({
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: "x".repeat(120_000) }],
      isError: false,
      timestamp: 3,
    });
    await largeManager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      api: "openai-responses",
      provider: "openai",
      model: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 4,
    });
    const largePrepared = await readPreparedSessionCompactionInWorker(largeTarget, {
      kind: "preflight",
      keepRecentTokens: 24_000,
    });
    expect(largePrepared.status).toBe("preflight");
    expect(largePrepared.reason).toBeUndefined();

    const smallTarget = sessionScope(storePath, "small-single-turn");
    await replaceSessionEntry(smallTarget, { sessionId: smallTarget.sessionId, updatedAt: 1 });
    const smallManager = await SessionManager.openAsync(smallTarget, state.workspaceDir);
    await smallManager.appendMessageAsync(makeUserMessage("Short question", 1));
    await smallManager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "text", text: "Short answer." }],
      api: "openai-responses",
      provider: "openai",
      model: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    });
    const smallPrepared = await readPreparedSessionCompactionInWorker(smallTarget, {
      kind: "preflight",
      keepRecentTokens: 24_000,
    });
    expect(smallPrepared.status).toBe("preflight");
    expect(smallPrepared.reason).toBe("Nothing to compact (session too small)");

    const wsTarget = sessionScope(storePath, "workspace-keep-budget");
    const wsEntry = { sessionId: wsTarget.sessionId, updatedAt: 1 };
    await replaceSessionEntry(wsTarget, wsEntry);
    const wsManager = await SessionManager.openAsync(wsTarget, state.workspaceDir);
    await wsManager.appendMessageAsync(makeUserMessage("Run the read tool and summarize.", 1));
    await wsManager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "toolCall", id: "call_ws_sqlite", name: "read", arguments: {} }],
      api: "openai-responses",
      provider: "openai",
      model: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    });
    await wsManager.appendMessageAsync({
      role: "toolResult",
      toolCallId: "call_ws_sqlite",
      toolName: "read",
      content: [{ type: "text", text: "x".repeat(12_000) }],
      isError: false,
      timestamp: 3,
    });
    await wsManager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      api: "openai-responses",
      provider: "openai",
      model: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 4,
    });

    const { prepareGatewaySessionCompaction } =
      await import("../../gateway/server-methods/sessions-compaction-runner.js");
    const cfg = {
      agents: {
        defaults: {
          model: { primary: "fixture/model" },
          workspace: state.workspaceDir,
        },
      },
    };
    const beforeWorkspaceSetting = await prepareGatewaySessionCompaction({
      agentId: wsTarget.agentId,
      cfg,
      entry: wsEntry,
      sessionId: wsTarget.sessionId,
      sessionKey: wsTarget.sessionKey,
      sessionStoreKey: wsTarget.sessionKey,
      storePath: wsTarget.storePath,
    });
    expect(beforeWorkspaceSetting.reason).toBe("Nothing to compact (session too small)");

    await fs.mkdir(path.join(state.workspaceDir, ".openclaw"), { recursive: true });
    await fs.writeFile(
      path.join(state.workspaceDir, ".openclaw", "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 1_000 } }),
      "utf8",
    );
    const { clearPreparedEmbeddedAgentSettings } = await import("../agent-project-settings.js");
    clearPreparedEmbeddedAgentSettings([wsTarget.sessionId]);

    const afterWorkspaceSetting = await prepareGatewaySessionCompaction({
      agentId: wsTarget.agentId,
      cfg,
      entry: wsEntry,
      sessionId: wsTarget.sessionId,
      sessionKey: wsTarget.sessionKey,
      sessionStoreKey: wsTarget.sessionKey,
      storePath: wsTarget.storePath,
    });
    expect(afterWorkspaceSetting.reason).toBeUndefined();
  });
});
