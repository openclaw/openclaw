import type { Model } from "@openclaw/llm-core";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { checkpointText } from "../sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { SettingsManager } from "../sessions/settings-manager.js";
import { useCompactHooksSessionFixture } from "./compact.hooks.fixture.test-support.js";
import {
  createOpenClawCodingToolsMock,
  limitHistoryTurnsMock,
  loadCompactHooksHarness,
  resolveContextWindowInfoMock,
  resolveModelMock,
} from "./compact.hooks.harness.js";
import { createCompactHooksResolvedModel } from "./compact.hooks.metadata.test-support.js";

const sessionKey = "agent:main:small-window";
const pendingRequest = "What was the code word?";
const fixture = useCompactHooksSessionFixture(sessionKey);
let compact: Awaited<
  ReturnType<typeof loadCompactHooksHarness>
>["compactEmbeddedAgentSessionDirect"];
let storePath: string;
let prepared: Awaited<ReturnType<typeof fixture.prepareSession>>;
registerAgentSessionLoopTestLifecycle();

beforeAll(async () => {
  compact = (await loadCompactHooksHarness()).compactEmbeddedAgentSessionDirect;
  storePath = await fixture.prepare();
});
beforeEach(async () => {
  prepared = await fixture.prepareSession();
});

async function compactWithSentTools(trigger: "manual" | "overflow", disableAutomatic = false) {
  const { guardSessionManager } = await import("../session-tool-result-guard-wrapper.js");
  const { createAgentSession } = await import("../sessions/sdk.js");
  const { resolveEmbeddedAgentStream } = await import("./stream-resolution.js");
  const model = { ...testModel, contextWindow: 32_768, maxTokens: 1_024 };
  const manager = SessionManager.inMemory(prepared.workspaceDir);
  const sent = { name: "tool_search", description: "Search deferred tools.", parameters: {} };
  await manager.appendCustomEntryAsync("openclaw.system-prompt", { tools: [sent] });
  const deferred = { ...sent, description: "d".repeat(3_000), label: "", execute: vi.fn() };
  const registry = Array.from({ length: 40 }, (_, index) => ({ ...deferred, name: `d${index}` }));
  createOpenClawCodingToolsMock.mockReturnValueOnce([sent, ...registry] as never);
  for (let turn = 0; turn < 8; turn++) {
    await manager.appendMessageAsync({
      role: "user",
      content: `Remember code word copper. Document ${turn}. ${"older context ".repeat(200)}`,
      timestamp: turn * 2 + 1,
    });
    await manager.appendMessageAsync(createAssistant(model, [{ type: "text", text: "ACK" }]));
  }
  if (trigger === "overflow") {
    await manager.appendMessageAsync({
      role: "user",
      content: pendingRequest,
      timestamp: Date.now(),
    });
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 300, reserveTokens: 1_024 },
    retry: { enabled: false },
  });
  resolveContextWindowInfoMock.mockReturnValue({ tokens: model.contextWindow });
  resolveModelMock.mockImplementation(() => ({ ...createCompactHooksResolvedModel(), model }));
  limitHistoryTurnsMock.mockImplementation((messages) => messages);
  vi.mocked(guardSessionManager).mockReturnValue(manager);
  vi.mocked(createAgentSession).mockImplementation(({ model: activeModel, customTools }) =>
    createTestSession({
      model: activeModel,
      customTools,
      sessionManager: manager,
      settingsManager,
    }),
  );
  const summary = "The code word is copper. Eight source documents were acknowledged.";
  const summaryStream = vi.fn((activeModel: Model) =>
    createAssistantResultStream(
      createAssistant(activeModel, [{ type: "text", text: checkpointText({ Goal: summary }) }]),
    ),
  );
  vi.mocked(resolveEmbeddedAgentStream).mockReturnValue({
    streamFn: summaryStream,
    strategy: "session-custom",
  });

  const result = await compact({
    agentId: "main",
    sessionId: prepared.sessionId,
    sessionKey,
    sessionFile: sessionKey,
    sessionTarget: { agentId: "main", sessionId: prepared.sessionId, sessionKey, storePath },
    workspaceDir: prepared.workspaceDir,
    config: disableAutomatic ? { agents: { defaults: { compaction: { enabled: false } } } } : {},
    provider: model.provider,
    model: model.id,
    trigger,
    force: trigger === "manual",
    tokenBudget: 512,
  });

  expect(result, result.reason).toMatchObject({ ok: true, compacted: true });
  expect(summaryStream).toHaveBeenCalledOnce();
  expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
  const { messages } = manager.buildSessionContext();
  expect(messages[0]).toMatchObject({
    role: "compactionSummary",
    summary: expect.stringContaining(summary),
  });
  return { details: result.result?.details, messages };
}

it("compacts with the model window beside the sent tools, not the deferred registry", async () => {
  await compactWithSentTools("manual");
});

it("allows a manual checkpoint with automatic compaction off", async () => {
  await compactWithSentTools("manual", true);
});

it("keeps the pending request once on overflow with automatic compaction off", async () => {
  const { details, messages } = await compactWithSentTools("overflow", true);
  expect(details).toMatchObject({ latestUnresolvedUserRequest: pendingRequest });
  expect(
    messages.filter((message) => message.role === "user" && message.content === pendingRequest),
  ).toHaveLength(1);
});
