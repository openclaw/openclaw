import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { resolveMemorySearchIndexConfig } from "../agents/memory-search.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions/paths.js";
import {
  appendTranscriptEvent,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import {
  AUDIENCE_ROOT_KEY,
  AUDIENCE_CHILD_KEY,
  childMemoryContext,
  withChildAudience,
} from "../plugins/memory-provider-runtime.audience.test-support.js";
import {
  SecretSurfaceUnavailableError,
  setActiveDegradedSecretOwners,
} from "../secrets/runtime-degraded-state.js";
import { runtimeMemorySecretOwnerId } from "../secrets/runtime-memory-secret-owner.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveRelativeBundledPluginPublicModuleId } from "../test-utils/bundled-plugin-public-surface.js";
import * as memoryCore from "./memory-core-bundled-runtime.js";
import {
  readSessionResetRecallCutoff,
  sessionPathForFile,
  sessionPathForSessionIdentity,
} from "./memory-core-host-engine-sessions.js";
import { openMemoryHistoryReader, type MemoryHistoryOpenParams } from "./memory-host-search.js";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "./plugin-entry.js";
import { createPluginStateRuntimeStoresForTests } from "./plugin-state-test-runtime.js";

const { memoryFixture, useTestTempDirs } = await import(
  resolveRelativeBundledPluginPublicModuleId({
    fromModuleUrl: import.meta.url,
    pluginId: "knowledge",
    artifactBasename: "test-api.js",
  })
);
const tempDirs = useTestTempDirs();

const cfg: MemoryHistoryOpenParams["cfg"] = {
  memory: { search: { sources: ["sessions"], experimental: { sessionMemory: true } } },
  tools: { sessions: { visibility: "all" } },
};

it("reads selected raw history without embedding secrets while honoring source settings", () =>
  withChildAudience(true, async ({ audience, root, storePath }) => {
    const sourcePath = sessionPathForSessionIdentity("main", root.sessionId);
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionId: root.sessionId, sessionKey: AUDIENCE_ROOT_KEY, storePath },
      {
        messages: [{ message: { role: "user", content: "Keep the blue notebook." } }],
        touchSessionEntry: true,
        updateMode: "none",
      },
    );
    setActiveDegradedSecretOwners([
      {
        ownerKind: "capability",
        ownerId: runtimeMemorySecretOwnerId("main"),
        state: "unavailable",
        paths: ["memory.search.remote.apiKey"],
        refKeys: ["env:default:MISSING_MEMORY_KEY"],
        reason: "secret reference was not found",
      },
    ]);
    try {
      expect(() => resolveMemorySearchIndexConfig(cfg, "main")).toThrow(
        SecretSurfaceUnavailableError,
      );
      for (const search of [
        { sources: ["sessions"], enabled: true },
        { sources: ["memory"], enabled: true },
        { sources: ["sessions"], enabled: false },
      ] satisfies NonNullable<MemoryHistoryOpenParams["cfg"]["memory"]>["search"][]) {
        const reader = await openMemoryHistoryReader({
          cfg: {
            ...cfg,
            plugins: { slots: { memory: "knowledge" } },
            memory: { search: { ...search, experimental: { sessionMemory: true } } },
          },
          agentId: "main",
          context: childMemoryContext(audience),
        });
        if (search.enabled && search.sources.some((source) => source === "sessions")) {
          expect(await reader.listSources()).toContainEqual(
            expect.objectContaining({ id: sourcePath }),
          );
          const source = await reader.open(sourcePath);
          const lines: string[] = [];
          await expect(
            source!.read(async (page) => {
              lines.push(...page.lines);
            }),
          ).resolves.toEqual({
            complete: true,
            lineCount: 1,
          });
          expect(lines).toEqual(["User: Keep the blue notebook."]);
        } else {
          await expect(reader.listSources()).resolves.toEqual([]);
          await expect(reader.open(sourcePath)).resolves.toBeNull();
        }
      }
      const f = await historyImport(audience);
      try {
        const config: MemoryHistoryOpenParams["cfg"] = {
          ...f.api.runtime.config.current(),
          memory: { search: { sources: ["memory"] } },
        };
        f.api.runtime.config.current = () => config;
        f.tool.tool.config = config;
        f.tool.tool.workspaceDir = f.root;
        f.tool.tool.toolBindings = {
          knowledge_scribe: { kind: "memory", sources: ["memory-md", "sessions"] },
        };
        await fs.writeFile(path.join(f.root, "MEMORY.md"), "Synthetic saved notebook preference.");
        await expect(f.run()).resolves.toMatchObject({ files: [{ path: "MEMORY.md" }] });
        expect(f.complete).not.toHaveBeenCalled();
      } finally {
        await f.stop();
      }
    } finally {
      setActiveDegradedSecretOwners([]);
    }
  }));

it("reads archives without live timestamps and excludes rendered system-only sources", () =>
  withChildAudience(true, async ({ audience, root }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const reader = await openMemoryHistoryReader({
      cfg,
      agentId: "main",
      context: childMemoryContext(audience),
    });
    for (const system of [false, true]) {
      const archive = path.join(
        sessionsDir,
        `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-0${Number(system)}.000Z`,
      );
      await fs.writeFile(
        archive,
        JSON.stringify({
          type: "message",
          timestamp: "2026-10-01T11:00:00.000Z",
          message: {
            role: "user",
            content: system ? "Internal maintenance note." : "Keep the blue notebook.",
            ...(system
              ? { provenance: { kind: "internal_system", sourceTool: "maintenance" } }
              : { __openclaw: { senderIsOwner: true } }),
          },
        }),
      );
      const sourcePath = sessionPathForFile(archive);
      const reference = (await reader.listSources()).find((item) => item.id === sourcePath);
      expect(reference?.revision).toEqual(expect.any(String));
      const source = await reader.open(sourcePath);
      expect(source).not.toBeNull();
      expect(source?.reference).toEqual(reference);
      expect(source?.updatedAt).toBeUndefined();
      const lines: string[] = [];
      const origins: string[] = [];
      const read = await source!.read(async (page) => {
        source!.assertCurrent();
        await source!.assertUnchanged();
        lines.push(...page.lines);
        origins.push(...page.lineProvenance.map((item) => item.originClass));
      });
      expect(lines).toEqual([
        system ? "User: Internal maintenance note." : "User: Keep the blue notebook.",
      ]);
      expect(origins).toEqual([system ? "system" : "owner"]);
      expect(read).toEqual(system ? null : { complete: true, lineCount: 1 });
      await fs.unlink(archive);
      await expect(source!.read(async () => {})).rejects.toThrow("unavailable");
    }
  }));

it("lets a bound history callback validate and outlive the read budget, then cancels its next pass", () =>
  withChildAudience(true, async ({ audience, root, storePath }) => {
    const scope = {
      agentId: "main",
      sessionId: root.sessionId,
      sessionKey: AUDIENCE_ROOT_KEY,
      storePath,
    };
    await persistSessionTranscriptTurn(scope, {
      messages: [{ message: { role: "user", content: "notebook ".repeat(70_000) } }],
      touchSessionEntry: true,
      updateMode: "none",
    });
    const controller = new AbortController();
    const params: MemoryHistoryOpenParams = {
      cfg,
      agentId: "main",
      context: { ...childMemoryContext(audience), signal: controller.signal },
    };
    const reader = await openMemoryHistoryReader(params);
    const sourcePath = sessionPathForSessionIdentity("main", root.sessionId);
    const source = await reader.open(sourcePath);
    expect(source).not.toBeNull();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const learning = createDeferredCore();
    const releaseLearning = createDeferredCore();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const validation = source!.read(async (page) => {
        await source!.assertUnchanged();
        if (page.startLine > 0) {
          entered.resolve();
          await release.promise;
          await expect(readSessionResetRecallCutoff(scope)).resolves.toEqual({ state: "absent" });
        }
      });
      const validated = Promise.allSettled([validation]);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(60_001);
      release.resolve();
      await expect(validated).resolves.toEqual([
        { status: "fulfilled", value: expect.objectContaining({ complete: true }) },
      ]);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);

      const nextPass = source!.read(async (page) => {
        await source!.assertUnchanged();
        if (page.startLine > 0) {
          learning.resolve();
          await releaseLearning.promise;
        }
      });
      const cancelled = expect(nextPass).rejects.toMatchObject({ name: "AbortError" });
      await learning.promise;
      controller.abort();
      await cancelled;
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      await expect(source!.read(async () => {})).rejects.toMatchObject({ name: "AbortError" });

      const nextReader = await openMemoryHistoryReader({
        ...params,
        context: { ...params.context, signal: new AbortController().signal },
      });
      const nextSource = await nextReader.open(sourcePath);
      await expect(nextSource!.read(async () => {})).resolves.toMatchObject({ complete: true });
    } finally {
      controller.abort();
      release.resolve();
      releaseLearning.resolve();
      vi.useRealTimers();
    }
  }));

async function historyImport(audience: Parameters<typeof childMemoryContext>[0]) {
  const f = await memoryFixture(tempDirs);
  const api: OpenClawPluginApi = f.api;
  const tool: OpenClawPluginToolContext = f.tool.tool;
  api.runtime.state.openKeyedStoreV2 = createPluginStateRuntimeStoresForTests("knowledge", () =>
    tool.assertInvocationCurrent?.(),
  ).openKeyedStoreV2;
  const current = api.runtime.config.current({ clone: true });
  api.runtime.config.current = () => ({ ...current, ...cfg });
  tool.sessionKey = AUDIENCE_CHILD_KEY;
  tool.memoryAudience = audience;
  tool.toolBindings = { knowledge_scribe: { kind: "memory", sources: ["sessions"] } };
  const complete = vi.fn<OpenClawPluginApi["runtime"]["llm"]["complete"]>(async (input) => {
    const prompt: { fragments: { text: string }[] } = JSON.parse(input.messages[0]!.content);
    return {
      text: JSON.stringify({
        lessons: prompt.fragments.map(({ text }, fragment) => ({
          fragment,
          kind: "fact",
          text: text.slice(0, 100),
          excerpt: text.slice(0, 100),
        })),
      }),
      provider: "fixture",
      model: "fake-metadata-cost",
      agentId: "main",
      usage: {},
      execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
      audit: { caller: { kind: "plugin", id: "knowledge" } },
      stopReason: "stop",
    };
  });
  api.runtime.llm = {
    complete,
    acquireLocalService: async () => {
      throw new Error("unused");
    },
  };
  return {
    ...f,
    complete,
    run: () => f.service.memory_import_progress({ operation: "check" }, f.tool),
    claims: () => f.service.records_detail({ kind: "claim" }, f.tool),
    checkpoint: async () => {
      const found = await f.service.lookup(
        { query: "Knowledge scribe checkpoint · Learn from conversations" },
        f.tool,
      );
      return found.outcome === "found" ? f.current(found.hits[0].record.id) : undefined;
    },
    async stop() {
      for (const service of f.services) {
        await service.stop?.();
      }
    },
  };
}

function publishedHistoryWindows(root: string) {
  const db = new DatabaseSync(path.join(path.dirname(root), "state.sqlite"), { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT json_extract(plan, '$.conversationWindow.sessionKey') AS sourcePath,
          json_extract(plan, '$.conversationWindow.sourceWindow.start') AS start,
          json_extract(plan, '$.conversationWindow.sourceWindow.end') AS end,
          json_extract(plan, '$.conversationWindow.sourceWindow.prefixHash') AS prefixHash
        FROM mutations WHERE state='published'
          AND json_extract(plan, '$.conversationWindow.sourceWindow.complete')=1`,
      )
      .all();
  } finally {
    db.close();
  }
}

it("imports a canonical multi-source corpus from one inventory without growing a near-full ordinary checkpoint (fake model metadata cost)", async () => {
  await withChildAudience(true, async ({ audience, root, storePath }) => {
    const sourceCount = 4;
    const sourcePaths: string[] = [];
    for (let index = 0; index < sourceCount - 1; index++) {
      const sessionId = index === 0 ? root.sessionId : randomUUID();
      sourcePaths.push(sessionPathForSessionIdentity("main", sessionId));
      const sessionKey = index === 0 ? AUDIENCE_ROOT_KEY : `agent:main:synthetic-history-${index}`;
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        { sessionId, updatedAt: 1 },
      );
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId, sessionKey, storePath },
        {
          messages: [
            {
              message: {
                role: "user",
                content: `Synthetic harbor fact ${index}.`,
                __openclaw: { senderIsOwner: true },
              },
            },
          ],
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
    }
    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "synthetic-history.jsonl.deleted.2026-10-01T12-00-00.000Z",
    );
    await fs.mkdir(path.dirname(archive), { recursive: true });
    await fs.writeFile(
      archive,
      JSON.stringify({
        type: "message",
        timestamp: "2026-10-01T11:00:00.000Z",
        message: {
          role: "user",
          content: "Synthetic archived harbor fact.",
          __openclaw: { senderIsOwner: true },
        },
      }),
    );
    sourcePaths.push(sessionPathForFile(archive));
    const f = await historyImport(audience);
    const row = () =>
      [
        `agent:main:${randomUUID()}`,
        "2026-10-01T11:00:00.000Z",
        "1790852400000",
        randomUUID(),
      ].join("\t") + "\n";
    const body = Array.from({ length: Math.floor(24_000 / row().length) }, row).join("");
    using inventory = vi.spyOn(memoryCore, "listMemorySessionCorpusEntries");
    using stats = vi.spyOn(fs, "stat");
    try {
      const checkpoint = await f.save(
        "Knowledge scribe checkpoint · Learn from conversations",
        body,
      );
      await expect(f.run()).resolves.toMatchObject({ completed: [], files: [] });
      expect(inventory.mock.calls.filter(([options]) => !options.target)).toHaveLength(1);
      const targets = inventory.mock.calls.flatMap(([options]) =>
        options.target ? [options.target] : [],
      );
      expect(new Set(targets.map((target) => target.artifactPath ?? target.sessionId)).size).toBe(
        sourceCount,
      );
      expect(
        stats.mock.calls.filter(
          ([file, options]) =>
            file === archive && typeof options === "object" && options?.bigint === true,
        ).length,
      ).toBe(1 + targets.filter((target) => target.artifactPath === archive).length);
      expect((await f.claims()).total).toBe(sourceCount);
      expect(f.complete).toHaveBeenCalledTimes(sourceCount);
      inventory.mockClear();
      await expect(f.run()).resolves.toMatchObject({ files: [], completed: [] });
      expect(inventory).toHaveBeenCalledTimes(1);
      expect(f.complete).toHaveBeenCalledTimes(sourceCount);
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId: root.sessionId, sessionKey: AUDIENCE_ROOT_KEY, storePath },
        {
          messages: [
            {
              message: {
                role: "user",
                content: "Synthetic appended harbor fact.",
                __openclaw: { senderIsOwner: true },
              },
            },
          ],
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
      f.complete.mockClear();
      await f.run();
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect(f.complete.mock.calls[0]![0].messages[0]!.content).not.toContain(
        "Synthetic harbor fact 0.",
      );
      expect((await f.claims()).total).toBe(sourceCount + 1);
      expect(
        (await fs.readFile(path.join(f.root, "private", checkpoint.path), "utf8")).replace(
          /^---\n[\s\S]*?\n---\n/u,
          "",
        ),
      ).toBe(body);
      f.revoke();
      await expect(f.run()).rejects.toThrow("revoked");
    } finally {
      await f.stop();
    }
    const windows = publishedHistoryWindows(f.root);
    expect(windows).toHaveLength(sourceCount + 1);
    const completedPaths = [...new Set(windows.map((window) => window.sourcePath))].toSorted(
      (left, right) => String(left).localeCompare(String(right)),
    );
    expect(completedPaths).toEqual(
      sourcePaths.toSorted((left, right) => left.localeCompare(right)),
    );
    for (const window of windows) {
      expect(window.start).toBe(window.end);
      expect(window.end).toBeGreaterThan(0);
      expect(window.prefixHash).toMatch(/^[a-f0-9]{64}$/u);
    }
  });
});

it("settles a trailing Dreaming exclusion without lessons or checkpoint before continuing to valid history", () =>
  withChildAudience(true, async ({ audience, root, storePath }) => {
    const scope = {
      agentId: "main",
      sessionId: root.sessionId,
      sessionKey: AUDIENCE_ROOT_KEY,
      storePath,
    };
    const messages = Array.from({ length: 6 }, (_, index) => ({
      message: { role: "user", content: `row${index} `.repeat(200_000) },
    }));
    await persistSessionTranscriptTurn(scope, {
      messages,
      touchSessionEntry: true,
      updateMode: "none",
    });
    await appendTranscriptEvent(scope, {
      type: "custom",
      customType: "openclaw:bootstrap-context:full",
      data: { runId: "dreaming-narrative-synthetic-history" },
    });
    const f = await historyImport(audience);
    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "valid-history.jsonl.deleted.2026-10-01T12-00-00.000Z",
    );
    try {
      await expect(f.run()).resolves.toMatchObject({ files: [], completed: [] });
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(0);
      expect(await f.checkpoint()).toBeUndefined();
      await fs.mkdir(path.dirname(archive), { recursive: true });
      await fs.writeFile(
        archive,
        JSON.stringify({
          type: "message",
          timestamp: "2026-10-01T11:00:00.000Z",
          message: {
            role: "user",
            content: "Synthetic valid harbor fact.",
            __openclaw: { senderIsOwner: true },
          },
        }),
      );
      await expect(f.run()).resolves.toMatchObject({ files: [], completed: [] });
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect((await f.claims()).total).toBe(1);
      expect((await f.checkpoint()).body).toBe("");
      expect(
        replaceTranscriptEventsSync(
          scope,
          messages.map(({ message }, index) => ({
            type: "message",
            id: `row-${index}`,
            message,
          })),
        ),
      ).toBe(true);
      const [entry] = await memoryCore.listMemorySessionCorpusEntries({
        config: cfg,
        agentId: "main",
        readOnly: true,
        target: { sessionId: root.sessionId },
      });
      let rewritten = false;
      await expect(
        memoryCore.readMemorySessionSource({ entry: entry! }, async () => {
          if (!rewritten) {
            rewritten = true;
            expect(
              replaceTranscriptEventsSync(scope, [
                {
                  type: "message",
                  id: "replacement",
                  message: { role: "user", content: "Synthetic replacement." },
                },
              ]),
            ).toBe(true);
          }
        }),
      ).rejects.toThrow("The selected transcript changed");
    } finally {
      await f.stop();
    }
    expect(publishedHistoryWindows(f.root).map((window) => window.sourcePath)).toEqual([
      sessionPathForFile(archive),
    ]);
  }));
