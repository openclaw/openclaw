import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { MemoryScribeWork } from "../agents/knowledge-memory-scribe.js";
import { resolveMemorySearchIndexConfig } from "../agents/memory-search.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions/paths.js";
import {
  appendTranscriptEvent,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createMemoryOperatorClient,
  withMemoryOperatorRequest,
} from "../gateway/server-methods/memory-provider.test-support.js";
import { createOperatorClient } from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { resolveMemoryAudienceFromEntry } from "../plugins/memory-audience.js";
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
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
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

const cfg: OpenClawConfig = {
  memory: { search: { sources: ["sessions"], experimental: { sessionMemory: true } } },
  tools: { sessions: { visibility: "all" } },
};

function openHistoryReader({
  cfg: config,
  ...params
}: MemoryHistoryOpenParams & { cfg: OpenClawConfig }) {
  return withMemoryOperatorRequest(config, () => openMemoryHistoryReader(params));
}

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
        { sources: ["sessions"], enabled: true, rememberAcrossConversations: false },
        { sources: ["memory"], enabled: true, rememberAcrossConversations: false },
        { sources: ["sessions"], enabled: false, rememberAcrossConversations: false },
        { sources: ["memory"], enabled: true, rememberAcrossConversations: true },
      ] satisfies NonNullable<OpenClawConfig["memory"]>["search"][]) {
        const reader = await openHistoryReader({
          cfg: {
            ...cfg,
            plugins: { slots: { memory: "knowledge" } },
            memory: { search: { ...search, experimental: { sessionMemory: true } } },
          },
          agentId: "main",
          context: childMemoryContext(audience),
        });
        if (
          search.enabled &&
          (search.rememberAcrossConversations ||
            search.sources.some((source) => source === "sessions"))
        ) {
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
        const config: OpenClawConfig = {
          ...f.api.runtime.config.current(),
          memory: { search: { sources: ["memory"], rememberAcrossConversations: false } },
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

it("keeps failed and disappeared partial history pending through the scribe binding (fake model control flow)", () =>
  withChildAudience(true, async ({ audience }) => {
    const f = await historyImport(audience);
    const work = new MemoryScribeWork(["sessions"]);
    f.tool.tool.toolBindings = {
      ...f.tool.tool.toolBindings,
      knowledge_memory_import_progress: work.observe,
    };
    try {
      await f.run();
      expect(work.report()).toMatch(/^Scribe status: done/);
      const archive = path.join(
        resolveSessionTranscriptsDirForAgent("main"),
        "partial.jsonl.deleted.2026-10-01T12-00-00.000Z",
      );
      await fs.mkdir(path.dirname(archive), { recursive: true });
      const content = Array.from({ length: 25 }, (_, index) =>
        JSON.stringify({
          type: "message",
          timestamp: "2026-10-01T11:00:00.000Z",
          message: {
            role: "user",
            content: `Synthetic harbor fact ${index}.`,
            __openclaw: { senderIsOwner: true },
          },
        }),
      ).join("\n");
      await fs.writeFile(archive, content);
      f.complete
        .mockImplementationOnce(f.complete.getMockImplementation()!)
        .mockRejectedValueOnce(new Error("extraction unavailable"));
      await expect(f.run()).rejects.toThrow("extraction unavailable");
      expect(work.report()).toMatch(/^Scribe status: needs attention/);
      const hidden = path.join(tempDirs.make("history-unavailable-"), "partial.jsonl");
      await fs.rename(archive, hidden);
      await expect(f.run()).rejects.toThrow("unavailable");
      expect(work.report()).toMatch(/^Scribe status: needs attention/);
      await fs.rename(hidden, archive);
      const publications = (await f.service.history({}, f.tool)).mutations;
      f.complete.mockClear();
      await fs.appendFile(
        archive,
        "\n" +
          JSON.stringify({
            type: "custom",
            customType: "openclaw:bootstrap-context:full",
            data: { runId: "dreaming-narrative-synthetic-partial" },
          }),
      );
      await f.run();
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(24);
      expect((await f.service.history({}, f.tool)).mutations).toEqual(publications);
      await fs.writeFile(archive, content);
      await f.run();
      expect(work.report()).toMatch(/^Scribe status: done/);
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect((await f.claims()).total).toBe(25);
      using inventory = vi.spyOn(memoryCore, "listMemorySessionCorpusEntries");
      await withMemoryOperatorRequest(cfg, () =>
        f.service.memory_import_progress(
          { operation: "check", cursor: "memory/2026-10-01.md" },
          f.tool,
        ),
      );
      expect(inventory).not.toHaveBeenCalled();
      await f.run();
      expect(inventory).toHaveBeenCalled();
    } finally {
      await f.stop();
    }
  }));

it("reads archives without live timestamps and excludes rendered system-only sources", () =>
  withChildAudience(true, async ({ audience, root }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const reader = await openHistoryReader({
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

it.each(["self", "tree"] as const)(
  "imports independent configured history roots under %s without changing their transcripts",
  (visibility) =>
    withChildAudience(true, async ({ root, child, write, storePath }) => {
      const otherKey = "agent:main:independent";
      const other = {
        ...root,
        sessionId: randomUUID(),
        lifecycleRevision: randomUUID(),
        updatedAt: Date.now(),
      };
      const dockKey = "agent:main:dashboard:synthetic-import";
      const dock = {
        ...child,
        sessionId: randomUUID(),
        lifecycleRevision: randomUUID(),
        updatedAt: Date.now(),
        createdSurface: "plugin-dock" as const,
      };
      write(otherKey, other);
      write(dockKey, dock);
      const admitted = await resolveMemoryAudienceFromEntry(
        {
          agentId: "main",
          sessionKey: dockKey,
          sessionId: dock.sessionId,
          senderIsOwner: true,
          storePath,
        },
        dock,
      );
      if (admitted.status !== "granted") {
        throw new Error(admitted.reason);
      }
      const config: OpenClawConfig = {
        ...cfg,
        session: { mainKey: "main" },
        tools: { sessions: { visibility } },
      };
      const sources = [
        [AUDIENCE_ROOT_KEY, root, "Synthetic alpha root chooses the blue notebook."],
        [otherKey, other, "Synthetic beta root prefers the cedar cabinet."],
        [dockKey, dock, "Synthetic import-only instruction."],
      ] as const;
      for (const [sessionKey, entry, content] of sources) {
        await persistSessionTranscriptTurn(
          { agentId: "main", sessionKey, sessionId: entry.sessionId, storePath },
          {
            messages: [{ message: { role: "user", content, __openclaw: { senderIsOwner: true } } }],
            touchSessionEntry: true,
            updateMode: "none",
          },
        );
      }
      for (const [sessionKey, entry] of sources.slice(0, 2)) {
        const hits = await memoryCore.filterMemorySearchHitsBySessionVisibility({
          cfg: config,
          agentId: "main",
          requesterSessionKey: sessionKey,
          sandboxed: false,
          hits: sources.slice(0, 2).map(([, value, content]) => ({
            path: sessionPathForSessionIdentity("main", value.sessionId),
            source: "sessions" as const,
            startLine: 1,
            endLine: 1,
            score: 1,
            snippet: content,
          })),
        });
        expect(hits.map((hit) => hit.path)).toEqual([
          sessionPathForSessionIdentity("main", entry.sessionId),
        ]);
      }
      const before = (
        await memoryCore.listMemorySessionCorpusEntries({ config, agentId: "main", readOnly: true })
      ).map((entry) => [entry.sessionId, entry.contentRevision]);
      const f = await historyImport(admitted.audience);
      f.api.runtime.config.current = () => config;
      f.tool.tool.sessionKey = dockKey;
      const completion = new MemoryScribeWork(["sessions"]);
      f.tool.tool.toolBindings = {
        ...f.tool.tool.toolBindings,
        knowledge_memory_import_progress: completion.observe,
      };
      try {
        const progress = await f.run();
        expect(progress).toMatchObject({ files: [], completed: [] });
        expect((await f.claims()).total).toBe(2);
        expect(f.complete).toHaveBeenCalledTimes(2);
        const text = f.complete.mock.calls
          .map(
            ([input]: Parameters<OpenClawPluginApi["runtime"]["llm"]["complete"]>) =>
              input.messages[0]!.content,
          )
          .join("\n");
        expect(text).toContain("Synthetic alpha root");
        expect(text).toContain("Synthetic beta root");
        expect(text).not.toContain("Synthetic import-only instruction");
        expect(
          (
            await memoryCore.listMemorySessionCorpusEntries({
              config,
              agentId: "main",
              readOnly: true,
            })
          ).map((entry) => [entry.sessionId, entry.contentRevision]),
        ).toEqual(before);
        expect(completion.report()).toMatch(/^Scribe status: done/u);
        f.complete.mockClear();
        await f.run();
        expect(f.complete).not.toHaveBeenCalled();
      } finally {
        await f.stop();
        admitted.release();
      }
    }),
);

it("completes genuinely empty admitted history and rejects expired readers", () =>
  withChildAudience(true, async ({ audience }) => {
    const connection = new AbortController();
    const client = {
      ...createMemoryOperatorClient(["operator.admin"]),
      connectionSignal: connection.signal,
    };
    const config: OpenClawConfig = { ...cfg, tools: { sessions: { visibility: "self" } } };
    const f = await historyImport(audience);
    f.api.runtime.config.current = () => config;
    try {
      await expect(f.run(client)).resolves.toMatchObject({ files: [], completed: [] });
      expect((await f.claims()).total).toBe(0);
      expect(f.complete).not.toHaveBeenCalled();
      const reader = await withMemoryOperatorRequest(
        config,
        () => openMemoryHistoryReader({ agentId: "main", context: childMemoryContext(audience) }),
        client,
      );
      reader.close?.();
      await expect(reader.listSources()).rejects.toThrow("ended");
      const active = await withMemoryOperatorRequest(
        config,
        () => openMemoryHistoryReader({ agentId: "main", context: childMemoryContext(audience) }),
        client,
      );
      connection.abort(new Error("operator read stopped"));
      await expect(active.listSources()).rejects.toThrow("operator read stopped");
      active.close?.();
      await expect(f.run(client)).rejects.toThrow("operator read stopped");
    } finally {
      await f.stop();
      connection.abort();
    }
  }));

it("refuses unadmitted, session-only and typed operator claims before global history access", () =>
  withChildAudience(true, async ({ audience }) => {
    const context = childMemoryContext(audience);
    await expect(openMemoryHistoryReader({ agentId: "main", context })).rejects.toThrow(
      /gateway request scope|instance binding|operator authority|authenticated operator/u,
    );
    await expect(
      openMemoryHistoryReader({
        agentId: "main",
        context: {
          authority: { kind: "operator", scopes: ["operator.admin"] },
          assertCurrent() {},
        },
      }),
    ).rejects.toThrow("destination conversation");
    const f = await historyImport(audience);
    try {
      await expect(
        f.service.memory_import_progress({ operation: "check" }, f.tool),
      ).rejects.toThrow(
        /gateway request scope|instance binding|operator authority|authenticated operator/u,
      );
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(0);
    } finally {
      await f.stop();
    }
  }));

it("preserves scope, configured-agent, role and shared-Gateway gates for global history", () =>
  withChildAudience(true, async ({ audience }) => {
    const f = await historyImport(audience);
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    try {
      await expect(f.run(createMemoryOperatorClient([]))).rejects.toThrow("operator.read");
      await expect(
        withMemoryOperatorRequest(
          { ...cfg, agents: { ownership: "explicit", entries: { ops: {} } } },
          () => openMemoryHistoryReader({ agentId: "main", context: childMemoryContext(audience) }),
        ),
      ).rejects.toThrow("unknown agentId");
      const roleConfig: OpenClawConfig = {
        ...cfg,
        agents: { entries: { main: {}, ops: {} } },
        gateway: {
          roles: {
            default: "member",
            definitions: {
              member: { agents: ["ops"], scopes: ["operator.admin"], sessions: { others: "none" } },
            },
          },
        },
      };
      f.api.runtime.config.current = () => roleConfig;
      await expect(
        f.run(
          createOperatorClient({ profileName: "history-role-member", scopes: ["operator.admin"] }),
        ),
      ).rejects.toThrow("does not include this agent");
      f.api.runtime.config.current = () => cfg;
      const client = createMemoryOperatorClient(["operator.read"]);
      ensureProfileForEmail("history-first@example.test");
      ensureProfileForEmail("history-second@example.test");
      await expect(f.run(client)).rejects.toThrow("requires an administrator");
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(0);
    } finally {
      await f.stop();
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
    const params: MemoryHistoryOpenParams & { cfg: OpenClawConfig } = {
      cfg,
      agentId: "main",
      context: { ...childMemoryContext(audience), signal: controller.signal },
    };
    const reader = await openHistoryReader(params);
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

      const nextReader = await openHistoryReader({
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
    run: (client = createMemoryOperatorClient(["operator.admin"])) =>
      withMemoryOperatorRequest(
        api.runtime.config.current({ clone: true }),
        () => f.service.memory_import_progress({ operation: "check" }, f.tool),
        client,
      ),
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

it("publishes final history data and completion together at short and exact window boundaries", () =>
  withChildAudience(true, async ({ audience }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const expected = [];
    for (const length of [1, 24, 25]) {
      const archive = path.join(
        sessionsDir,
        `boundary-${length}.jsonl.deleted.2026-10-01T12-00-00.000Z`,
      );
      await fs.writeFile(
        archive,
        Array.from({ length }, (_, index) =>
          JSON.stringify({
            type: "message",
            timestamp: "2026-10-01T11:00:00.000Z",
            message: {
              role: "user",
              content: `Synthetic boundary ${length} fact ${index}.`,
              __openclaw: { senderIsOwner: true },
            },
          }),
        ).join("\n"),
      );
      expected.push({
        sourcePath: sessionPathForFile(archive),
        publications: Math.ceil(length / 24),
        completions: 1,
      });
    }
    const f = await historyImport(audience);
    try {
      await expect(f.run()).resolves.toMatchObject({ completed: [], files: [] });
      expect((await f.claims()).total).toBe(50);
      expect(f.complete).toHaveBeenCalledTimes(4);
    } finally {
      await f.stop();
    }
    const db = new DatabaseSync(path.join(path.dirname(f.root), "state.sqlite"), {
      readOnly: true,
    });
    try {
      const actual = db
        .prepare(`
        SELECT json_extract(plan, '$.conversationWindow.sessionKey') AS sourcePath,
          count(*) AS publications,
          sum(json_extract(plan, '$.conversationWindow.sourceWindow.complete')) AS completions
        FROM mutations
        WHERE state='published' AND json_extract(plan, '$.conversationWindow.sourceWindow') IS NOT NULL
        GROUP BY sourcePath ORDER BY sourcePath
      `)
        .all();
      expect(actual).toEqual(expected.toSorted((a, b) => a.sourcePath.localeCompare(b.sourcePath)));
      const terminal = db
        .prepare(`
        SELECT json_extract(plan, '$.conversationWindow.sourceWindow.start') AS start,
          json_extract(plan, '$.conversationWindow.sourceWindow.end') AS end
        FROM mutations WHERE state='published'
          AND json_extract(plan, '$.conversationWindow.sourceWindow.complete')=1
      `)
        .all();
      expect(terminal).toHaveLength(3);
      for (const window of terminal) {
        if (typeof window.start !== "number" || typeof window.end !== "number") {
          throw new Error("Expected numeric stored history offsets.");
        }
        expect(window.end).toBeGreaterThan(window.start);
      }
    } finally {
      db.close();
    }
  }));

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
      if (typeof window.start !== "number" || typeof window.end !== "number") {
        throw new Error("Expected numeric stored history offsets.");
      }
      expect(window.start).toBeLessThan(window.end);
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
