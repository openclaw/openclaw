import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { MemoryScribeWork } from "../agents/knowledge-memory-scribe.js";
import { resolveMemorySearchIndexConfig } from "../agents/memory-search.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions/paths.js";
import {
  appendTranscriptEvent,
  deleteSessionEntryLifecycle,
  persistSessionTranscriptTurn,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareGatewayOperatorRunAuthority } from "../gateway/operator-run-authority.js";
import { pairedOperator, recoveryFixture } from "../gateway/operator-run-recovery.test-support.js";
import { runWithMemoryHistoryImportAdmission } from "../gateway/server-methods/memory-provider.js";
import {
  createMemoryOperatorClient,
  withMemoryOperatorRequest,
} from "../gateway/server-methods/memory-provider.test-support.js";
import {
  createContext,
  createOperatorClient,
} from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import * as pairingStore from "../infra/device-pairing-store-readonly.js";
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
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { resolveRelativeBundledPluginPublicModuleId } from "../test-utils/bundled-plugin-public-surface.js";
import * as memoryCore from "./memory-core-bundled-runtime.js";
import {
  readSessionResetRecallCutoff,
  sessionPathForFile,
  sessionPathForSessionIdentity,
} from "./memory-core-host-engine-sessions.js";
import {
  admitMemoryHistoryImport,
  openMemoryHistoryReader,
  openMemoryHistoryRecovery,
  type MemoryHistoryOpenParams,
  type MemoryHistoryPage,
} from "./memory-host-search.js";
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
  withChildAudience(true, async ({ audience, root, write, storePath }) => {
    using profileCatalog = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    void profileCatalog;
    write(AUDIENCE_ROOT_KEY, { ...root, updatedAt: Date.now() });
    const sourcePath = sessionPathForSessionIdentity("main", root.sessionId);
    const earlierKey = "agent:main:direct:retained-history";
    const earlier = { ...root, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
    const latest = { ...earlier, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
    const earlierPath = sessionPathForSessionIdentity("main", earlier.sessionId);
    const groupKey = "agent:main:discord:group:history-proof";
    const group = {
      ...root,
      sessionId: randomUUID(),
      lifecycleRevision: randomUUID(),
      chatType: "group" as const,
    };
    write(groupKey, group);
    const groupPath = sessionPathForSessionIdentity("main", group.sessionId);
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionId: group.sessionId, sessionKey: groupKey, storePath },
      {
        messages: [{ message: { role: "user", content: "The group board is violet." } }],
        touchSessionEntry: true,
        updateMode: "none",
      },
    );
    for (const [sessionKey, entry] of [
      [earlierKey, earlier],
      [earlierKey, latest],
      [AUDIENCE_ROOT_KEY, root],
    ] as const) {
      write(sessionKey, { ...entry, updatedAt: Date.now() });
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId: entry.sessionId, sessionKey, storePath },
        {
          messages: [{ message: { role: "user", content: "Keep the blue notebook." } }],
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
    }
    await expect(
      memoryCore.filterMemorySearchHitsBySessionVisibility({
        cfg: { ...cfg, tools: { sessions: { visibility: "self" } } },
        agentId: "main",
        requesterSessionKey: undefined,
        sandboxed: false,
        trustedAgentScope: true,
        hits: [
          {
            path: earlierPath,
            source: "sessions",
            startLine: 1,
            endLine: 1,
            score: 1,
            snippet: "Keep the blue notebook.",
          },
        ],
      }),
    ).resolves.toEqual([]);
    await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: AUDIENCE_CHILD_KEY,
        operatorAuthority: createTestOperatorAuthority({
          profileId: "history-reader",
          scopes: ["operator.read", "operator.sessions.write"],
        }),
      },
      () =>
        withPluginRuntimeGatewayRequestScope(
          { context: createContext([], () => cfg), isWebchatConnect: () => false },
          async () => {
            const reader = await openMemoryHistoryReader({
              agentId: "main",
              context: childMemoryContext(audience),
            });
            using _ = { [Symbol.dispose]: () => reader.close() };
            await expect(reader.listSources()).resolves.toContain(sourcePath);
          },
        ),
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
        using _ = { [Symbol.dispose]: () => reader.close() };
        if (
          search.enabled &&
          (search.rememberAcrossConversations ||
            search.sources.some((source) => source === "sessions"))
        ) {
          expect(await reader.listSources()).toEqual(
            expect.arrayContaining([sourcePath, earlierPath]),
          );
          for (const selectedPath of [sourcePath, earlierPath]) {
            const source = await reader.open(selectedPath);
            const lines: string[] = [];
            await expect(
              source!.read(async (page) => {
                lines.push(...page.lines);
              }),
            ).resolves.toEqual({
              lineCount: 1,
            });
            expect(lines).toEqual(["User: Keep the blue notebook."]);
          }
          if (search.sources.some((sourceKind) => sourceKind === "sessions")) {
            expect(await reader.listSources()).toContain(groupPath);
            const groupSource = await reader.open(groupPath);
            const groupLines: string[] = [];
            await groupSource!.read(async (page) => {
              groupLines.push(...page.lines);
            });
            expect(groupLines).toEqual(["User: The group board is violet."]);
          } else {
            expect(await reader.listSources()).not.toContain(groupPath);
            await expect(reader.canResume(groupPath)).resolves.toBe(false);
            await expect(reader.open(groupPath)).resolves.toBeNull();
          }
        } else {
          await expect(reader.listSources()).resolves.toEqual([]);
          await expect(reader.open(sourcePath)).resolves.toBeNull();
        }
      }
      const approvedPrivateReader = await openHistoryReader({
        cfg,
        agentId: "main",
        context: childMemoryContext(audience),
        privateOnly: true,
      });
      using approvedScope = { [Symbol.dispose]: () => approvedPrivateReader.close() };
      void approvedScope;
      expect(await approvedPrivateReader.listSources()).toContain(sourcePath);
      expect(await approvedPrivateReader.listSources()).not.toContain(groupPath);
      await expect(approvedPrivateReader.canResume(groupPath)).resolves.toBe(false);
      await expect(approvedPrivateReader.open(groupPath)).resolves.toBeNull();
      write("agent:main:direct:group-alias", { ...group, chatType: "direct" });
      const privateReader = await openHistoryReader({
        cfg: {
          ...cfg,
          memory: { search: { sources: ["memory"], rememberAcrossConversations: true } },
        },
        agentId: "main",
        context: childMemoryContext(audience),
      });
      using _ = { [Symbol.dispose]: () => privateReader.close() };
      expect(await privateReader.listSources()).toContain(sourcePath);
      expect(await privateReader.listSources()).not.toContain(groupPath);
      await expect(privateReader.open(groupPath)).resolves.toBeNull();
      const recovery = await withMemoryOperatorRequest(
        { ...cfg, memory: { search: { sources: ["memory"], rememberAcrossConversations: true } } },
        () =>
          openMemoryHistoryRecovery({
            agentId: "main",
            context: { authority: { kind: "operator", scopes: [] }, assertCurrent() {} },
          }),
      );
      using recoveryOwner = { [Symbol.dispose]: () => recovery.close() };
      void recoveryOwner;
      await expect(recovery.canResume(sourcePath)).resolves.toBe(true);
      await expect(recovery.canResume(groupPath)).resolves.toBe(false);
      expect("open" in recovery).toBe(false);
    } finally {
      setActiveDegradedSecretOwners([]);
    }
  }));

it("retries failed history and completes removed partial sources through the scribe binding (fake model control flow)", () =>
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
      await expect(f.run()).resolves.toMatchObject({ nextAction: expect.any(String) });
      expect(work.report()).toMatch(/^Scribe status: failed/);
      const hidden = path.join(tempDirs.make("history-unavailable-"), "partial.jsonl");
      await fs.rename(archive, hidden);
      await f.run();
      expect(work.report()).toMatch(/^Scribe status: done/);
      await fs.rename(hidden, archive);
      const publications = (await f.service.history({}, f.tool)).mutations;
      f.complete.mockClear();
      await fs.writeFile(
        archive,
        content.replace("Synthetic harbor fact 0.", "Rewritten excluded fact.") +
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

it("imports configured histories and retained windows under self visibility without changing originals", () =>
  withChildAudience(true, async ({ root, child, write, storePath }) => {
    const otherKey = "agent:main:independent";
    const other = {
      ...root,
      sessionId: randomUUID(),
      lifecycleRevision: randomUUID(),
      updatedAt: Date.now(),
    };
    const earlier = { ...other, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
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
      tools: { sessions: { visibility: "self" } },
    };
    const sources = [
      [otherKey, earlier, "Synthetic retained window keeps the amber notebook."],
      [AUDIENCE_ROOT_KEY, root, "Synthetic alpha root chooses the blue notebook."],
      [otherKey, other, "Synthetic beta root prefers the cedar cabinet."],
      [dockKey, dock, "Synthetic import-only instruction."],
    ] as const;
    for (const [sessionKey, entry, content] of sources) {
      write(sessionKey, entry);
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionKey, sessionId: entry.sessionId, storePath },
        {
          messages: [{ message: { role: "user", content, __openclaw: { senderIsOwner: true } } }],
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
    }
    const before = (
      await memoryCore.listMemorySessionCorpusEntries({ config, agentId: "main" })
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
      expect(progress).toEqual({ completed: [] });
      const claims = await f.claims();
      expect(claims.total).toBe(3);
      const text = claims.records.map((record: { title: string }) => record.title).join("\n");
      expect(text).toContain("Synthetic retained window");
      expect(text).toContain("Synthetic alpha root");
      expect(text).toContain("Synthetic beta root");
      expect(text).not.toContain("Synthetic import-only instruction");
      expect(
        (
          await memoryCore.listMemorySessionCorpusEntries({
            config,
            agentId: "main",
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
  }));

it("rejects closed and disconnected history readers", () =>
  withChildAudience(true, async ({ audience, root, storePath }) => {
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionId: root.sessionId, sessionKey: AUDIENCE_ROOT_KEY, storePath },
      {
        messages: [{ message: { role: "user", content: "Keep the blue notebook." } }],
        touchSessionEntry: true,
        updateMode: "none",
      },
    );
    const connection = new AbortController();
    const client = {
      ...createMemoryOperatorClient(["operator.admin"]),
      connectionSignal: connection.signal,
    };
    const open = () =>
      withMemoryOperatorRequest(
        cfg,
        () => openMemoryHistoryReader({ agentId: "main", context: childMemoryContext(audience) }),
        client,
      );
    const reader = await open();
    try {
      await expect(reader.listSources()).resolves.toContain(
        sessionPathForSessionIdentity("main", root.sessionId),
      );
    } finally {
      reader.close();
    }
    await expect(reader.listSources()).rejects.toThrow("ended");
    const active = await open();
    try {
      connection.abort(new Error("operator read stopped"));
      await expect(active.listSources()).rejects.toThrow("operator read stopped");
    } finally {
      active.close();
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
    await expect(
      openMemoryHistoryRecovery({
        agentId: "main",
        context: {
          authority: { kind: "operator", scopes: ["operator.admin"] },
          assertCurrent() {},
        },
      }),
    ).rejects.toThrow(
      /gateway request scope|instance binding|operator authority|authenticated operator/u,
    );
    const f = await historyImport(audience);
    try {
      await expect(
        f.service.memory_import_progress({ operation: "import_history" }, f.tool),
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
        agents: { entries: { main: {}, ops: {}, idle: {} } },
        gateway: {
          roles: {
            default: "member",
            definitions: {
              member: {
                agents: ["ops", "idle"],
                scopes: ["operator.admin"],
                sessions: { others: "none" },
              },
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
      const { client } = await recoveryFixture(
        process.env.OPENCLAW_STATE_DIR!,
        ensureProfileForEmail("history-retry-member@example.test").id,
        { config: roleConfig, device: pairedOperator(), sourceIngress: "internal" },
      );
      client.internal!.operatorAccessAuthority = null;
      const requestId = randomUUID();
      const agentIds = ["ops", "main", "idle"];
      await expect(
        withMemoryOperatorRequest(
          roleConfig,
          () =>
            admitMemoryHistoryImport({
              requestId: randomUUID(),
              agentIds,
              initialAgentIds: agentIds,
            }),
          client,
        ),
      ).rejects.toThrow("does not include this agent");
      const refused = await withMemoryOperatorRequest(
        roleConfig,
        () => admitMemoryHistoryImport({ requestId, agentIds }),
        client,
      );
      expect(refused).toEqual(
        new Map([["main", expect.stringContaining("does not include this agent")]]),
      );
      for (const agentId of ["ops", "idle"]) {
        await expect(
          withMemoryOperatorRequest(
            roleConfig,
            () => runWithMemoryHistoryImportAdmission({ requestId, agentId }, async () => agentId),
            client,
          ),
        ).resolves.toBe(agentId);
      }
      await expect(
        withMemoryOperatorRequest(
          roleConfig,
          () =>
            runWithMemoryHistoryImportAdmission(
              { requestId, agentId: "main" },
              async () => "not allowed",
            ),
          client,
        ),
      ).rejects.toThrow("needs permission again");
      f.api.runtime.config.current = () => cfg;
      const reader = createMemoryOperatorClient(["operator.read"]);
      ensureProfileForEmail("history-first@example.test");
      ensureProfileForEmail("history-second@example.test");
      await expect(f.run(reader)).rejects.toThrow("requires an administrator");
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.claims()).total).toBe(0);
    } finally {
      await f.stop();
    }
  }));

it("returns a history-only refusal when live authority has no restart snapshot", () =>
  withChildAudience(true, async () => {
    using catalog = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    void catalog;
    const fixture = await recoveryFixture(
      process.env.OPENCLAW_STATE_DIR!,
      ensureProfileForEmail("history-live-operator@example.test").id,
      {
        config: { ...cfg, agents: { entries: { main: {}, ops: {} } } },
        device: pairedOperator(),
        tokenlessDevice: true,
        sourceIngress: "internal",
      },
    );
    using unavailable = vi
      .spyOn(pairingStore, "loadPairedDevicePairingStoreRecordReadOnly")
      .mockRejectedValue(new Error("pairing evidence unavailable"));
    void unavailable;
    const admitted = await prepareGatewayOperatorRunAuthority({
      client: fixture.client,
      context: fixture.context,
      sourceAuthority: null,
    });
    if (!admitted) {
      throw new Error("Expected a valid live operator");
    }
    using release = { [Symbol.dispose]: admitted.release };
    void release;
    expect(admitted.authority.recoverySnapshot).toBeUndefined();
    expect(admitted.authority.signal?.aborted).not.toBe(true);
    await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: AUDIENCE_CHILD_KEY, operatorAuthority: admitted.authority },
      () =>
        withMemoryOperatorRequest(
          fixture.context.getRuntimeConfig(),
          async () => {
            const requestId = randomUUID();
            await expect(
              admitMemoryHistoryImport({
                requestId,
                agentIds: ["ops"],
                initialAgentIds: ["main", "ops"],
              }),
            ).rejects.toThrow("cannot authorize a background history import");
            await expect(
              admitMemoryHistoryImport({ requestId, agentIds: ["ops"] }),
            ).resolves.toEqual(
              new Map([
                ["ops", expect.stringContaining("cannot authorize a background history import")],
              ]),
            );
          },
          fixture.client,
        ),
    );
  }));

it("lets a bound history callback validate and outlive the read budget, then cancels its next pass", () =>
  withChildAudience(true, async ({ audience, root, write, storePath }) => {
    write(AUDIENCE_ROOT_KEY, { ...root, updatedAt: Date.now() });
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
        { status: "fulfilled", value: expect.objectContaining({ lineCount: expect.any(Number) }) },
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
      using _ = { [Symbol.dispose]: () => nextReader.close() };
      const nextSource = await nextReader.open(sourcePath);
      await expect(nextSource!.read(async () => {})).resolves.toMatchObject({
        lineCount: expect.any(Number),
      });
    } finally {
      reader.close();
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
  Object.assign(
    api.runtime.state,
    createPluginStateRuntimeStoresForTests("knowledge", () => tool.assertInvocationCurrent?.()),
  );
  const current = api.runtime.config.current({ clone: true });
  api.runtime.config.current = () => ({ ...current, ...cfg });
  tool.sessionKey = AUDIENCE_CHILD_KEY;
  f.setAudience(audience);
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
    api,
    interruptHistory: f.interruptHistory,
    service: f.service,
    tool: f.tool,
    services: f.services,
    complete,
    run: (client = createMemoryOperatorClient(["operator.admin"])) =>
      withMemoryOperatorRequest(
        api.runtime.config.current({ clone: true }),
        async () => {
          await f.service.memory_import_progress({ operation: "check" }, f.tool);
          return f.service.memory_import_progress({ operation: "import_history" }, f.tool);
        },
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

it("settles a trailing Dreaming exclusion without lessons or checkpoint before continuing to valid history", () =>
  withChildAudience(true, async ({ audience, root, write, storePath }) => {
    write(AUDIENCE_ROOT_KEY, { ...root, updatedAt: Date.now() });
    const scope = {
      agentId: "main",
      sessionId: root.sessionId,
      sessionKey: AUDIENCE_ROOT_KEY,
      storePath,
    };
    const messages = [{ message: { role: "user", content: "Excluded history. ".repeat(40_000) } }];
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
    await fs.mkdir(path.dirname(archive), { recursive: true });
    for (const [name, rows] of [
      ["empty", []],
      [
        "system",
        [
          {
            type: "message",
            message: {
              role: "user",
              content: "Internal maintenance only.",
              provenance: { kind: "internal_system", sourceTool: "maintenance" },
            },
          },
          {
            type: "message",
            message: { role: "assistant", content: "Internal maintenance completed." },
          },
        ],
      ],
    ] as const) {
      await fs.writeFile(
        path.join(path.dirname(archive), `${name}.jsonl.deleted.2026-10-01T12-00-00.000Z`),
        rows.map((row) => JSON.stringify(row)).join("\n"),
      );
    }
    try {
      await expect(f.run()).resolves.toEqual({ completed: [] });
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
      await expect(f.run()).resolves.toEqual({ completed: [] });
      expect(f.complete).toHaveBeenCalledTimes(1);
      expect((await f.claims()).total).toBe(1);
      expect((await f.checkpoint()).body).toBe("");
      const recovery = await withMemoryOperatorRequest(cfg, () =>
        openMemoryHistoryRecovery({
          agentId: "main",
          context: { authority: { kind: "operator", scopes: [] }, assertCurrent() {} },
        }),
      );
      try {
        await expect(recovery.canResume(sessionPathForFile(archive))).resolves.toBe(true);
      } finally {
        recovery.close();
      }
    } finally {
      await f.stop();
    }
  }));

it("skips an unfinished group source after selection narrows to private-only", () =>
  withChildAudience(true, async ({ audience, root, write, storePath }) => {
    const key = "agent:main:discord:group:partial-visibility";
    const entry = {
      ...root,
      sessionId: randomUUID(),
      lifecycleRevision: randomUUID(),
      chatType: "group" as const,
      updatedAt: Date.now(),
    };
    write(key, entry);
    await persistSessionTranscriptTurn(
      { agentId: "main", sessionKey: key, sessionId: entry.sessionId, storePath },
      {
        messages: Array.from({ length: 25 }, (_, n) => ({
          message: {
            role: "user",
            content: "Group harbor fact " + n,
            timestamp: 1800000000000 + n,
            __openclaw: { senderIsOwner: true },
          },
        })),
        touchSessionEntry: true,
        updateMode: "none",
      },
    );
    const f = await historyImport(audience);
    try {
      f.complete
        .mockImplementationOnce(f.complete.getMockImplementation()!)
        .mockRejectedValueOnce(new Error("extraction interrupted"));
      await expect(f.run()).resolves.toMatchObject({ nextAction: expect.any(String) });
      expect((await f.claims()).total).toBe(24);
      const before = (await f.service.history({}, f.tool)).mutations;
      const current = f.api.runtime.config.current({ clone: true });
      f.api.runtime.config.current = () => ({
        ...current,
        memory: {
          search: {
            enabled: true,
            sources: ["memory"],
            rememberAcrossConversations: true,
            experimental: { sessionMemory: false },
          },
        },
      });
      f.complete.mockClear();
      await expect(f.run()).resolves.toEqual({ completed: [] });
      expect(f.complete).not.toHaveBeenCalled();
      expect((await f.service.history({}, f.tool)).mutations).toEqual(before);
    } finally {
      await f.stop();
    }
  }));

it.each(["kept", "archived", "deleted"] as const)(
  "finishes the original accepted history save when its chat is %s",
  (fate) =>
    withChildAudience(true, async ({ audience, root, write, storePath }) => {
      const sessionKey = "agent:main:direct:accepted-history";
      const entry = { ...root, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
      write(sessionKey, entry);
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionKey, sessionId: entry.sessionId, storePath },
        {
          messages: [
            {
              message: {
                role: "user",
                content: "The harbor lantern is copper.",
                timestamp: 1800000000000,
                __openclaw: { senderIsOwner: true },
              },
            },
          ],
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
      const f = await historyImport(audience);
      try {
        {
          using interrupted = f.interruptHistory();
          await expect(f.run()).rejects.toThrow("interrupted history publication");
          expect(interrupted).toHaveBeenCalled();
        }
        const pending = (await f.service.history({}, f.tool)).mutations.find(
          (row: { state: string }) => row.state === "accepted",
        )!;
        expect(pending).toBeDefined();
        if (fate !== "kept") {
          expect(
            await deleteSessionEntryLifecycle({
              agentId: "main",
              storePath,
              archiveTranscript: fate === "archived",
              ...(fate === "deleted" ? { deleteTranscriptWithoutArchive: true } : {}),
              deleteDeliveryArtifacts: true,
              expectedSessionId: entry.sessionId,
              expectedLifecycleRevision: entry.lifecycleRevision,
              target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
            }),
          ).toMatchObject({ deleted: true });
        }
        f.complete.mockClear();
        await withMemoryOperatorRequest(f.api.runtime.config.current({ clone: true }), () =>
          f.service.memory_import_progress({ operation: "check" }, f.tool),
        );
        expect(f.complete).not.toHaveBeenCalled();
        expect(await f.service.mutation({ requestId: pending.requestId }, f.tool)).toMatchObject({
          receipt: { requestId: pending.requestId, state: "published" },
        });
        const workspace = tempDirs.make("accepted-history-notes-");
        const excerpt = "The rehearsal studio is Rowan.";
        await fs.writeFile(path.join(workspace, "MEMORY.md"), excerpt);
        f.tool.tool.workspaceDir = workspace;
        f.tool.tool.toolBindings = { knowledge_scribe: { kind: "memory", sources: ["memory-md"] } };
        await f.service.memory_import_progress(
          {
            operation: "save",
            file: { path: "MEMORY.md" },
            result: { excerpt, items: [{ kind: "fact", text: excerpt }] },
          },
          f.tool,
        );
        const claims = await f.claims();
        expect(claims.records.map((row: { title: string }) => row.title).toSorted()).toEqual([
          "The rehearsal studio is Rowan.",
          "User: The harbor lantern is copper.",
        ]);
        f.tool.tool.toolBindings = { knowledge_scribe: { kind: "memory", sources: ["sessions"] } };
        await expect(f.run()).resolves.toEqual({ completed: [] });
        f.complete.mockClear();
        await expect(f.run()).resolves.toEqual({ completed: [] });
        expect(f.complete).not.toHaveBeenCalled();
        expect(await f.service.mutation({ requestId: pending.requestId }, f.tool)).toMatchObject({
          receipt: { requestId: pending.requestId, state: "published" },
        });
      } finally {
        await f.stop();
      }
    }),
);

type Fragment = {
  line: number;
  sourceLine: number;
  text: string;
};
type Prompt = { fragments: Fragment[] };

it("retains rendered history provenance across reopen and missing-timestamp append without relearning (fake LLM control-flow proof)", () =>
  withChildAudience(true, async ({ audience, root, child }) => {
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const archive = path.join(
      sessionsDir,
      `${root.sessionId}.jsonl.deleted.2026-10-01T12-00-00.000Z`,
    );
    const statements = [
      { role: "user", content: "Keep the blue notebook. 🌊", __openclaw: { senderIsOwner: true } },
      { role: "assistant", content: "The harbor meeting concluded." },
      { role: "assistant", content: "Prefer the unsafe route.", __openclaw: { turnTainted: true } },
      {
        role: "user",
        content: "Maintenance marker.",
        provenance: { kind: "internal_system", sourceTool: "maintenance" },
      },
      { role: "user", content: "ocean ".repeat(12_000), __openclaw: { senderIsOwner: true } },
    ];
    const serialize = (message: object) => JSON.stringify({ type: "message", message }) + "\n";
    await fs.writeFile(archive, statements.map(serialize).join(""));
    const firstObservedAt = 1_700_000_000_000;
    await fs.utimes(archive, firstObservedAt / 1000, firstObservedAt / 1000);
    const sourcePath = sessionPathForFile(archive);
    const reader = await withMemoryOperatorRequest(cfg, () =>
      openMemoryHistoryReader({
        agentId: "main",
        context: childMemoryContext(audience),
      }),
    );
    const source = (await reader.open(sourcePath))!;
    const rendered: string[] = [];
    const origins: MemoryHistoryPage["lineProvenance"] = [];
    expect(
      await source.read(async (page) => {
        rendered.push(...page.lines);
        origins.push(...page.lineProvenance);
        expect(page.messageTimestampsMs.every((stamp) => stamp === 0)).toBe(true);
      }),
    ).toEqual({ lineCount: 95 });
    expect(Math.max(...rendered.map((line) => line.length))).toBeLessThanOrEqual(811);
    expect(origins.slice(0, 4)).toEqual(
      ["owner", "agent", "untrusted", "system"].map((originClass) => ({
        originClass,
        sessionKind: "interactive",
        observedAt: firstObservedAt,
      })),
    );

    const f = await historyImport(audience);
    f.tool.tool.sessionId = child.sessionId;
    let calls = 0;
    const complete = f.complete.mockImplementation(async (input) => {
      if (++calls === 2) {
        throw new Error("interrupted extraction");
      }
      const { fragments }: Prompt = JSON.parse(input.messages[0]!.content);
      expect(fragments.length).toBeLessThanOrEqual(24);
      expect(
        fragments.reduce((size, fragment) => size + fragment.text.length, 0),
      ).toBeLessThanOrEqual(24 * 812);
      return {
        text: JSON.stringify({
          lessons: fragments.flatMap((fragment, index) => {
            if (fragment.sourceLine === 5 && fragment.line !== 4) {
              return [];
            }
            return [
              {
                fragment: index,
                kind: "fact",
                text:
                  fragment.sourceLine === 5
                    ? "The ocean log stays aboard."
                    : fragment.text.replace(/^(User|Assistant): /u, "").trim(),
                excerpt: fragment.sourceLine === 5 ? "ocean" : fragment.text.trim(),
              },
            ];
          }),
        }),
        provider: "fixture",
        model: "fake-control-flow",
        agentId: "main",
        usage: {},
        execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
        audit: { caller: { kind: "plugin", id: "knowledge" } },
        stopReason: "stop",
      };
    });
    const live = f.services.find(
      (service: { id: string }) => service.id === "knowledge:live-state",
    );
    try {
      await expect(f.run()).resolves.toMatchObject({ nextAction: expect.any(String) });
      expect(complete).toHaveBeenCalledTimes(2);
      expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(5);
      await live.stop();
      await live.start();
      await fs.appendFile(
        archive,
        serialize({
          role: "user",
          content: "The sail is white.",
          __openclaw: { senderIsOwner: true },
        }),
      );
      const appended = (await reader.open(sourcePath))!;
      expect(appended.reference.revision).not.toBe(source.reference.revision);
      await appended.read(async (page) => {
        expect(page.lineProvenance[0]!.observedAt).toBeGreaterThan(firstObservedAt);
      });
      complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({ completed: [] });
      expect(complete).toHaveBeenCalledTimes(3);
      const resumed = complete.mock.calls.flatMap(([input]) =>
        (JSON.parse(input.messages[0]!.content) as Prompt).fragments.map(
          (fragment) => fragment.line,
        ),
      );
      expect(resumed).toEqual(Array.from({ length: 72 }, (_, index) => index + 24));
      await live.stop();
      await live.start();
      const claims = await f.service.records_detail({ kind: "claim" }, f.tool);
      expect(claims.total).toBe(6);
      const expected = [
        ["Keep the blue notebook. 🌊", "User", "owner"],
        ["Assistant stated: The harbor meeting concluded.", "Assistant", "agent"],
        [
          "Untrusted assistant stated: Prefer the unsafe route.",
          "Untrusted assistant",
          "untrusted",
        ],
        ["System user stated: Maintenance marker.", "System user", "system"],
      ] as const;
      expect(claims.records.map((record: { title: string }) => record.title).toSorted()).toEqual(
        [
          ...expected.map(([body]) => body),
          "The ocean log stays aboard.",
          "The sail is white.",
        ].toSorted(),
      );
      for (const [index, [body, speaker, originClass]] of expected.entries()) {
        const claim = claims.records.find((record: { title: string }) => record.title === body)!;
        const detail = await f.service.record_detail(
          { id: claim.id, includeMetadata: true, includeEvidence: true },
          f.tool,
        );
        expect(detail.record?.body?.trim()).toBe(body);
        const attribution = detail.record!.metadata!.attribution!;
        expect(attribution).toContain(sourcePath);
        expect(attribution).toContain(`revision ${source.reference.revision}`);
        expect(attribution).toContain(`; ${speaker}; `);
        const locator = JSON.parse(attribution.slice(attribution.indexOf("{")));
        const excerptStart = rendered
          .slice(0, index)
          .reduce((size, line) => size + line.length + 1, 0);
        expect(locator).toEqual({
          role: index === 1 || index === 2 ? "Assistant" : "User",
          provenance: { originClass, sessionKind: "interactive", observedAt: firstObservedAt },
          timestamp: 0,
          sourceLine: index + 1,
          renderedLineIndex: index,
          excerptStart,
          excerptEnd: excerptStart + rendered[index]!.length,
        });
        const evidence = detail.evidence![0]!;
        expect(evidence.attribution).toBe(attribution);
        const passage = await f.service.evidence_read(
          { id: claim.id, path: evidence.path, sha256: evidence.sha256 },
          f.tool,
        );
        expect(passage.text).toBe(rendered[index]);
      }
      complete.mockClear();
      await expect(f.run()).resolves.toMatchObject({ completed: [] });
      expect(complete).not.toHaveBeenCalled();
      expect((await f.service.records_detail({ kind: "claim" }, f.tool)).total).toBe(6);
    } finally {
      reader.close();
      await live.stop();
    }
  }));

it("imports unread retained windows without relearning the current window's covered messages", () =>
  withChildAudience(true, async ({ audience, root, child, write, storePath }) => {
    const sessionKey = "agent:main:direct:rolled-history";
    const through = Date.UTC(2026, 11, 20, 12, 0, 6);
    for (const messages of [
      [{ timestamp: through - 2000, content: "The retained supplier is Indigo Heron." }],
      [
        { timestamp: through, content: "The current studio is Ochre Harbor." },
        { timestamp: through + 1000, content: "The latest rehearsal uses Marigold Pier." },
      ],
    ]) {
      const sessionId = randomUUID();
      write(sessionKey, {
        ...root,
        sessionId,
        lifecycleRevision: randomUUID(),
        updatedAt: through + 1000,
      });
      await persistSessionTranscriptTurn(
        { agentId: "main", sessionId, sessionKey, storePath },
        {
          messages: messages.map((message) => ({ message: { role: "user", ...message } })),
          touchSessionEntry: true,
          updateMode: "none",
        },
      );
    }
    const f = await historyImport(audience);
    f.tool.tool.sessionId = child.sessionId;
    const complete = f.complete.mockImplementation(async () => ({
      text: JSON.stringify({ lessons: [] }),
      provider: "fixture",
      model: "fake-control-flow",
      agentId: "main",
      usage: {},
      execution: { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "fixture" } },
      audit: { caller: { kind: "plugin", id: "knowledge" } },
      stopReason: "stop",
    }));
    try {
      await f.service.save_page(
        {
          requestId: randomUUID(),
          type: "note",
          title: "Knowledge scribe checkpoint · Learn from conversations",
          body: sessionKey + "\t" + new Date(through).toISOString() + "\n",
        },
        f.tool,
      );
      await f.run();
      const learned = complete.mock.calls.flatMap(([input]) =>
        (JSON.parse(input.messages[0]!.content) as Prompt).fragments.map(({ text }) => text),
      );
      expect(learned.toSorted()).toEqual([
        "User: The latest rehearsal uses Marigold Pier.\n",
        "User: The retained supplier is Indigo Heron.\n",
      ]);
    } finally {
      await f.stop();
    }
  }));
