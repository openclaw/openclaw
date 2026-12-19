import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { resolveMemorySearchIndexConfig } from "../agents/memory-search.js";
import { resolveOpenClawPluginToolInputs } from "../agents/openclaw-tools.plugin-context.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions/paths.js";
import {
  appendTranscriptEvent,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import {
  createContext,
  createOperatorClient,
} from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { resolveMemoryAudienceFromEntry } from "../plugins/memory-audience.js";
import {
  AUDIENCE_ROOT_KEY,
  AUDIENCE_CHILD_KEY,
  childMemoryContext,
  withChildAudience,
} from "../plugins/memory-provider-runtime.audience.test-support.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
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
  streamSessionEntry,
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

it("keeps a reset-recall reader inside its admitted source prefix across rendered pages", () =>
  withChildAudience(true, async ({ root, child, write, storePath }) => {
    const recallKey = AUDIENCE_ROOT_KEY + ":active-memory:abcdef123456";
    const recallEntry = { ...child, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
    write(recallKey, recallEntry);
    const admitted = await resolveMemoryAudienceFromEntry(
      {
        agentId: "main",
        sessionKey: recallKey,
        sessionId: recallEntry.sessionId,
        senderIsOwner: false,
        storePath,
      },
      recallEntry,
    );
    if (admitted.status !== "granted") {
      throw new Error(admitted.reason);
    }
    try {
      const scope = {
        agentId: "main",
        sessionId: root.sessionId,
        sessionKey: AUDIENCE_ROOT_KEY,
        storePath,
      };
      expect(
        replaceTranscriptEventsSync(scope, [
          {
            type: "message",
            id: "before-reset",
            message: {
              role: "user",
              content: "retained ".repeat(70_000) + "prefix tail",
              timestamp: 1000,
              __openclaw: { senderIsOwner: true },
            },
          },
          { type: "reset", id: "reset-boundary", parentId: "before-reset" },
          {
            type: "message",
            id: "after-reset",
            parentId: "reset-boundary",
            message: {
              role: "user",
              content: "Hidden after reset.",
              timestamp: 2000,
              __openclaw: { senderIsOwner: true },
            },
          },
        ]),
      ).toBe(true);
      await expect(readSessionResetRecallCutoff(scope)).resolves.toEqual({
        state: "valid",
        cutoffLine: 2,
      });
      const reader = await openMemoryHistoryReader({
        cfg,
        agentId: "main",
        context: {
          authority: {
            kind: "session",
            sessionKey: recallKey,
            sandboxed: false,
            audience: admitted.audience,
            conversationRecall: {
              anchorSessionKey: AUDIENCE_ROOT_KEY,
              scope: "same-agent-private",
              corpus: "sessions",
            },
          },
          assertCurrent() {},
        },
      });
      const reference = (await reader.listSources()).find(
        (item) => item.id === sessionPathForSessionIdentity("main", root.sessionId),
      );
      expect(reference).toBeDefined();
      const source = await reader.open(reference!.id);
      const lines: string[] = [];
      let pages = 0;
      const outcome = await source!.read(async (page) => {
        pages++;
        expect(page.startLine).toBe(lines.length);
        expect(page.lineMap.every((line) => line === 1)).toBe(true);
        expect(page.lineProvenance.every((value) => value.originClass === "owner")).toBe(true);
        expect(JSON.stringify(page)).not.toContain("after-reset");
        expect(JSON.stringify(page)).not.toContain("Hidden after reset.");
        lines.push(...page.lines);
      });
      expect(pages).toBeGreaterThan(1);
      expect(
        lines
          .map((line) => line.replace(/^User: /u, ""))
          .join("")
          .replace(/\s/gu, "")
          .match(/retained/gu),
      ).toHaveLength(70_000);
      expect(lines.at(-1)).toContain("prefix tail");
      expect(outcome).toEqual({ complete: true, lineCount: lines.length });
    } finally {
      admitted.release();
    }
  }));

it("does not reuse reset-prefix completion for an unchanged unbounded source view", () =>
  withChildAudience(true, async ({ root, child, audience, write, storePath }) => {
    const recallKey = AUDIENCE_ROOT_KEY + ":active-memory:abcdef123456";
    const entry = { ...child, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
    write(recallKey, entry);
    const admitted = await resolveMemoryAudienceFromEntry(
      {
        agentId: "main",
        sessionKey: recallKey,
        sessionId: entry.sessionId,
        senderIsOwner: false,
        storePath,
      },
      entry,
    );
    if (admitted.status !== "granted") {
      throw new Error(admitted.reason);
    }
    const scope = {
      agentId: "main",
      sessionKey: AUDIENCE_ROOT_KEY,
      sessionId: root.sessionId,
      storePath,
    };
    expect(
      replaceTranscriptEventsSync(scope, [
        {
          type: "message",
          id: "before",
          message: {
            role: "user",
            content: "Synthetic prefix preference.",
            timestamp: 1000,
            __openclaw: { senderIsOwner: true },
          },
        },
        { type: "reset", id: "boundary", parentId: "before" },
        {
          type: "message",
          id: "after",
          parentId: "boundary",
          message: {
            role: "user",
            content: "Synthetic later preference.",
            timestamp: 2000,
            __openclaw: { senderIsOwner: true },
          },
        },
      ]),
    ).toBe(true);
    const sourcePath = sessionPathForSessionIdentity("main", root.sessionId);
    const recall = {
      anchorSessionKey: AUDIENCE_ROOT_KEY,
      scope: "same-agent-private" as const,
      corpus: "sessions" as const,
    };
    const f = await historyImport(admitted.audience);
    try {
      const bind = (bounded: boolean) => {
        const context = resolveOpenClawPluginToolInputs({
          options: {
            config: f.api.runtime.config.current({ clone: true }),
            workspaceDir: f.root,
            agentSessionKey: bounded ? recallKey : AUDIENCE_CHILD_KEY,
            memoryAudience: bounded ? admitted.audience : audience,
            conversationRecall: bounded ? recall : undefined,
            toolBindings: { knowledge_scribe: { kind: "memory", sources: ["sessions"] } },
          },
        }).context;
        Object.assign(f.tool.tool, context);
        return {
          authority: {
            kind: "session" as const,
            sessionKey: context.sessionKey!,
            sandboxed: false,
            audience: context.memoryAudience!,
            conversationRecall: context.conversationRecall,
          },
          assertCurrent: () => context.assertMemoryAudienceCurrent?.(),
        };
      };
      const bounded = await openMemoryHistoryReader({ cfg, agentId: "main", context: bind(true) });
      const prefix = (await bounded.listSources()).find((source) => source.id === sourcePath)!;
      expect(prefix).toBeDefined();
      await expect(f.run()).resolves.toMatchObject({ files: [], completed: [] });
      expect((await f.claims()).total).toBe(1);
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect((await bounded.open(sourcePath))?.reference.revision).toBe(prefix.revision);
      expect(
        (await bounded.listSources()).find((source) => source.id === sourcePath)?.revision,
      ).toBe(prefix.revision);
      f.complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({ files: [], completed: [] });
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(1);

      const full = await openMemoryHistoryReader({ cfg, agentId: "main", context: bind(false) });
      const unbounded = (await full.listSources()).find((source) => source.id === sourcePath)!;
      expect(unbounded).toBeDefined();
      const canonical = (
        await memoryCore.listMemorySessionCorpusEntries({
          config: cfg,
          agentId: "main",
          readOnly: true,
        })
      ).find((source) => source.sessionId === root.sessionId)!;
      expect(unbounded.revision).toBe(canonical.contentRevision);
      f.complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({ files: [], completed: [] });
      expect((await f.claims()).total).toBe(2);
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect(f.complete.mock.calls[0]![0].messages[0]!.content).toContain(
        "Synthetic later preference.",
      );
      expect(f.complete.mock.calls[0]![0].messages[0]!.content).not.toContain(
        "Synthetic prefix preference.",
      );
      expect(prefix.revision).not.toBe(unbounded.revision);
      expect((await full.listSources()).find((source) => source.id === sourcePath)?.revision).toBe(
        unbounded.revision,
      );
      f.complete.mockClear();
      await f.run();
      expect(f.complete).not.toHaveBeenCalled();
    } finally {
      await f.stop();
      admitted.release();
    }
  }));

it.each([
  { empty: false, hint: AUDIENCE_ROOT_KEY, dockSandboxed: false },
  { empty: true, hint: AUDIENCE_ROOT_KEY, dockSandboxed: false },
  { empty: false, hint: "agent:elsewhere:main", dockSandboxed: false },
  { empty: false, hint: AUDIENCE_ROOT_KEY, dockSandboxed: true },
])(
  "imports an admitted source view into a separate dock ($empty, $hint, $dockSandboxed)",
  ({ empty, hint, dockSandboxed }) =>
    withChildAudience(true, async ({ root, child, write, storePath }) => {
      const dockKey = "agent:main:dashboard:synthetic-import";
      const dock = {
        sessionId: randomUUID(),
        lifecycleRevision: randomUUID(),
        updatedAt: Date.now(),
        chatType: "direct" as const,
        createdSurface: "plugin-dock" as const,
      };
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
      const scopedConfig: MemoryHistoryOpenParams["cfg"] = {
        ...cfg,
        session: { mainKey: "root" },
        ...(dockSandboxed
          ? { agents: { defaults: { sandbox: { mode: "non-main" as const } } } }
          : {}),
        tools: { sessions: { visibility: "tree" } },
      };
      for (const [sessionKey, entry, content] of [
        [AUDIENCE_ROOT_KEY, root, "Synthetic initiating conversation preference."],
        [AUDIENCE_CHILD_KEY, child, "Synthetic previously searchable preference."],
        [dockKey, dock, "Synthetic Scribe-only instruction."],
      ] as const) {
        if (empty && sessionKey !== dockKey) {
          continue;
        }
        await persistSessionTranscriptTurn(
          { agentId: "main", sessionKey, sessionId: entry.sessionId, storePath },
          {
            messages: [{ message: { role: "user", content, __openclaw: { senderIsOwner: true } } }],
            touchSessionEntry: true,
            updateMode: "none",
          },
        );
      }
      const client = createOperatorClient({
        profileName: "history-source-owner",
        scopes: ["operator.admin"],
      });
      const lifetime = new AbortController();
      const authority = createTestOperatorAuthority({
        profileId: client.authenticatedUserProfile!.profileId,
        canonicalIdentity: { profileId: client.authenticatedUserProfile!.profileId },
        scopes: ["operator.admin"],
        signal: lifetime.signal,
      });
      client.internal = { ...client.internal, operatorRunAuthority: authority };
      const context = createContext([], () => scopedConfig);
      const f = await historyImport(admitted.audience);
      const current = f.api.runtime.config.current({ clone: true });
      f.api.runtime.config.current = () => ({ ...current, ...scopedConfig });
      f.tool.tool.sessionKey = dockKey;
      f.tool.tool.sandboxed = dockSandboxed;
      f.tool.tool.toolBindings = {
        knowledge_scribe: { kind: "memory", sources: ["sessions"], sourceSessionKey: hint },
      };
      const before = (
        await memoryCore.listMemorySessionCorpusEntries({
          config: scopedConfig,
          agentId: "main",
          readOnly: true,
        })
      ).map((entry) => [entry.sessionId, entry.contentRevision]);
      const run = <T>(work: () => T) =>
        withPluginRuntimeGatewayRequestScope(
          { client, context, isWebchatConnect: () => true },
          () =>
            withGatewayToolCallerIdentity(
              {
                agentId: "main",
                sessionKey: dockKey,
                operatorAuthority: authority,
                gatewayContextResolver: () => context,
              },
              work,
            ),
        );
      try {
        const progress = await run(() => f.run());
        expect(progress).toMatchObject({ files: [], completed: [] });
        expect((await f.claims()).total).toBe(empty ? 0 : 2);
        expect(f.complete).toHaveBeenCalledTimes(empty ? 0 : 2);
        const inputs = f.complete.mock.calls
          .map(
            ([input]: Parameters<OpenClawPluginApi["runtime"]["llm"]["complete"]>) =>
              input.messages[0]!.content,
          )
          .join("\n");
        expect(inputs).not.toContain("Synthetic Scribe-only instruction.");
        if (!empty) {
          expect(inputs).toContain("Synthetic initiating conversation preference.");
          expect(inputs).toContain("Synthetic previously searchable preference.");
        }
        const after = (
          await memoryCore.listMemorySessionCorpusEntries({
            config: scopedConfig,
            agentId: "main",
            readOnly: true,
          })
        ).map((entry) => [entry.sessionId, entry.contentRevision]);
        expect(after).toEqual(before);
        const { createMemoryScribeWork } = await import("../agents/knowledge-memory-scribe.js");
        const completion = createMemoryScribeWork(f.tool.tool.toolBindings.knowledge_scribe)!;
        await completion.observe(progress);
        expect(completion.report()).toMatch(/^Scribe status: done/u);

        const params: MemoryHistoryOpenParams = {
          cfg: scopedConfig,
          agentId: "main",
          sourceSessionKey: hint,
          context: {
            authority: {
              kind: "session",
              sessionKey: dockKey,
              sandboxed: dockSandboxed,
              audience: admitted.audience,
            },
            assertCurrent() {},
          },
        };
        const reader = await run(() => openMemoryHistoryReader(params));
        reader.close?.();
        await expect(reader.listSources()).rejects.toThrow("closed");
        const active = await run(() => openMemoryHistoryReader(params));
        lifetime.abort(new Error("source operator revoked"));
        await expect(active.listSources()).rejects.toThrow("source operator revoked");
        active.close?.();
        await expect(run(() => openMemoryHistoryReader(params))).rejects.toThrow();
      } finally {
        await f.stop();
        admitted.release();
        lifetime.abort();
      }
    }),
);

it("does not complete when a requested source context cannot be admitted", () =>
  withChildAudience(true, async ({ audience }) => {
    const f = await historyImport(audience);
    const scopedConfig: MemoryHistoryOpenParams["cfg"] = {
      ...cfg,
      tools: { sessions: { visibility: "tree" } },
    };
    const current = f.api.runtime.config.current({ clone: true });
    f.api.runtime.config.current = () => ({ ...current, ...scopedConfig });
    f.tool.tool.toolBindings = {
      knowledge_scribe: {
        kind: "memory",
        sources: ["sessions"],
        sourceSessionKey: "agent:main:missing",
      },
    };
    try {
      await expect(f.run()).rejects.toThrow(
        /initiating operator|admitted private-memory operator/u,
      );
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(0);
    } finally {
      await f.stop();
    }
  }));

it("keeps the normal host deadline for an ordinary signalled transcript callback", () =>
  withChildAudience(true, async ({ root, storePath }) => {
    const scope = {
      agentId: "main",
      sessionId: root.sessionId,
      sessionKey: AUDIENCE_ROOT_KEY,
      storePath,
    };
    await persistSessionTranscriptTurn(scope, {
      messages: [{ message: { role: "user", content: "ordinary callback ".repeat(70_000) } }],
      touchSessionEntry: true,
      updateMode: "none",
    });
    const controller = new AbortController();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    let outcome: unknown = "pending";
    const warning = vi.spyOn(process, "emitWarning");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const pending = streamSessionEntry(
      scope.sessionKey,
      scope,
      {
        onPage: async (page) => {
          if (page.startLine > 0) {
            entered.resolve();
            await release.promise;
          }
        },
      },
      controller.signal,
    ).then(
      () => {
        outcome = "completed";
      },
      (error: unknown) => {
        outcome = error;
      },
    );
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(warning).toHaveBeenCalledWith(
        "worker task timed out waiting for host callback session-entries",
        { code: "WORKER_HOST_CALLBACK_TIMEOUT" },
      );
      await pending;
      expect(outcome).toMatchObject({ code: "timeout" });
    } finally {
      controller.abort();
      release.resolve();
      await pending;
      warning.mockRestore();
      vi.useRealTimers();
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
