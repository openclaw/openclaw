import "../test-utils/prepare-compiled-subprocesses.js";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { completionConfig } from "../agents/bash-tools.lifecycle.test-support.js";
import { buildPreparedCliRunContext } from "../agents/cli-runner.test-helpers.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { buildSystemPromptReport } from "../agents/system-prompt-report.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { startEmbeddedTurn } from "../auto-reply/reply/session-event.test-support.js";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { cronTestDeps } from "../cron/service.fixture-builders.test-support.js";
import { CronService } from "../cron/service.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import { captureSessionGeneration } from "../sessions/session-notice.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "./agent-runtime-approval-authority.js";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { cronWakeHandler } from "./server-methods/cron-wake.js";
import {
  installRequesterCronAuthorityTestHooks,
  SESSION,
  SESSION_ID,
  stateDir,
} from "./server-methods/requester-cron-authority.test-support.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";

// mock-isolation: Run the real wake RPC, admission and CLI settlement; replace runner and CLI I/O.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);
installRequesterCronAuthorityTestHooks();

const WAKE = "Async task finished: build OK (exit 0). Nothing needs doing.";

it("lets the agent stay silent after an operator wake (`openclaw system event --mode now`)", async () => {
  const config = completionConfig(stateDir);
  setRuntimeConfigSnapshot(config);
  // The resolver reads the context lazily, after it exists.
  const adapter = createGatewayCronTargetResolver(process.env, { warn: vi.fn() }, () => context);
  const cron = new CronService(
    cronTestDeps({
      storePath: path.join(stateDir, "cron", "wake-jobs.json"),
      ...adapter,
      resolveSessionEventTarget: adapter.resolveCronTarget,
    }),
  );
  const context = createDirectChatContext({
    cron,
    cronStorePath: path.join(stateDir, "cron", "wake-jobs.json"),
    getRuntimeConfig: () => config,
    validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
    getGatewayMethodRegistry: () => createRequestGatewayMethodRegistry(),
    trackExecution: trackAsyncWork,
  });
  const { runPreparedCliAgent } = await import("../agents/cli-runner.js");
  const execution = await import("../agents/cli-runner/execute.runtime.js");
  // The wake prompt offers NO_REPLY and the agent has nothing to add.
  using output = vi
    .spyOn(execution, "executePreparedCliRun")
    .mockResolvedValue({ text: "NO_REPLY", rawText: "NO_REPLY" });
  runEmbeddedAgentMock.mockReset().mockImplementation(async (params) => {
    await startEmbeddedTurn(params, "operator wake turn");
    const run = buildPreparedCliRunContext({
      workspaceDir: stateDir,
      sessionKey: params.sessionKey,
      runId: params.runId,
      backend: { sessionMode: "none" },
    });
    run.params = {
      ...run.params,
      inputProvenance: params.inputProvenance,
      terminalReplyExpectation: params.terminalReplyExpectation,
    };
    run.systemPromptReport = buildSystemPromptReport({
      source: "run",
      generatedAt: Date.now(),
      systemPrompt: run.systemPrompt,
      workspaceDir: stateDir,
      bootstrapMaxChars: 20_000,
      injectedWorkspaceFiles: [],
      skillsPrompt: "",
      tools: [],
    });
    return runPreparedCliAgent(run);
  });
  const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  try {
    const params = { mode: "now", text: WAKE, sessionKey: SESSION };
    const respond = vi.fn();
    await cronWakeHandler({
      req: { type: "req", id: "wake", method: "wake", params },
      params,
      respond,
      context,
      client: null,
      isWebchatConnect: () => false,
    } as unknown as GatewayRequestHandlerOptions);
    expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
    const receipt = expectDefined(handoff.mock.results[0]?.value, "wake receipt");
    const settled = await receipt.settled;
    expect(settled.error).toBeUndefined();
    expect(settled.status).toBe("completed");
    // One model call: silence settles the wake; it is not an empty_response that runs fallbacks.
    expect(output).toHaveBeenCalledTimes(1);
  } finally {
    handoff.mockRestore();
  }
  const generation = await captureSessionGeneration({
    config: getRuntimeConfigSnapshot()!,
    agentId: "main",
    sessionKey: SESSION,
  });
  const entries = await readVisibleSessionTranscriptMessageEntries({
    agentId: "main",
    sessionKey: SESSION,
    sessionId: generation?.sessionId ?? SESSION_ID,
    ...(generation ? { storePath: generation.storePath } : {}),
  });
  // No "empty reply" failure notice is added to the chat.
  const shown = JSON.stringify(projectChatDisplayMessages(entries.map((entry) => entry.message)));
  expect(shown).not.toContain("empty reply");
});
