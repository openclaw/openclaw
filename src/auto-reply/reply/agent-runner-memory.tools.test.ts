import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertMemoryFlushPersistenceToolAvailable,
  projectMemoryFlushTools,
  resolveMemoryFlushToolSetup,
} from "../../agents/agent-tools.memory-flush.js";
import type { AnyAgentTool } from "../../agents/agent-tools.types.js";
import { resolveOpenClawPluginToolInputs } from "../../agents/openclaw-tools.plugin-context.js";
import { createSessionMaintenanceFollowup } from "../../agents/session-maintenance/run.js";
import { sessionManagerReadInitialContext } from "../../agents/sessions/session-manager-current-turn.js";
import { sessionManagerReadTranscriptBranch } from "../../agents/sessions/session-manager-view-types.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  SESSION_TOTAL_TOKENS_VERSION,
  type InternalSessionEntry as SessionEntry,
} from "../../config/sessions.js";
import { isInternalSessionEffectsKey } from "../../config/sessions/internal-session-key.js";
import {
  loadSessionEntry,
  waitForSessionTranscriptProjection,
} from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { createSessionTranscriptHeader } from "../../config/sessions/transcript-header.js";
import { assertMemoryAudienceSession } from "../../plugins/memory-audience.js";
import { clearMemoryPluginState } from "../../plugins/memory-state.test-fixtures.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import {
  createMemoryRunEntryMockImplementation,
  modelRoutingProvenance,
  runSelectedMemoryModel,
  type EmbeddedAgentParams,
  type ModelFallbackParams,
} from "./agent-runner-memory.test-support.js";
import {
  createTestFollowupRun,
  withTestModelContextTokens,
  writeTestSessionStore,
} from "./agent-runner.test-fixtures.js";

const { runEmbeddedAgentEntryMock, runEmbeddedAgentMock } = vi.hoisted(() => ({
  runEmbeddedAgentEntryMock: vi.fn(),
  runEmbeddedAgentMock: vi.fn(),
}));
const runWithModelFallbackMock = vi.fn();

vi.mock("../../agents/embedded-agent-runner/run-entry.js", () => ({
  runEmbeddedAgentEntry: runEmbeddedAgentEntryMock,
}));
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: runEmbeddedAgentMock }));
vi.mock("../../infra/agent-run-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/agent-run-registry.js")>()),
  registerAgentRunContext: vi.fn(),
  clearAgentRunContext: vi.fn(),
}));

function requireEmbeddedAgentCall(index = 0) {
  const call = runEmbeddedAgentMock.mock.calls[index]?.[0] as EmbeddedAgentParams | undefined;
  if (!call) {
    throw new Error(`runEmbeddedAgent call ${index} missing`);
  }
  return call;
}

type FlushOverrides = Required<
  Pick<Parameters<typeof runMemoryFlushIfNeeded>[0], "sessionKey" | "storePath" | "followupRun">
> &
  Partial<Parameters<typeof runMemoryFlushIfNeeded>[0]>;

async function runDefaultMemoryFlush(sessionEntry: SessionEntry, overrides: FlushOverrides) {
  const defaultModel = "anthropic/claude-opus-4-6";
  const {
    recoveryContextTokenBudget,
    checkpointTurnId = "turn",
    checkpointedCycle,
    ...rest
  } = overrides;
  const cfg = withTestModelContextTokens({
    cfg: overrides.cfg ?? {},
    followupRun: overrides.followupRun,
    defaultModel,
    contextTokens: 100_000,
  });
  setRuntimeConfigSnapshot(cfg);
  const params = {
    defaultModel,
    resolvedVerboseLevel: "off" as const,
    sessionEntry,
    sessionStore: { [overrides.sessionKey]: sessionEntry },
    ...rest,
    cfg,
  };
  return await runMemoryFlushIfNeeded(
    recoveryContextTokenBudget === undefined
      ? params
      : {
          ...params,
          recoveryContextTokenBudget,
          checkpointTurnId,
          checkpointedCycle,
        },
  );
}

describe("provider-owned memory flush", () => {
  const tempDirs = useSessionStoreTempDirs(afterEach, "openclaw-memory-tools-");
  let rootDir = "";

  beforeEach(() => {
    rootDir = tempDirs.make();
    runWithModelFallbackMock.mockReset().mockImplementation(runSelectedMemoryModel);
    runEmbeddedAgentEntryMock.mockReset().mockImplementation(
      createMemoryRunEntryMockImplementation({
        runWithModelFallback: runWithModelFallbackMock,
        ensureSelectedAgentHarnessPlugin: vi.fn().mockResolvedValue(undefined),
      }),
    );
    runEmbeddedAgentMock.mockReset().mockResolvedValue({ payloads: [], meta: {} });
    registerToolsFlushPlan();
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    setActivePluginRegistry(createEmptyPluginRegistry());
    clearMemoryPluginState();
  });

  function registerToolsFlushPlan(sidecar = false, legacyModel?: string) {
    const registry = createEmptyPluginRegistry();
    const providerFlushPlanResolver = () => ({
      ...(legacyModel ? { model: legacyModel } : {}),
      softThresholdTokens: 4_000,
      forceFlushTranscriptBytes: 1_000_000_000,
      reserveTokensFloor: 20_000,
      prompt: "Pre-compaction memory flush.\nNO_REPLY",
      systemPrompt: "Persist memory with knowledge_save_page.",
      persistenceToolNames: ["knowledge_save_page"],
      lookupToolNames: ["knowledge_grep"],
    });
    registry.memoryCapabilities.push({
      pluginId: "knowledge",
      memorySlotSelected: true,
      capability: sidecar
        ? {}
        : {
            providerFlushPlanResolver,
            providerRuntime: { open: vi.fn(async () => ({ provider: null })) },
          },
    });
    if (sidecar) {
      registry.memoryCapabilities.push({
        pluginId: "memory-sidecar",
        capability: { providerFlushPlanResolver },
      });
    }
    setActivePluginRegistry(registry);
  }

  async function createToolsFlushFixture(entryOverrides: Partial<SessionEntry> = {}) {
    const sessionKey = "agent:main:main";
    const storePath = path.join(rootDir, "sessions.json");
    const entry: SessionEntry = {
      updatedAt: Date.now(),
      totalTokens: 80_000,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      compactionCount: 1,
      sessionId: "10000000-0000-4000-8000-000000000001",
      lifecycleRevision: "incarnation-1",
      chatType: "direct",
      ...entryOverrides,
    };
    await writeTestSessionStore(storePath, sessionKey, entry);
    const transcript = await SessionManager.openAsync(
      { agentId: "main", sessionId: entry.sessionId, sessionKey, storePath },
      rootDir,
    );
    await transcript.appendMessageAsync({ role: "user", content: "Earlier work", timestamp: 1 });
    const followupRun = createTestFollowupRun({
      sessionId: entry.sessionId,
      sessionKey,
      senderIsOwner: true,
      workspaceDir: rootDir,
    });
    return { entry, overrides: { sessionKey, storePath, followupRun } };
  }

  async function persist(params: EmbeddedAgentParams) {
    if (!params.memoryFlushTools) {
      throw new Error("missing tools-arm run context");
    }
    const tool: AnyAgentTool = {
      name: "knowledge_save_page",
      label: "Save page",
      description: "Persist a page",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "saved" }], details: {} }),
    };
    setPluginToolMeta(tool, { pluginId: "knowledge", optional: false });
    const [projected] = projectMemoryFlushTools([tool], params.memoryFlushTools);
    if (!projected) {
      throw new Error("declared persistence tool was not projected");
    }
    await projected.execute("flush-save", {});
    return { payloads: [], meta: {} };
  }

  it("flushes transcript pressure without provider usage without publishing estimated usage", async () => {
    const { entry, overrides } = await createToolsFlushFixture({
      totalTokens: 2,
      totalTokensFresh: false,
    });
    const scope = { ...overrides, agentId: "main", sessionId: entry.sessionId };
    const transcript = SessionManager.fromEntries([
      createSessionTranscriptHeader({ cwd: rootDir, sessionId: entry.sessionId }),
    ]);
    await transcript.appendMessageAsync({
      role: "user",
      content: "x".repeat(310_000),
      timestamp: 1,
    });
    await transcript.appendMessageAsync(
      makeAssistantMessageFixture({
        content: [{ type: "text", text: "Acknowledged" }],
        usage: undefined,
        stopReason: "stop",
        errorMessage: undefined,
      }),
    );
    await replaceTranscriptEvents(scope, [transcript.getHeader(), ...transcript.getEntries()]);
    await waitForSessionTranscriptProjection(scope);
    runEmbeddedAgentMock.mockImplementationOnce(persist);

    const result = await runDefaultMemoryFlush(entry, { ...overrides, promptForEstimate: "" });

    expect(result.outcome).toBe("completed");
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(loadSessionEntry(scope)).toMatchObject({
      totalTokens: 2,
      totalTokensFresh: false,
      memoryFlush: { kind: "succeeded", compactionCount: 1 },
    });
  });

  it.each([
    { chat: "the chat still holds them", rewound: false },
    { chat: "the chat was rewound", rewound: true },
  ])("quotes messages an idle summary replaced only while $chat", async ({ rewound }) => {
    const { entry, overrides } = await createToolsFlushFixture();
    const scope = { ...overrides, agentId: "main", sessionId: entry.sessionId };
    const transcript = SessionManager.fromEntries([
      createSessionTranscriptHeader({ cwd: rootDir, sessionId: entry.sessionId }),
    ]);
    const summarized = "Ship the Cedar project on Friday.";
    const recent = "Rename it tomorrow.";
    await transcript.appendMessageAsync({ role: "user", content: summarized, timestamp: 1 });
    await transcript.appendMessageAsync(
      makeAssistantMessageFixture({
        content: [{ type: "text", text: "Acknowledged" }],
        stopReason: "stop",
        errorMessage: undefined,
      }),
    );
    const recentId = await transcript.appendMessageAsync({
      role: "user",
      content: recent,
      timestamp: 2,
    });
    if (!recentId) {
      throw new Error("Missing recent message");
    }
    await transcript.appendCompactionAsync("Summary", recentId, 100);
    await replaceTranscriptEvents(scope, [transcript.getHeader(), ...transcript.getEntries()]);
    await waitForSessionTranscriptProjection(scope);
    const source = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: recentId });
    if (!source) {
      throw new Error("Missing summarized history");
    }
    if (rewound) {
      transcript.resetLeaf();
      await transcript.appendMessageAsync({ role: "user", content: recent, timestamp: 3 });
      await replaceTranscriptEvents(scope, [transcript.getHeader(), ...transcript.getEntries()]);
      await waitForSessionTranscriptProjection(scope);
    }
    entry.idleSummary = {
      source,
      route: { provider: "fixture", model: "active" },
      expiresAt: 1,
      endedAt: 1,
      applied: true,
      result: { summary: "Summary", firstKeptEntryId: recentId, tokensBefore: 100 },
    };
    await writeTestSessionStore(overrides.storePath, overrides.sessionKey, entry);
    runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      const find = params.memoryFlushTools?.resolveUserMessageExcerpt;
      expect(find?.(recent)).toBe(recent);
      expect(find?.(summarized)).toBe(rewound ? undefined : summarized);
      return await persist(params);
    });

    const result = await runDefaultMemoryFlush(entry, { ...overrides, compactionPending: true });

    expect(result.outcome).toBe("completed");

    entry.idleSummary = undefined;
    await writeTestSessionStore(overrides.storePath, overrides.sessionKey, entry);
    runEmbeddedAgentMock.mockImplementationOnce(persist);
    await runDefaultMemoryFlush(entry, { ...overrides, compactionPending: true });
    expect(requireEmbeddedAgentCall(1).memoryFlushTools?.flushId).not.toBe(
      requireEmbeddedAgentCall(0).memoryFlushTools?.flushId,
    );
  });

  it("does not flush empty history for a large pending input with fresh usage", async () => {
    const { entry, overrides } = await createToolsFlushFixture({
      totalTokens: 0,
      totalTokensFresh: true,
    });

    const result = await runDefaultMemoryFlush(entry, {
      ...overrides,
      promptForEstimate: "x".repeat(310_000),
    });

    expect(result.outcome).toBe("skipped");
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("does not resolve a legacy file plan for a session that cannot write its workspace", async () => {
    const registry = createEmptyPluginRegistry();
    const flushPlanResolver = vi.fn(() => {
      throw new Error("legacy resolver failed");
    });
    registry.memoryCapabilities.push({
      pluginId: "third-party-memory",
      memorySlotSelected: true,
      capability: { flushPlanResolver },
    });
    setActivePluginRegistry(registry);
    const { entry, overrides } = await createToolsFlushFixture();

    const result = await runDefaultMemoryFlush(entry, {
      ...overrides,
      cfg: { agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "ro" } } } },
    });

    expect(result.outcome).toBe("skipped");
    expect(flushPlanResolver).not.toHaveBeenCalled();
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("delegates the source audience and active model to detached tools flushes with source sandbox policy", async () => {
    registerToolsFlushPlan(false, "fixture/obsolete");
    const { entry, overrides } = await createToolsFlushFixture();
    const target = {
      agentId: "main",
      sessionId: entry.sessionId,
      sessionKey: overrides.sessionKey,
      storePath: overrides.storePath,
    };
    const retained = "Keep the Cedar project receipt.";
    const pending = "Waiting to change the project name.";
    await createUserTurnTranscriptRecorder({
      input: { text: retained },
      target: { ...target, sessionEntry: entry },
    }).persistApproved();
    const waiting = createUserTurnTranscriptRecorder({
      input: { text: pending },
      target: { ...target, sessionEntry: entry },
    });
    await waiting.persistApproved();
    const run = overrides.followupRun.run;
    run.provider = "fixture";
    run.model = "active";
    runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      expect(params).toMatchObject({
        provider: "fixture",
        model: "active",
        sessionPersistence: "detached",
        senderIsOwner: false,
        sandboxSessionKey: overrides.sessionKey,
        memoryAudience: { kind: "owner-private", agentId: "main" },
        memoryFlushTools: {
          ownerPluginId: "knowledge",
          persistenceToolNames: ["knowledge_save_page"],
          lookupToolNames: ["knowledge_grep"],
          flushId: expect.any(String),
        },
      });
      const { memoryFlush } = resolveMemoryFlushToolSetup({
        trigger: "memory",
        memoryFlushTools: params.memoryFlushTools,
      });
      const { context } = resolveOpenClawPluginToolInputs({ options: { memoryFlush } });
      expect(context.resolveUserMessageExcerpt?.(retained)).toBe(retained);
      expect(context.resolveUserMessageExcerpt?.(pending)).toBeUndefined();
      const manager = params.sessionManager;
      const source = manager?.[sessionManagerReadTranscriptBranch]().find(
        (item) => item.type === "message" && item.message.role === "user",
      );
      if (!manager || source?.type !== "message") {
        throw new Error("Missing retained flush message");
      }
      const initial = await manager[sessionManagerReadInitialContext]();
      expect(initial.messages.find((item) => item.role === "user")).toBe(source.message);
      expect(params.sessionId).not.toBe(entry.sessionId);
      expect(isInternalSessionEffectsKey(params.sessionKey ?? "")).toBe(true);
      expect(params.memoryFlushWritePath).toBeUndefined();
      if (!params.memoryAudience) {
        throw new Error("source memory audience missing");
      }
      expect(() =>
        assertMemoryAudienceSession(params.memoryAudience!, params.sessionKey),
      ).not.toThrow();
      expect(() =>
        assertMemoryAudienceSession(params.memoryAudience!, overrides.sessionKey),
      ).toThrow("bound to a different session");
      return await persist(params);
    });

    const result = await runDefaultMemoryFlush(entry, {
      ...overrides,
      preflightAdmission: waiting.getAdmissionReceipt(),
      cfg: {
        agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "ro" } } },
        tools: { sandbox: { tools: { alsoAllow: ["knowledge"] } } },
      },
    });

    expect(result.outcome).toBe("completed");
    expect(fs.existsSync(path.join(rootDir, "memory"))).toBe(false);
  });

  it("changes the tools flush ID after a compaction the session has not counted yet", async () => {
    const { entry, overrides } = await createToolsFlushFixture();
    const transcript = SessionManager.open(
      { ...overrides, agentId: "main", sessionId: entry.sessionId },
      rootDir,
    );
    runEmbeddedAgentMock.mockImplementation(persist);
    let sessionEntry = entry;
    for (const timestamp of [1, 2]) {
      const kept = transcript.appendMessage({ role: "user", content: "More work", timestamp });
      transcript.appendCompaction("Summary", kept, 120);
      const result = await runDefaultMemoryFlush(sessionEntry, overrides);
      expect(result.outcome).toBe("completed");
      sessionEntry = result.sessionEntry ?? sessionEntry;
      expect(sessionEntry.compactionCount).toBe(1);
    }
    const [first, second] = [0, 1].map(
      (index) => requireEmbeddedAgentCall(index).memoryFlushTools?.flushId,
    );
    expect(first).toMatch(/^[a-f0-9-]{36}$/);
    expect(second).toMatch(/^[a-f0-9-]{36}$/);
    expect(second).not.toBe(first);
  });

  it("saves once per compaction cycle in a turn and lets a later turn save again", async () => {
    const { entry, overrides } = await createToolsFlushFixture();
    const transcript = await SessionManager.openAsync(
      { ...overrides, agentId: "main", sessionId: entry.sessionId },
      rootDir,
    );
    const work = (timestamp: number) =>
      transcript.appendMessageAsync({
        role: "toolResult",
        toolCallId: "page",
        toolName: "read",
        content: [{ type: "text", text: "More work" }],
        isError: false,
        timestamp,
      });
    const compact = async (timestamp: number) => {
      const kept = expectDefined(await work(timestamp), "kept entry");
      await transcript.appendCompactionAsync("Summary", kept, 120);
    };
    runEmbeddedAgentMock.mockImplementation(persist);
    let sessionEntry = entry;
    let checkpointedCycle: number | undefined;
    const checkpoint = async (checkpointTurnId: string) => {
      const result = await runDefaultMemoryFlush(sessionEntry, {
        ...overrides,
        recoveryContextTokenBudget: 8_192,
        checkpointTurnId,
        checkpointedCycle,
      });
      sessionEntry = result.sessionEntry ?? sessionEntry;
      checkpointedCycle = sessionEntry.memoryFlush?.compactionCount;
      return result.outcome;
    };

    await compact(1);
    expect(await checkpoint("long-turn")).toBe("completed");
    expect(await checkpoint("long-turn")).toBe("skipped");
    await compact(2);
    expect(await checkpoint("long-turn")).toBe("completed");
    checkpointedCycle = undefined;
    expect(await checkpoint("later-turn")).toBe("skipped");
    await work(3);
    checkpointedCycle = undefined;
    expect(await checkpoint("later-turn")).toBe("completed");

    expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(3);
    const ids = [0, 1, 2].map((index) => requireEmbeddedAgentCall(index).memoryFlushTools?.flushId);
    expect(new Set(ids).size).toBe(3);
  });

  it("keeps a tools flush ID across fallback and retry, then changes it after compaction", async () => {
    const { entry, overrides } = await createToolsFlushFixture();
    runEmbeddedAgentMock.mockRejectedValueOnce(new Error("model unavailable"));
    runWithModelFallbackMock.mockImplementationOnce(async (params: ModelFallbackParams) => {
      await expect(
        params.run("anthropic", "claude", {
          modelRoutingProvenance: modelRoutingProvenance("anthropic", "claude"),
        }),
      ).rejects.toThrow("model unavailable");
      return {
        result: await params.run("anthropic", "fallback", {
          modelRoutingProvenance: modelRoutingProvenance("anthropic", "claude", "fallback"),
        }),
        provider: "anthropic",
        model: "fallback",
        attempts: [],
      };
    });
    overrides.followupRun.run.thinkingCatalog?.push({
      provider: "anthropic",
      id: "fallback",
      input: ["text"],
    });

    const failed = await runDefaultMemoryFlush(entry, overrides);
    expect(failed.outcome).toBe("failed");
    runEmbeddedAgentMock.mockImplementation(persist);
    const retried = await runDefaultMemoryFlush(failed.sessionEntry ?? entry, overrides);
    expect(retried.outcome).toBe("completed");
    const nextCycle = { ...retried.sessionEntry!, compactionCount: 2 };
    await writeTestSessionStore(overrides.storePath, overrides.sessionKey, nextCycle);
    expect((await runDefaultMemoryFlush(nextCycle, overrides)).outcome).toBe("completed");

    const firstId = requireEmbeddedAgentCall(0).memoryFlushTools?.flushId;
    expect(firstId).toMatch(/^[a-f0-9-]{36}$/);
    expect(requireEmbeddedAgentCall(1).memoryFlushTools?.flushId).toBe(firstId);
    expect(requireEmbeddedAgentCall(2).memoryFlushTools?.flushId).toBe(firstId);
    expect(requireEmbeddedAgentCall(2).sessionKey).not.toBe(requireEmbeddedAgentCall(0).sessionKey);
    expect(requireEmbeddedAgentCall(3).memoryFlushTools?.flushId).not.toBe(firstId);
  });

  it("keys checkpoints after an after-reply flush by source turn", async () => {
    const { entry, overrides } = await createToolsFlushFixture();
    runEmbeddedAgentMock.mockImplementation(persist);
    const afterReply = await runDefaultMemoryFlush(entry, overrides);
    expect(afterReply.outcome).toBe("completed");
    const transcript = await SessionManager.openAsync(
      { ...overrides, agentId: "main", sessionId: entry.sessionId },
      rootDir,
    );
    const work = (timestamp: number) =>
      transcript.appendMessageAsync({
        role: "toolResult",
        toolCallId: "page",
        toolName: "read",
        content: [{ type: "text", text: "More work" }],
        isError: false,
        timestamp,
      });
    await work(2);
    const checkpoint = {
      ...overrides,
      recoveryContextTokenBudget: 8_192,
      checkpointTurnId: "jumping-turn",
    };
    runEmbeddedAgentMock.mockRejectedValueOnce(new Error("model unavailable"));
    expect((await runDefaultMemoryFlush(afterReply.sessionEntry!, checkpoint)).outcome).toBe(
      "failed",
    );
    runEmbeddedAgentMock.mockImplementation(persist);
    const retried = await runDefaultMemoryFlush(afterReply.sessionEntry!, checkpoint);
    expect(retried.outcome).toBe("completed");
    await work(3);
    const laterCheckpoint = { ...checkpoint, checkpointTurnId: "later-turn" };
    expect((await runDefaultMemoryFlush(retried.sessionEntry!, laterCheckpoint)).outcome).toBe(
      "completed",
    );

    const afterReplyId = requireEmbeddedAgentCall(0).memoryFlushTools?.flushId;
    const checkpointId = requireEmbeddedAgentCall(1).memoryFlushTools?.flushId;
    expect(checkpointId).toMatch(/^[a-f0-9-]{36}$/);
    expect(checkpointId).not.toBe(afterReplyId);
    expect(requireEmbeddedAgentCall(2).memoryFlushTools?.flushId).toBe(checkpointId);
    const laterId = requireEmbeddedAgentCall(3).memoryFlushTools?.flushId;
    expect([afterReplyId, checkpointId]).not.toContain(laterId);
  });

  it.each([
    ["direct", false],
    ["group", true],
  ] as const)(
    "resolves a conversation audience from a %s source turn with owner=%s",
    async (chatType, senderIsOwner) => {
      const { entry, overrides } = await createToolsFlushFixture({ chatType });
      const source = overrides.followupRun.run;
      source.senderIsOwner = senderIsOwner;
      const maintenance = createSessionMaintenanceFollowup({
        run: source,
        sessionEntry: entry,
        cfg: {},
        sessionKey: overrides.sessionKey,
        provider: source.provider,
        model: source.model,
        auth: source,
      });
      runEmbeddedAgentMock.mockImplementationOnce(persist);

      const result = await runDefaultMemoryFlush(entry, { ...overrides, followupRun: maintenance });

      expect(result.outcome).toBe("completed");
      expect(maintenance.run.senderIsOwner).toBe(false);
      expect(requireEmbeddedAgentCall(0).senderIsOwner).toBe(false);
      expect(requireEmbeddedAgentCall(0).memoryAudience?.kind).toBe("conversation");
    },
  );

  it("rejects an earlier silent reply as persistence evidence", async () => {
    const { entry, overrides } = await createToolsFlushFixture();
    runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "NO_REPLY" }, { text: "Finished." }],
      meta: { finalAssistantRawText: "Finished." },
    });

    const result = await runDefaultMemoryFlush(entry, overrides);

    expect(result.outcome).toBe("failed");
    expect(loadSessionEntry(overrides)?.memoryFlush).toMatchObject({ kind: "failed" });
  });

  it.each([
    { chatType: "direct", senderIsOwner: false, outcome: "failed" },
    { chatType: "direct", senderIsOwner: true, outcome: "skipped" },
    { chatType: "group", senderIsOwner: false, outcome: "skipped" },
  ] as const)(
    "offers notes from before a reset to a $chatType chat with owner $senderIsOwner: $outcome",
    async ({ chatType, senderIsOwner, outcome }) => {
      const { entry, overrides } = await createToolsFlushFixture({
        chatType,
        idleSummary: {
          route: { provider: "anthropic", model: "claude-opus-4-6" },
          source: {
            agentId: "main",
            sessionId: "10000000-0000-4000-8000-000000000001",
            sessionKey: "agent:main:main",
            storePath: path.join(rootDir, "sessions.json"),
            generation: "before-the-reset",
            entryId: "deleted-reply",
            rawSeq: 1,
            effectiveParentId: null,
            activeMessagePosition: 1,
          },
          endedAt: 1,
          expiresAt: Number.MAX_SAFE_INTEGER,
          applied: true,
          notesOwed: true,
          result: { summary: "Old chat", firstKeptEntryId: "deleted-reply", tokensBefore: 1 },
        },
      });
      overrides.followupRun.run.senderIsOwner = senderIsOwner;
      const result = await runDefaultMemoryFlush(entry, overrides);
      expect(result.outcome).toBe(outcome);
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    },
  );

  it("skips tools flush without a source memory audience", async () => {
    const { entry, overrides } = await createToolsFlushFixture({ chatType: undefined });

    expect((await runDefaultMemoryFlush(entry, overrides)).outcome).toBe("skipped");
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
  });

  it("skips a tools plan contributed by a non-owner sidecar", async () => {
    registerToolsFlushPlan(true);
    const { entry, overrides } = await createToolsFlushFixture();

    expect((await runDefaultMemoryFlush(entry, overrides)).outcome).toBe("skipped");
    expect(runEmbeddedAgentEntryMock).not.toHaveBeenCalled();
  });

  it("treats unavailable persistence tools as a skip instead of spending a failure attempt", async () => {
    const { entry, overrides } = await createToolsFlushFixture();
    runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
      assertMemoryFlushPersistenceToolAvailable([], params.memoryFlushTools);
      throw new Error("inference must not run");
    });

    expect((await runDefaultMemoryFlush(entry, overrides)).outcome).toBe("skipped");
    expect(loadSessionEntry(overrides)?.memoryFlush).toBeUndefined();
  });

  it.each([
    { tools: { deny: ["knowledge_save_page"] } },
    { agents: { defaults: { sandbox: { mode: "all" as const } } } },
  ])("does not dispatch a provider flush whose persistence tools are denied (%j)", async (cfg) => {
    const { entry, overrides } = await createToolsFlushFixture();
    const result = await runDefaultMemoryFlush(entry, {
      ...overrides,
      cfg,
    });

    expect(result.outcome).toBe("skipped");
    expect(runEmbeddedAgentEntryMock).not.toHaveBeenCalled();
    expect(loadSessionEntry(overrides)?.memoryFlush).toBeUndefined();
  });

  it.each([undefined, "node"])(
    "keeps provider flushes admitted by their manifest tool profile (%s)",
    async (messageProvider) => {
      const { entry, overrides } = await createToolsFlushFixture();
      overrides.followupRun.run.messageProvider = messageProvider;
      runEmbeddedAgentMock.mockImplementationOnce(persist);

      const result = await runDefaultMemoryFlush(entry, {
        ...overrides,
        cfg: { tools: { profile: "coding" } },
      });
      expect(result.outcome).toBe("completed");
      expect(runEmbeddedAgentEntryMock).toHaveBeenCalledOnce();
    },
  );
});
