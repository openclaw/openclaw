import { expectDefined } from "@openclaw/normalization-core";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "../sessions/agent-session-loop-resource-loader.test-support.js";
import { SessionManager } from "../sessions/session-manager.js";
import { SettingsManager } from "../sessions/settings-manager.js";
import { mockCallArg } from "./compact.hooks.assertions.test-support.js";
import {
  applyExtraParamsToAgentMock,
  hookRunner,
  limitHistoryTurnsMock,
  resolveEffectiveCompactionModeMock,
  sessionAutomaticCompactionMock,
  sessionManualCompactionMock,
} from "./compact.hooks.harness.js";

type Compact = typeof import("./compact.js").compactEmbeddedAgentSessionDirect;

export function registerCompactionSafeguardTests({
  compactEmbeddedAgentSessionDirect,
  wrappedCompactionArgs,
  getWorkspaceDir,
}: {
  compactEmbeddedAgentSessionDirect: Compact;
  wrappedCompactionArgs: (overrides?: Record<string, unknown>) => Parameters<Compact>[0];
  getWorkspaceDir: () => string;
}) {
  const compact = (overrides?: Record<string, unknown>) =>
    compactEmbeddedAgentSessionDirect(wrappedCompactionArgs(overrides));
  it.each([
    [undefined, "background"],
    ["normal", "normal"],
    ["foreground", "foreground"],
  ] as const)(
    "carries pending input and %s urgency into safeguard recovery",
    async (modelCallUrgency, expectedUrgency) => {
      const { attachCompactionAccountingRecorder } =
        await import("./run/compaction-accounting-bridge.js");
      const runtime = {};
      attachCompactionAccountingRecorder(runtime, {
        pendingRequestState: "unresolved",
      });
      resolveEffectiveCompactionModeMock.mockReturnValue("safeguard");

      const compactionParams = wrappedCompactionArgs({
        trigger: "budget",
        modelCallUrgency,
        contextEngineRuntimeContext: runtime,
      });
      const result = await compactEmbeddedAgentSessionDirect(compactionParams);

      expect(result).toMatchObject({ ok: true, compacted: true });
      expect(mockCallArg(applyExtraParamsToAgentMock, 0, 11)).toMatchObject({
        modelCallUrgency: expectedUrgency,
      });
      expect(sessionAutomaticCompactionMock).toHaveBeenCalledWith(
        compactionParams.customInstructions,
        "unresolved",
        "none",
      );
      expect(sessionManualCompactionMock).not.toHaveBeenCalled();
    },
  );

  describe("safeguard failure provenance", () => {
    registerAgentSessionLoopTestLifecycle();
    const originalHistoryLimit = expectDefined(
      limitHistoryTurnsMock.getMockImplementation(),
      "history-limit fixture implementation",
    );

    afterEach(() => {
      limitHistoryTurnsMock.mockImplementation(originalHistoryLimit);
    });

    async function bindSession(sessionManager: SessionManager, stream: StreamFn) {
      const { createAgentSession } = await import("../sessions/sdk.js");
      const { guardSessionManager } = await import("../session-tool-result-guard-wrapper.js");
      vi.mocked(guardSessionManager).mockReturnValue(sessionManager);
      limitHistoryTurnsMock.mockImplementation((messages) => messages);
      const { resolveEmbeddedAgentStream } = await import("./stream-resolution.js");
      vi.mocked(resolveEmbeddedAgentStream).mockReturnValue({
        streamFn: stream,
        strategy: "session-custom",
      });
      vi.mocked(createAgentSession).mockImplementation(async ({ model }) =>
        createTestSession({
          model: { ...testModel, ...expectDefined(model, "prepared compaction model") },
          sessionManager,
          settingsManager: SettingsManager.inMemory({
            compaction: { keepRecentTokens: 20_000 },
            retry: { enabled: false },
          }),
          resourceLoader: await createResourceLoader(undefined, {
            cwd: getWorkspaceDir(),
            agentDir: getWorkspaceDir(),
          }),
        }),
      );
    }

    it("returns a structured automatic retention skip without reporting compaction failure", async () => {
      const { isBenignCompactionSkipResult } = await import("./compact-reasons.js");
      const { attachCompactionAccountingRecorder } =
        await import("./run/compaction-accounting-bridge.js");
      const sessionManager = SessionManager.inMemory(getWorkspaceDir());
      sessionManager.appendMessage({ role: "user", content: "a".repeat(46_191), timestamp: 1 });
      const assistant = createAssistant(testModel, [{ type: "text", text: "ACK" }]);
      sessionManager.appendMessage({
        ...assistant,
        usage: { ...assistant.usage, input: 19_140, output: 2, totalTokens: 19_142 },
      });
      const pendingUserEntryId = sessionManager.appendMessage({
        role: "user",
        content: "b".repeat(52_602),
        timestamp: 3,
      });
      const runtime = {};
      attachCompactionAccountingRecorder(runtime, { pendingUserEntryId });
      const conversation = () =>
        sessionManager.getBranch().filter((entry) => entry.type === "message");
      const before = structuredClone(conversation());
      const stream = vi.fn<StreamFn>();
      await bindSession(sessionManager, stream);
      const result = await compact({ trigger: "budget", contextEngineRuntimeContext: runtime });
      expect(result).toMatchObject({
        ok: true,
        compacted: false,
        reason: "Nothing to compact (session too small)",
      });
      expect(isBenignCompactionSkipResult(result)).toBe(true);
      expect(conversation()).toEqual(before);
      expect(
        sessionManager.getBranch().filter((entry) => entry.type === "compaction"),
      ).toHaveLength(0);
      expect(stream).not.toHaveBeenCalled();
      expect(hookRunner.runAfterCompaction).not.toHaveBeenCalled();
    });
  });
}
