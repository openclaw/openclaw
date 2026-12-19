import type { Model } from "@openclaw/llm-core";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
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
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { useCompactHooksSessionFixture } from "./compact.hooks.fixture.test-support.js";
import {
  createOpenClawCodingToolsMock,
  limitHistoryTurnsMock,
  loadCompactHooksHarness,
  resolveContextWindowInfoMock,
  resolveModelMock,
} from "./compact.hooks.harness.js";
import { createCompactHooksResolvedModel } from "./compact.hooks.metadata.test-support.js";

const sessionKey = "agent:main:recovery-footer";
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

it.each([
  [undefined, true],
  [["read"], false],
] as const)("renders the recovery footer for toolsAllow %j: %s", async (toolsAllow, footer) => {
  const { guardSessionManager } = await import("../session-tool-result-guard-wrapper.js");
  const { createAgentSession } = await import("../sessions/sdk.js");
  const { resolveEmbeddedAgentStream } = await import("./stream-resolution.js");
  const model = { ...testModel, contextWindow: 32_768, maxTokens: 1_024 };
  const manager = SessionManager.inMemory(prepared.workspaceDir);
  createOpenClawCodingToolsMock.mockReturnValueOnce(
    ["read", "sessions_search", "sessions_history"].map(createStubTool) as never,
  );
  for (let turn = 0; turn < 4; turn++) {
    await manager.appendMessageAsync(
      makeUserMessage(`Document ${turn}. ${"older context ".repeat(200)}`, turn * 2 + 1),
    );
    await manager.appendMessageAsync(createAssistant(model, "ACK"));
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 300, reserveTokens: 1_024 },
    retry: { enabled: false },
  });
  resolveContextWindowInfoMock.mockReturnValue({ tokens: model.contextWindow });
  resolveModelMock.mockImplementation(() => ({ ...createCompactHooksResolvedModel(), model }));
  limitHistoryTurnsMock.mockImplementation((messages) => messages);
  vi.mocked(guardSessionManager).mockReturnValue(manager);
  vi.mocked(createAgentSession).mockImplementation(
    ({ model: activeModel, customTools, callableToolNames }) =>
      createTestSession({
        model: activeModel,
        customTools,
        callableToolNames,
        sessionManager: manager,
        settingsManager,
      }),
  );
  vi.mocked(resolveEmbeddedAgentStream).mockReturnValue({
    streamFn: vi.fn((activeModel: Model) =>
      createAssistantResultStream(createAssistant(activeModel, checkpointText())),
    ),
    strategy: "session-custom",
  });

  const result = await compact({
    agentId: "main",
    sessionId: prepared.sessionId,
    sessionKey,
    sessionFile: sessionKey,
    sessionTarget: { agentId: "main", sessionId: prepared.sessionId, sessionKey, storePath },
    workspaceDir: prepared.workspaceDir,
    config: {},
    provider: model.provider,
    model: model.id,
    trigger: "manual",
    force: true,
    ...(toolsAllow ? { toolsAllow: [...toolsAllow] } : {}),
  });

  expect(result, result.reason).toMatchObject({ ok: true, compacted: true });
  const [summary] = manager.buildSessionContext().messages;
  expect(summary).toMatchObject({ role: "compactionSummary" });
  expect(JSON.stringify(summary).includes("use the `sessions_search` tool")).toBe(footer);
});
