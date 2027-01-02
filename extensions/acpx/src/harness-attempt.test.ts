import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import * as harnessRuntime from "openclaw/plugin-sdk/agent-harness-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { afterEach, expect, it, vi } from "vitest";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

afterEach(() => vi.restoreAllMocks());

it("passes the attempt host to initial ACP workspace preparation", async () => {
  vi.spyOn(harnessRuntime, "setActiveEmbeddedRun").mockReturnValue(undefined);
  vi.spyOn(harnessRuntime, "clearActiveEmbeddedRun").mockImplementation(() => {});
  vi.spyOn(SessionManager, "openModelContextAsync").mockResolvedValue(SessionManager.inMemory());
  // Stop at the workspace boundary: provider execution and transcript writes are separate contracts.
  const stop = new Error("workspace boundary reached");
  const prepare = vi.spyOn(harnessRuntime, "prepareAgentWorkspaceContext").mockRejectedValue(stop);
  const input = {
    agentId: "main",
    sessionKey: "agent:main:acp-test",
    sessionId: "acp-test",
    runId: "acp-bootstrap",
    workspaceDir: "/synthetic/workspace",
    modelId: "test-model",
    timeoutMs: 30_000,
    hostCapabilities: { assertActive: () => {} },
    userTurnTranscriptRecorder: {
      persistApproved: async () => {},
      getAdmissionReceipt: () => ({ entryId: "user-1" }),
      isBlocked: () => false,
      hasPersisted: () => true,
    },
  } as unknown as AgentHarnessAttemptParamsV2;
  const runtime = {
    ensureSession: async () => ({}),
    getStatus: async () => ({ models: { currentModelId: "test-model" } }),
  } as unknown as CompleteAcpRuntime;
  const result = await runAcpHarnessAttempt({
    input,
    runtime,
    agent: "antigravity",
    harnessId: "acpx",
    label: "ACP",
    command: [],
    generationSignal: new AbortController().signal,
  });
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: "full",
      workspaceDir: input.workspaceDir,
      hostCapabilities: input.hostCapabilities,
      sessionKey: input.sessionKey,
      sessionId: input.sessionId,
    }),
  );
  expect(result.terminal).toMatchObject({ kind: "failed", error: stop });
});
