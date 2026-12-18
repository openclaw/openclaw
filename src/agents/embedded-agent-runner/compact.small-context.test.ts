import type { Context, Model } from "@openclaw/llm-core";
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

it.each(["current", "primary", "routed", "absent", "unsupported", "disabled"] as const)(
  "compacts with %s schemas and no deferred registry",
  async (checkpoint) => {
    const disableTools = checkpoint === "disabled";
    const supportsTools = checkpoint !== "unsupported";
    const { guardSessionManager } = await import("../session-tool-result-guard-wrapper.js");
    const { createAgentSession } = await import("../sessions/sdk.js");
    const { resolveEmbeddedAgentStream } = await import("./stream-resolution.js");
    const model = {
      ...testModel,
      contextWindow: 32_768,
      maxTokens: 1_024,
    };
    const manager = SessionManager.inMemory(prepared.workspaceDir);
    const sent = { name: "tool_search", description: "Search deferred tools.", parameters: {} };
    if (checkpoint !== "absent") {
      const { buildSystemPromptRouteKey } = await import("./session-prompt-state.js");
      const routeKey =
        checkpoint === "current"
          ? undefined
          : buildSystemPromptRouteKey({
              provider: model.provider,
              model: checkpoint === "primary" ? "failed-primary" : model.id,
              api: model.api,
              baseUrl: model.baseUrl,
            });
      await manager.appendCustomEntryAsync("openclaw.system-prompt", { routeKey, tools: [sent] });
    }
    const deferred = { ...sent, description: "d".repeat(3_000), label: "", execute: vi.fn() };
    const registry = Array.from({ length: 40 }, (_, index) => ({ ...deferred, name: `d${index}` }));
    if (supportsTools && !disableTools) {
      createOpenClawCodingToolsMock.mockReturnValueOnce([sent, ...registry] as never);
    }
    for (let turn = 0; turn < 8; turn++) {
      await manager.appendMessageAsync({
        role: "user",
        content: `Remember code word copper. Document ${turn}. ${"older context ".repeat(200)}`,
        timestamp: turn * 2 + 1,
      });
      await manager.appendMessageAsync(createAssistant(model, [{ type: "text", text: "ACK" }]));
    }
    const recovery = checkpoint === "primary" || checkpoint === "routed" || disableTools;
    if (recovery) {
      await manager.appendMessageAsync({
        role: "user",
        content: "Keep this pending request.",
        timestamp: Date.now(),
      });
    }
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false, keepRecentTokens: 300, reserveTokens: 1_024 },
      retry: { enabled: false },
    });
    resolveContextWindowInfoMock.mockReturnValue({ tokens: model.contextWindow });
    resolveModelMock.mockImplementation(() => ({
      ...createCompactHooksResolvedModel(model.provider, model.id),
      model: supportsTools ? model : { ...model, compat: { supportsTools } },
    }));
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
    const summary = "The code word is copper. Eight source documents were acknowledged.";
    const summaryStream = vi.fn((activeModel: Model, _context: Context) =>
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
      config: {},
      provider: model.provider,
      model: model.id,
      disableTools,
      trigger: recovery ? "overflow" : "manual",
      force: true,
      tokenBudget: 512,
    });

    expect(result, result.reason).toMatchObject({ ok: true, compacted: true });
    expect(summaryStream.mock.calls[0]?.[1]?.tools?.map((tool) => tool.name) ?? []).toEqual(
      checkpoint === "current" || checkpoint === "routed" || disableTools ? [sent.name] : [],
    );
    if (disableTools) {
      expect(vi.mocked(createAgentSession).mock.calls[0]?.[0]?.callableToolNames).toEqual(
        new Set(),
      );
    }
    if (!supportsTools || disableTools) {
      expect(createOpenClawCodingToolsMock).not.toHaveBeenCalled();
    }
    expect(manager.buildSessionContext().messages[0]).toMatchObject({
      role: "compactionSummary",
      summary: expect.stringContaining(summary),
    });
  },
);
