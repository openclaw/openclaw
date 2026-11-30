// A memory flush rides on the session's pinned request so the provider serves its cached prefix.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { projectMemoryFlushTools } from "../../agents/agent-tools.memory-flush.js";
import type { AnyAgentTool } from "../../agents/agent-tools.types.js";
import { listSessionForkTools } from "../../agents/embedded-agent-runner/session-fork-request.js";
import { buildSystemPromptRouteKey } from "../../agents/embedded-agent-runner/session-prompt-state.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import {
  SESSION_TOTAL_TOKENS_VERSION,
  type InternalSessionEntry as SessionEntry,
} from "../../config/sessions.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { createSessionTranscriptHeader } from "../../config/sessions/transcript-header.js";
import { clearMemoryPluginState } from "../../plugins/memory-state.test-fixtures.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import {
  createMemoryFlushPlan,
  createMemoryRunEntryMockImplementation,
  runSelectedMemoryModel,
  type EmbeddedAgentParams,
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

// mock-isolation: the flush must never reach a real model run in this suite.
vi.mock("../../agents/embedded-agent-runner/run-entry.js", () => ({
  runEmbeddedAgentEntry: runEmbeddedAgentEntryMock,
}));
// mock-isolation: the flush must never reach a real model run in this suite.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: runEmbeddedAgentMock }));
vi.mock("../../infra/agent-run-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/agent-run-registry.js")>()),
  registerAgentRunContext: vi.fn(),
  clearAgentRunContext: vi.fn(),
}));

const SESSION_PREFIX = "SESSION SYSTEM PROMPT";
const PINNED_TOOLS = [
  { name: "exec", description: "Run a command", parameters: { type: "object", properties: {} } },
  { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
  { name: "write", description: "Write a file", parameters: { type: "object", properties: {} } },
];

describe("memory flush on the session's pinned request", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let rootDir = "";

  beforeEach(() => {
    rootDir = tempDirs.make("openclaw-memory-pin-");
    runWithModelFallbackMock.mockReset().mockImplementation(runSelectedMemoryModel);
    runEmbeddedAgentEntryMock.mockReset().mockImplementation(
      createMemoryRunEntryMockImplementation({
        runWithModelFallback: runWithModelFallbackMock,
        ensureSelectedAgentHarnessPlugin: vi.fn().mockResolvedValue(undefined),
      }),
    );
    runEmbeddedAgentMock.mockReset().mockResolvedValue({ payloads: [], meta: {} });
  });

  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    clearMemoryPluginState();
  });

  function registerPlan(arm: "file" | "tools") {
    const registry = createEmptyPluginRegistry();
    registry.memoryCapabilities.push({
      pluginId: "knowledge",
      memorySlotSelected: true,
      capability:
        arm === "file"
          ? { flushPlanResolver: () => createMemoryFlushPlan() }
          : {
              providerFlushPlanResolver: () => ({
                softThresholdTokens: 4_000,
                forceFlushTranscriptBytes: 1_000_000_000,
                reserveTokensFloor: 20_000,
                prompt: "Pre-compaction memory flush.\nNO_REPLY",
                systemPrompt: "Persist memory with knowledge_save_page.",
                persistenceToolNames: ["knowledge_save_page"],
                lookupToolNames: ["knowledge_grep"],
              }),
              providerRuntime: { open: vi.fn(async () => ({ provider: null })) },
            },
    });
    setActivePluginRegistry(registry);
  }

  // The source session pinned its prompt and tools on fixture/active before the flush.
  async function createFixture(checkpointModel: string | undefined) {
    const sessionKey = "agent:main:main";
    const storePath = path.join(rootDir, "sessions.json");
    const entry: SessionEntry = {
      updatedAt: Date.now(),
      totalTokens: 80_000,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      compactionCount: 1,
      sessionId: "10000000-0000-4000-8000-000000000002",
      lifecycleRevision: "incarnation-1",
      chatType: "direct",
    };
    await writeTestSessionStore(storePath, sessionKey, entry);
    const followupRun = createTestFollowupRun({
      sessionId: entry.sessionId,
      sessionKey,
      senderIsOwner: true,
      workspaceDir: rootDir,
      extraSystemPrompt: "Inbound context.",
    });
    followupRun.run.provider = "fixture";
    followupRun.run.model = "active";
    const scope = { sessionKey, storePath, agentId: "main", sessionId: entry.sessionId };
    const transcript = SessionManager.fromEntries([
      createSessionTranscriptHeader({ cwd: rootDir, sessionId: entry.sessionId }),
    ]);
    await transcript.appendMessageAsync({ role: "user", content: "x".repeat(2_000), timestamp: 1 });
    await transcript.appendMessageAsync(
      makeAssistantMessageFixture({
        content: [{ type: "text", text: "Acknowledged" }],
        stopReason: "stop",
        errorMessage: undefined,
      }),
    );
    if (checkpointModel) {
      await transcript.appendCustomEntryAsync("openclaw.system-prompt", {
        prefix: SESSION_PREFIX,
        hash: "unused",
        renderedPrefix: SESSION_PREFIX,
        routeKey: buildSystemPromptRouteKey({
          provider: "fixture",
          model: checkpointModel,
          api: "openai-completions",
          surface: "direct",
        }),
        historyId: null,
        restart: false,
        tools: PINNED_TOOLS,
      });
    }
    await replaceTranscriptEvents(scope, [transcript.getHeader(), ...transcript.getEntries()]);
    await waitForSessionTranscriptProjection(scope);
    return { entry, overrides: { sessionKey, storePath, followupRun } };
  }

  async function flush(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    extra: Partial<Parameters<typeof runMemoryFlushIfNeeded>[0]> = {},
  ) {
    const defaultModel = "fixture/active";
    return await runMemoryFlushIfNeeded({
      defaultModel,
      resolvedVerboseLevel: "off",
      sessionEntry: fixture.entry,
      sessionStore: { [fixture.overrides.sessionKey]: fixture.entry },
      ...fixture.overrides,
      ...extra,
      cfg: withTestModelContextTokens({
        cfg: {},
        followupRun: fixture.overrides.followupRun,
        defaultModel,
        contextTokens: 100_000,
      }),
    });
  }

  function flushCall(): EmbeddedAgentParams {
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    return runEmbeddedAgentMock.mock.calls[0]?.[0] as EmbeddedAgentParams;
  }

  it("sends the pinned prompt and tools with the flush instructions appended, tools arm", async () => {
    registerPlan("tools");
    await flush(await createFixture("active"));

    const call = flushCall();
    expect(call.sessionForkRequest).toEqual({
      pin: { prefix: SESSION_PREFIX, tools: PINNED_TOOLS },
      ownOutputLimit: false,
    });
    expect(call.toolExecutionAllow).toEqual(["read", "knowledge_save_page", "knowledge_grep"]);
    expect(call.prompt).toBe(
      "Persist memory with knowledge_save_page.\n\nPre-compaction memory flush.\nNO_REPLY",
    );
    // The instructions are in the appended prompt, not a changed system prompt.
    expect(call.extraSystemPrompt).toBe("Inbound context.");
  });

  it("sends the pinned prompt and tools with the flush instructions appended, file arm", async () => {
    registerPlan("file");
    await flush(await createFixture("active"));

    const call = flushCall();
    expect(call.sessionForkRequest?.pin).toEqual({ prefix: SESSION_PREFIX, tools: PINNED_TOOLS });
    expect(call.toolExecutionAllow).toEqual(["read", "write"]);
    expect(call.memoryFlushWritePath).toBe("memory/2023-11-14.md");
    expect(call.prompt).toContain("Write memory to memory/");
    expect(call.prompt).toContain("Pre-compaction memory flush.");
    // The pinned write description does not name the append-only target, so the prompt does.
    expect(call.prompt).toContain(
      "The write tool appends your content verbatim to memory/2023-11-14.md.",
    );
    expect(call.extraSystemPrompt).toBe("Inbound context.");
  });

  it("keeps the flush's own smaller request for an overflow-recovery flush", async () => {
    registerPlan("tools");
    await flush(await createFixture("active"), { recoveryContextTokenBudget: 50_000 });

    const call = flushCall();
    expect(call.sessionForkRequest).toBeUndefined();
    expect(call.toolExecutionAllow).toBeUndefined();
    expect(call.prompt).toBe("Pre-compaction memory flush.\nNO_REPLY");
    expect(call.disableCompactionRecovery).toBe(true);
  });

  it.each([
    ["has no pinned prompt yet", undefined],
    ["pinned its prompt on another model", "other"],
  ])("keeps the flush's own request when the session %s", async (_name, checkpointModel) => {
    registerPlan("tools");
    await flush(await createFixture(checkpointModel));

    const call = flushCall();
    expect(call.sessionForkRequest).toBeUndefined();
    expect(call.toolExecutionAllow).toBeUndefined();
    expect(call.prompt).toBe("Pre-compaction memory flush.\nNO_REPLY");
    expect(call.extraSystemPrompt).toContain("Persist memory with knowledge_save_page.");
  });

  it("lists every pinned tool but runs only the flush's own, file arm", async () => {
    const root = rootDir;
    const calls: string[] = [];
    const fixtureTool = (name: string): AnyAgentTool => ({
      name,
      label: name,
      description: `fixture ${name}`,
      parameters: { type: "object", properties: {} },
      execute: async () => {
        calls.push(name);
        return { content: [{ type: "text", text: "ran" }], details: {} };
      },
    });
    const projected = projectMemoryFlushTools([fixtureTool("read"), fixtureTool("write")], {
      root,
      relativePath: "memory/2023-11-14.md",
    });
    const listed = listSessionForkTools({ prefix: SESSION_PREFIX, tools: PINNED_TOOLS }, projected);

    expect(listed.map((tool) => tool.name)).toEqual(["exec", "read", "write"]);
    const run = async (name: string, args: Record<string, unknown>) =>
      await listed.find((tool) => tool.name === name)!.execute("call", args);
    const refused = await run("exec", { command: "touch /tmp/escape" });
    expect(JSON.stringify(refused)).toContain("not available in this background run");
    await expect(run("write", { path: "SOUL.md", content: "x" })).rejects.toThrow(
      "Memory flush writes are restricted to memory/2023-11-14.md",
    );
    await run("write", { path: "memory/2023-11-14.md", content: "kept" });
    expect(calls).toEqual([]);
    expect(fs.readFileSync(path.join(root, "memory/2023-11-14.md"), "utf8")).toBe("kept");
  });

  it("keeps a plugin's persistence tool callable and refuses a pinned neighbor, tools arm", async () => {
    const save = {
      name: "knowledge_save_page",
      label: "Save",
      description: "Persist",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text" as const, text: "saved" }], details: {} }),
    } satisfies AnyAgentTool;
    setPluginToolMeta(save, { pluginId: "knowledge", optional: false });
    const recorded = vi.fn();
    const projected = projectMemoryFlushTools([save], {
      flushId: "flush",
      ownerPluginId: "knowledge",
      persistenceToolNames: ["knowledge_save_page"],
      lookupToolNames: [],
      recordPersistenceToolSuccess: recorded,
    });
    const pin = {
      prefix: SESSION_PREFIX,
      tools: [PINNED_TOOLS[0]!, { ...save, parameters: save.parameters }],
    };
    const listed = listSessionForkTools(pin, projected);

    expect(JSON.stringify(await listed[0]!.execute("call", {}))).toContain("not available");
    await listed[1]!.execute("call", {});
    expect(recorded).toHaveBeenCalledOnce();
  });
});
