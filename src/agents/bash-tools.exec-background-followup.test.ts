import "../test-utils/prepare-compiled-subprocesses.js";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core/expect";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
  type MockInstance,
} from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { spyOnScaledBackoffSleep } from "../../test/helpers/backoff-sleep.js";
import { withinTest } from "../../test/helpers/promise.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import * as replyRoutes from "../auto-reply/reply/route-reply.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { drainFormattedSystemEvents } from "../auto-reply/reply/session-system-events.js";
import { attachWaitingStatusProgressContinuation } from "../auto-reply/reply/waiting-status.js";
import * as loadedChannels from "../channels/plugins/registry-loaded.js";
import type { ProgressContinuationDraft } from "../channels/progress-continuation.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntry,
  readSessionTranscriptMessageEvents,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import * as sessionReads from "../config/sessions/session-entry-read-runtime.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { removeCronRunContinuationSessionIfIdle } from "../cron/run-continuation-cleanup.js";
import * as gatewayRpc from "../gateway/call.js";
import { registerPluginSubagentRunFromGateway } from "../gateway/server-methods/agent-subagent-registration.js";
import { createContext } from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import {
  setCurrentExecRequestUnansweredUserReply,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  peekSystemEventEntries,
  resetSystemEventsForTest,
  type SystemEvent,
} from "../infra/system-events.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import type { OpenClawPluginDefinition } from "../plugins/plugin-definition.types.js";
import {
  getInProcessGatewayRequestContext,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import type { OpenClawPluginToolFactory } from "../plugins/tool-types.js";
import { chatRef } from "../sessions/chat-ref.js";
import * as owedResults from "../sessions/owed.js";
import { noteReplyOperationSteeredUserInput } from "../sessions/reply-operation-steered-input.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import * as wakeOwner from "../sessions/wake.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import {
  createOperationalRunInstanceRef,
  readAdmittedRunOperatorAuthority,
} from "./admitted-run-context.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import {
  getFinishedSession,
  getSession,
  openExecYieldResume,
  retireExecYieldWake,
  waitForExecScope,
} from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { awaitExecsForYield, listYieldAwaitableExecs } from "./bash-tools.exec-notify.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import {
  admitModelTurn,
  completionConfig,
  expectCompleted,
  fullGatewayExec,
  nodeCommand,
  runningSession,
} from "./bash-tools.lifecycle.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";
import type { RunEmbeddedAgentParams } from "./embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "./embedded-agent.js";
import { adoptExecProgressDraft, joinExecWakeProgress } from "./exec-progress-draft.js";
import { FailoverError } from "./failover-error.js";
import { createRequesterYieldCallback } from "./openclaw-tools.requester-yield.js";
import {
  preparePluginToolExecutionCapabilities,
  type PluginToolExecutionCapabilities,
} from "./plugin-tool-execution.js";
import { createSubagentRunRecord } from "./subagent-test-fixtures.test-helpers.js";
import { SessionFollowupCompletion } from "./subagents/completion/session-followup-completion.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import {
  getSubagentRunByChildSessionKey,
  resetSubagentRegistryForTests,
} from "./subagents/registry/subagent-registry.test-helpers.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { runWithAgentWorkspaceReadiness } from "./workspace-readiness.js";

// mock-isolation: Keep model inference outside the real process and session-event ownership fixture.
vi.mock("./embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const childOwner = vi.hoisted(() => ({
  adopt: vi.fn((_spawns: readonly unknown[], _draft: ProgressContinuationDraft) => true),
}));
// mock-isolation: The child side of a shared card is a second holder here; its registry has its own tests.
vi.mock("./subagents/registry/subagent-progress-draft.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagents/registry/subagent-progress-draft.js")>()),
  adoptSubagentProgressDraft: childOwner.adopt,
}));
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

let reviewFactory: OpenClawPluginToolFactory<2>;
let state: OpenClawTestState;
let config: OpenClawConfig;
const receipts: sessionEvents.SessionEventReceipt[] = [];
const cronInvocation = () => new Map([["nightly", { nextCheckEnabled: false }]]);
const enqueue = sessionEvents.enqueueSessionEventForHost;
const WAKE_WAIT = { timeout: 5_000 };

beforeAll(async () => {
  const { default: autoreview } = await loadBundledPluginFacade<{
    default: OpenClawPluginDefinition;
  }>({ pluginId: "autoreview", artifactBasename: "index.js" });
  autoreview.register!(
    createTestPluginApi({
      registerTool(tool) {
        if (typeof tool === "object" && "contextVersion" in tool) {
          reviewFactory = tool;
        }
      },
    }),
  );
  state = await createOpenClawTestState({
    label: "exec-followup",
    prepareProfileCatalog: true,
    env: { OPENCLAW_TEST_FAST: "0" },
  });
  config = completionConfig(state.workspaceDir);
  const models = expectDefined(config.agents?.defaults?.models, "completion fixture models");
  models["mock-openai/admin-only"] = { agentRuntime: { id: "openclaw" } };
  await state.writeConfig(config);
  openOpenClawStateDatabase();
});

let owedWakes: MockInstance<typeof wakeOwner.wakeForOwed>;
let backoffSleep: ReturnType<typeof spyOnScaledBackoffSleep> | undefined;
beforeEach(() => {
  backoffSleep = spyOnScaledBackoffSleep();
  owedWakes = vi.spyOn(wakeOwner, "wakeForOwed");
  setRuntimeConfigSnapshot(config);
  model.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
    await admitModelTurn(params);
    return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
  });
  vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation((text, options) => {
    const receipt = enqueue(text, options);
    receipts.push(receipt);
    return receipt;
  });
});

afterEach(async () => {
  // A wake starts a moment after its command exits; it must not reach the next test.
  const waiting = owedWakes.mock.results.map(({ value }) => value);
  waiting.forEach((wake) => wake.withdraw());
  for (const receipt of receipts) {
    receipt.cancel();
  }
  await Promise.all(waiting.map((wake) => wake.settled));
  await Promise.all(receipts.map((receipt) => receipt.settled));
  receipts.length = 0;
  checkedReceipts = 0;
  vi.restoreAllMocks();
  resetProcessRegistryForTests();
  resetSystemEventsForTest();
});

afterAll(() => state?.cleanup());

async function seedOrigin(sessionKey: string, spawnedBy?: string, verboseLevel?: "on") {
  await replaceSessionEntry(
    { agentId: "main", sessionKey },
    {
      sessionId: sessionKey.replaceAll(":", "-"),
      lifecycleRevision: "original",
      updatedAt: Date.now(),
      sessionStartedAt: Date.now(),
      permissionMode: "full",
      ...(spawnedBy ? { spawnedBy, spawnDepth: 1 } : {}),
      ...(verboseLevel ? { verboseLevel } : {}),
    },
  );
}

let checkedReceipts = 0;

async function completion(signal: AbortSignal) {
  await vi.waitFor(() => expect(receipts.length).toBeGreaterThan(checkedReceipts), WAKE_WAIT);
  checkedReceipts = receipts.length;
  const receipt = expectDefined(receipts.at(-1), "ordinary completion receipt");
  expect(await withinTest(receipt.accepted, signal)).toEqual({ ok: true });
  const outcome = await withinTest(receipt.settled, signal);
  expect(outcome, outcome.error).toMatchObject({
    status: "completed",
    executionStarted: true,
  });
  return outcome;
}

function backgroundExec(sessionKey: string, overrides: ExecToolDefaults = {}) {
  const tool = createExecTool({
    config,
    ...fullGatewayExec,
    sessionKey,
    scopeKey: sessionKey,
    notifyOnExit: true,
    allowBackground: true,
    ...overrides,
  });
  return (callId: string, script: string) =>
    tool.execute(callId, {
      command: nodeCommand(script),
      background: true,
    });
}

test.each([
  { label: "explicit background", args: { background: true } },
  { label: "elapsed yield window", args: { yieldMs: 10 } },
  { label: "disabled timeout", args: { background: true, timeoutSeconds: 0 } },
])("provides a usable structured follow-up route after $label", async ({ label, args }) => {
  const directory = await fs.realpath(
    await fs.mkdtemp(path.join(state.workspaceDir, "exec-followup-")),
  );
  const releasePath = path.join(directory, "release");
  const scopeKey = `agent:main:followup-${label}`;
  const exec = createExecTool({
    config,
    ...fullGatewayExec,
    allowBackground: true,
    notifyOnExit: false,
    timeoutSec: 5,
    scopeKey,
  });
  const processTool = createProcessTool({ scopeKey });
  const command = nodeCommand(
    `const fs = require("node:fs"); const release = ${JSON.stringify(releasePath)};
     const finish = () => { if (fs.existsSync(release)) { watcher.close(); process.stdout.write("FOLLOWUP_COMPLETE"); } };
     const watcher = fs.watch(${JSON.stringify(directory)}, finish); finish();`,
  );
  try {
    const requestedAt = Date.now();
    const started = await exec.execute("followup-start", { command, ...args });
    expect(started.details.status).toBe("running");
    if (started.details.status !== "running") {
      throw new Error("Expected a background process handle");
    }
    const deadlineAtMs = started.details.deadlineAtMs;
    if (args.timeoutSeconds === 0) {
      expect(deadlineAtMs).toBeUndefined();
      expect(started.content).not.toContainEqual({
        type: "text",
        text: expect.stringContaining("times out in"),
      });
    } else {
      if (deadlineAtMs === undefined) {
        throw new Error("Expected the actual process timeout deadline");
      }
      expect(deadlineAtMs).toBeGreaterThanOrEqual(requestedAt + 4_999);
      expect(deadlineAtMs).toBeLessThanOrEqual(Date.now() + 5_001);
      expect(started.content).toContainEqual({
        type: "text",
        text: expect.stringMatching(/\), times out in [1-5]s\. /),
      });
    }
    expect(started.details).toMatchObject({ followUp: expect.stringContaining("Use process") });
    const followUp = started.details.followUp;
    expect(followUp).toContain("poll");
    if (!followUp) {
      throw new Error("Expected a structured follow-up route");
    }
    expect(started.content).toContainEqual({
      type: "text",
      text: expect.stringContaining(followUp),
    });

    await fs.writeFile(releasePath, "release");
    await waitForExecScope(scopeKey);
    const completed = await processTool.execute("followup-poll", {
      action: "poll",
      sessionId: started.details.sessionId,
    });
    expect(completed.details).toMatchObject({
      status: "completed",
      sessionId: started.details.sessionId,
      aggregated: "FOLLOWUP_COMPLETE",
    });
  } finally {
    await fs.writeFile(releasePath, "release");
    await waitForExecScope(scopeKey);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("does not advertise detached continuation when process is unavailable", async () => {
  const exec = createExecTool({
    ...fullGatewayExec,
    processToolAvailabilityRef: { value: false },
    notifyOnExit: false,
  });
  const result = await exec.execute("followup-foreground", {
    command: nodeCommand('process.stdout.write("FOREGROUND_COMPLETE")'),
    background: true,
  });
  expect(result.details).toMatchObject({ status: "completed", aggregated: "FOREGROUND_COMPLETE" });
  expect(result.details).not.toHaveProperty("followUp");
});

test.for(["ordinary", "live cron", "queued cron", "ended cron", "cron ended during admission"])(
  "keeps exec completion bound to its origin: %s",
  async (scenario, { signal }) => {
    const cron = scenario !== "ordinary";
    const sessionKey = cron
      ? `agent:main:cron:nightly:run:${scenario.replaceAll(" ", "-")}`
      : "agent:main:main";
    const sessionId = sessionKey.replaceAll(":", "-");
    const exact = { agentId: "main", sessionKey };
    const base = { agentId: "main", sessionKey: "agent:main:cron:nightly" };
    const removed = createDeferredCore();
    let unsubscribe = () => {};
    if (scenario === "queued cron") {
      await replaceSessionEntry(base, { sessionId, updatedAt: Date.now() });
      unsubscribe = sessionChanges.subscribeFacts((change) => {
        if (
          "sessionKey" in change &&
          change.sessionKey === sessionKey &&
          change.facts?.kind === "removed"
        ) {
          removed.resolve();
        }
      });
    }
    await seedOrigin(sessionKey);
    const claim = claimAgentRunContext(
      "cron-run-followup",
      {
        sessionKey,
        sessionId,
        agentId: "main",
        ...(cron ? { cronRunsByJobId: cronInvocation() } : {}),
      },
      { trackOwner: true },
    );
    const release = () => releaseAgentRunContext("cron-run-followup", claim);
    const gateway = createContext([], () => config);
    let resumedGateway: typeof gateway | undefined;
    vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation((text, options) => {
      expect(options.sessionKey).toBe(sessionKey);
      resumedGateway = getInProcessGatewayRequestContext();
      if (scenario === "ended cron") {
        release();
      }
      const receipt = enqueue(text, options);
      receipts.push(receipt);
      if (scenario === "cron ended during admission") {
        release();
      }
      return receipt;
    });
    const exec = backgroundExec(sessionKey, { agentId: "main" });
    try {
      const start = async () => {
        const started = await withGatewayToolCallerIdentity(
          { agentId: "main", sessionKey, gatewayContextResolver: () => gateway },
          () => exec("cron-followup", 'process.stdout.write("CRON_EXEC_DONE")'),
        );
        const { sessionId: processSessionId, followUp } = runningSession(started.details);
        await withinTest(waitForExecScope(sessionKey), signal);
        if (cron) {
          expect(followUp).toContain("collect it before ending the turn");
          expect(followUp).not.toContain("end this turn now");
        }
        if (scenario === "queued cron") {
          const receipt = expectDefined(receipts[0], "queued cron completion receipt");
          expect(await withinTest(receipt.accepted, signal)).toEqual({ ok: true });
          expect(model).not.toHaveBeenCalled();
          expect(
            readSessionTranscriptMessageEvents({ agentId: "main", sessionKey, sessionId }),
          ).toEqual([]);
          await upsertSessionEntryCore(exact, {
            cronRunContinuation: {
              lifecycleRevision: "original",
              phase: "ready",
              basePersisted: true,
            },
          });
          await removeCronRunContinuationSessionIfIdle(sessionKey);
          expect(loadSessionEntry(exact)?.sessionId).toBe(sessionId);
          release();
        }
        return processSessionId;
      };
      const processSessionId =
        scenario === "queued cron"
          ? await withSessionTurn(
              {
                sessionKey,
                sessionId,
                agentId: "main",
                storePath: resolveSessionStorePathCore(config.session?.store, { agentId: "main" }),
              },
              start,
            )
          : await start();
      if (scenario.includes("ended")) {
        if (scenario === "cron ended during admission") {
          expect(receipts).toHaveLength(1);
          const receipt = expectDefined(receipts[0], "cron completion receipt");
          expect(await withinTest(receipt.settled, signal)).toMatchObject({
            status: "failed",
            executionStarted: false,
            error: expect.stringContaining("cron run has ended"),
          });
        } else {
          expect(receipts).toHaveLength(0);
        }
        expect(model).not.toHaveBeenCalled();
        // The run has no later turn, so its saved result must not stay queued.
        await vi.waitFor(async () =>
          expect((await listSessionPendingInputs({ ...exact, sessionId })).items).toMatchObject([
            { state: "cancelled", endCause: "failed" },
          ]),
        );
      } else {
        await completion(signal);
        expect(receipts).toHaveLength(1);
        expect(model).toHaveBeenCalledOnce();
        const [params] = expectDefined(model.mock.calls[0], "completion turn");
        expect(params.sessionKey).toBe(sessionKey);
        expect(resumedGateway).toBe(gateway);
        if (scenario === "queued cron") {
          await withinTest(removed.promise, signal);
          expect(loadSessionEntry(exact)).toBeUndefined();
          expect(loadSessionEntry(base)?.sessionId).toBe(sessionId);
          expect(readSessionTranscriptMessageEvents({ ...base, sessionId })).toMatchObject([
            { event: { type: "message", message: { role: "user" } } },
          ]);
          expect(params.prompt).toContain("CRON_EXEC_DONE");
        }
      }
      const result = await createProcessTool({ scopeKey: sessionKey }).execute("collect", {
        action: "log",
        sessionId: processSessionId,
      });
      expect(result.content).toContainEqual({
        type: "text",
        text: "CRON_EXEC_DONE\n\nProcess exited with code 0.",
      });
    } finally {
      unsubscribe();
      release();
    }
  },
);

test("wakes the session after the turn that started the exec retired its workspace gate", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:retired-workspace-gate";
  const sessionId = sessionKey.replaceAll(":", "-");
  await seedOrigin(sessionKey);
  const claim = claimAgentRunContext(
    "retired-gate-run",
    { sessionKey, sessionId, agentId: "main" },
    { trackOwner: true },
  );
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "retired-gate-")));
  const releasePath = path.join(directory, "release");
  let retired = false;
  const exec = backgroundExec(sessionKey, { agentId: "main" });
  try {
    await runWithAgentWorkspaceReadiness(
      {
        sessionKey,
        isReady: () => true,
        waitUntilReady: async () => {},
        assertCurrent: () => {
          if (retired) {
            throw new Error("Session changed while preparing its project; retry the task.");
          }
        },
      },
      () =>
        exec(
          "retired-gate",
          `const fs = require("node:fs"); const release = ${JSON.stringify(releasePath)};
           const finish = () => { if (fs.existsSync(release)) { watcher.close(); process.stdout.write("RETIRED_GATE_EXEC_RESULT"); } };
           const watcher = fs.watch(${JSON.stringify(directory)}, finish); finish();`,
        ),
    );
    retired = true;
    await fs.writeFile(releasePath, "release");
    await withinTest(waitForExecScope(sessionKey), signal);
    await completion(signal);
    expect(model).toHaveBeenCalledOnce();
    const [params] = expectDefined(model.mock.calls[0], "completion turn");
    expect(params.sessionKey).toBe(sessionKey);
    expect(params.prompt).toContain("RETIRED_GATE_EXEC_RESULT");
  } finally {
    releaseAgentRunContext("retired-gate-run", claim);
    await fs.writeFile(releasePath, "release");
    await waitForExecScope(sessionKey);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("admits every completion that arrives while its cron run is live", async ({ signal }) => {
  const sessionKey = "agent:main:cron:nightly:run:two-live";
  const sessionId = sessionKey.replaceAll(":", "-");
  await seedOrigin(sessionKey);
  const claim = claimAgentRunContext(
    "cron-run-two-live",
    { sessionKey, sessionId, agentId: "main", cronRunsByJobId: cronInvocation() },
    { trackOwner: true },
  );
  const exec = backgroundExec(sessionKey, { agentId: "main" });
  try {
    await exec("cron-two-a", 'process.stdout.write("A")');
    await exec("cron-two-b", 'process.stdout.write("B")');
    await withinTest(
      vi.waitFor(() => expect(receipts).toHaveLength(2)),
      signal,
    );
    for (const receipt of receipts) {
      expect(await withinTest(receipt.accepted, signal)).toEqual({ ok: true });
    }
  } finally {
    releaseAgentRunContext("cron-run-two-live", claim);
  }
});

test.for(["room", "read", "stop", "ended"] as const)(
  "finishes a cron command while its result waits behind a full queue: %s",
  async (scenario, { signal }) => {
    if (scenario !== "room") {
      backoffSleep?.restore();
    }
    const sessionKey = `agent:main:cron:nightly:run:full-${scenario}`;
    const sessionId = sessionKey.replaceAll(":", "-");
    const runId = `cron-run-full-${scenario}`;
    const identity = { runId, sessionKey, sessionId, agentId: "main" };
    await seedOrigin(sessionKey);
    const claim = claimAgentRunContext(
      runId,
      { sessionKey, sessionId, agentId: "main", cronRunsByJobId: cronInvocation() },
      { trackOwner: true },
    );
    const pending = () =>
      listSessionPendingInputs({ agentId: "main", sessionKey, sessionId }).then(
        ({ items }) => items,
      );
    try {
      const filler = fillWakeQueue(sessionKey);
      const started = await withExecRequestTurn({ identity }, () =>
        backgroundExec(sessionKey, identity)("cron-full", 'process.stdout.write("CRON_FULL_DONE")'),
      );
      const { sessionId: processId } = runningSession(started.details);
      const wakeAttempts = vi.mocked(sessionEvents.enqueueSessionEventForHost).mock.calls;
      await vi.waitFor(() => expect(wakeAttempts.length).toBeGreaterThan(0), WAKE_WAIT);
      await vi.waitFor(() => expect(getFinishedSession(processId)?.finalizing).toBe(false));
      expect(receipts).toHaveLength(0);
      expect(await pending()).toMatchObject([{ state: "queued" }]);

      if (scenario === "read") {
        const result = await createProcessTool({
          scopeKey: sessionKey,
          sessionKey,
          agentId: "main",
        }).execute("collect", { action: "poll", sessionId: processId });
        expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
        acknowledgeInternalToolResult(result);
      }
      if (scenario === "stop") {
        expect(captureExecRequestCancellation(identity).cancel()).toBe(true);
      }
      if (scenario === "ended") {
        releaseAgentRunContext(runId, claim);
      }
      if (scenario !== "room") {
        const endCause = scenario === "ended" ? "failed" : "user-stop";
        await vi.waitFor(
          async () => expect(await pending()).toMatchObject([{ state: "cancelled", endCause }]),
          WAKE_WAIT,
        );
      }
      const attemptsBeforeRoom = wakeAttempts.length;
      consumeSelectedSystemEventEntries(sessionKey, filler);
      if (scenario === "room") {
        await completion(signal);
        expect(model.mock.calls[0]?.[0].prompt).toContain("CRON_FULL_DONE");
      }
      // Longer than the wait between two attempts.
      await sleep(1_200);
      expect(wakeAttempts.length - attemptsBeforeRoom).toBe(scenario === "room" ? 1 : 0);
      expect(receipts).toHaveLength(scenario === "room" ? 1 : 0);
      expect(model).toHaveBeenCalledTimes(scenario === "room" ? 1 : 0);
    } finally {
      releaseAgentRunContext(runId, claim);
    }
  },
);

test.for(["channel chat", "cron run", "cron run that ends"] as const)(
  "keeps one copy of a result while its turn is refused for now: %s",
  async (scenario, { signal }) => {
    if (scenario === "cron run that ends") {
      backoffSleep?.restore();
    }
    const cron = scenario !== "channel chat";
    const name = scenario.replaceAll(" ", "-");
    const sessionKey = cron ? `agent:main:cron:nightly:run:${name}` : `agent:main:${name}`;
    const sessionId = sessionKey.replaceAll(":", "-");
    await seedOrigin(sessionKey);
    const claim = claimAgentRunContext(
      name,
      {
        sessionKey,
        sessionId,
        agentId: "main",
        ...(cron ? { cronRunsByJobId: cronInvocation() } : {}),
      },
      { trackOwner: true },
    );
    const leftovers: SystemEvent[] = [];
    vi.mocked(sessionEvents.enqueueSessionEventForHost).mockImplementation((text, options) => {
      leftovers.push(...peekSystemEventEntries(sessionKey));
      const refuse = scenario === "cron run that ends" || receipts.length < 2;
      let queued = false;
      const receipt = enqueue(text, {
        ...options,
        assertAcceptanceCurrent: () => {
          options.assertAcceptanceCurrent?.();
          if (refuse && queued) {
            throw new GatewayOperatorAccessUnavailableError();
          }
        },
      });
      queued = true;
      receipts.push(receipt);
      return receipt;
    });
    try {
      await backgroundExec(sessionKey, {
        agentId: "main",
        ...(cron ? {} : { messageProvider: "telegram", currentChannelId: "-100001" }),
      })("refused", 'process.stdout.write("REFUSED_DONE")');
      await vi.waitFor(() => expect(receipts).toHaveLength(2), WAKE_WAIT);
      expect(await expectDefined(receipts[1], "second attempt").settled).toMatchObject({
        status: "failed",
        executionStarted: false,
        retryable: true,
      });
      // What an ordinary message would pick up between two attempts.
      const nextMessage = await drainFormattedSystemEvents({
        cfg: config,
        agentId: "main",
        sessionKey,
        isMainSession: false,
        isNewSession: false,
      });
      expect(nextMessage ?? "").not.toContain("REFUSED_DONE");
      if (scenario === "cron run that ends") {
        releaseAgentRunContext(name, claim);
        await vi.waitFor(
          async () =>
            expect(
              (await listSessionPendingInputs({ agentId: "main", sessionKey, sessionId })).items,
            ).toMatchObject([{ state: "cancelled", endCause: "failed" }]),
          WAKE_WAIT,
        );
        await sleep(1_200);
        expect(model).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(receipts).toHaveLength(3), WAKE_WAIT);
        await completion(signal);
        expect(receipts).toHaveLength(3);
        expect(model).toHaveBeenCalledOnce();
        expect(model.mock.calls[0]?.[0].prompt.split("REFUSED_DONE")).toHaveLength(2);
      }
      expect(leftovers).toEqual([]);
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    } finally {
      releaseAgentRunContext(name, claim);
    }
  },
);

test.for([
  { label: "starting run", runId: "origin-run", expected: { runId: "origin-run" } },
  { label: "no run", runId: undefined, expected: {} },
])(
  "names the $label in the completion wake provenance",
  async ({ runId, expected }, { signal }) => {
    const sessionKey = `agent:main:dashboard:wake-provenance-${runId ?? "none"}`;
    await seedOrigin(sessionKey);
    const started = await backgroundExec(sessionKey, { agentId: "main", runId })(
      "wake-provenance",
      'process.stdout.write("WAKE_PROVENANCE_DONE")',
    );
    runningSession(started.details);
    await withinTest(waitForExecScope(sessionKey), signal);
    await completion(signal);
    const [params] = expectDefined(model.mock.calls[0], "completion turn");
    expect(params.prompt).toContain("WAKE_PROVENANCE_DONE");
    expect(params.senderIsOwner).not.toBe(true);
    expect(params.inputProvenance).toStrictEqual({
      kind: "internal_system",
      sourceTool: "exec",
      ...expected,
    });
  },
);

test.for([
  { label: "share the next turn", runIds: ["run-0", "run-0", "run-0"], turns: [[1], [2, 3]] },
  {
    label: "keep separate launch runs apart",
    runIds: ["run-0", "run-0", "run-1"],
    turns: [[1], [2], [3]],
  },
  {
    label: "stay within the size bound",
    runIds: Array(17).fill("run-0"),
    pad: 1_990,
    sizes: [1, 15, 1],
  },
])("completions pending behind a completion turn $label", async (testCase, { signal }) => {
  const { runIds } = testCase;
  const sessionKey = `agent:main:dashboard:batched-${runIds.join("-")}`;
  await seedOrigin(sessionKey);
  const gate = createDeferredCore();
  const firstTurn = createDeferredCore();
  const calls: RunEmbeddedAgentParams[] = [];
  model.mockImplementation(async (params: RunEmbeddedAgentParams) => {
    await admitModelTurn(params);
    calls.push(params);
    if (calls.length === 1) {
      firstTurn.resolve();
      await gate.promise;
    }
    return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
  });
  const directory = await fs.realpath(await fs.mkdtemp(path.join(state.workspaceDir, "batch-")));
  const release = (job: number) => path.join(directory, job === 1 ? "first" : "later");
  const start = async (runId: string, job: number) => {
    const script = `const t = setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(release(job))})) { clearInterval(t); process.stdout.write("BATCH_${job}" + "x".repeat(${testCase.pad ?? 0})); } }, 20);`;
    runningSession(
      (await backgroundExec(sessionKey, { agentId: "main", runId })(`batch-${job}`, script))
        .details,
    );
  };
  const commands = runIds.map((runId, index) => ({ runId, job: index + 1 }));
  await start(runIds[0]!, 1);
  await fs.writeFile(release(1), "");
  await withinTest(firstTurn.promise, signal);
  for (const { runId, job } of commands.slice(1)) {
    await start(runId, job);
  }
  await fs.writeFile(release(2), "");
  await withinTest(waitForExecScope(sessionKey), signal);
  // The finished commands wait in their stored rows while the first turn runs.
  expect(receipts).toHaveLength(1);
  gate.resolve();
  const turnCount = (testCase.sizes ?? testCase.turns ?? []).length;
  await vi.waitFor(() => expect(receipts).toHaveLength(turnCount), { timeout: 30_000 });
  await completion(signal);
  const observed = calls.map((params) => ({
    jobs: (params.prompt.match(/BATCH_\d+/g) ?? [])
      .map((job) => Number(job.slice(6)))
      .toSorted((a, b) => a - b),
    runId: params.inputProvenance?.runId,
  }));
  expect(observed[0]?.jobs).toEqual([1]);
  if (testCase.sizes) {
    expect(observed.map((turn) => turn.jobs.length)).toEqual(testCase.sizes);
    expect(observed.flatMap((turn) => turn.jobs).toSorted((a, b) => a - b)).toEqual(
      runIds.map((_, index) => index + 1),
    );
    return;
  }
  expect(observed.toSorted((a, b) => (a.jobs[0] ?? 0) - (b.jobs[0] ?? 0))).toEqual(
    testCase.turns.map((jobs) => ({ jobs, runId: runIds[(jobs[0] ?? 1) - 1] })),
  );
});

test("starts and notifies when identity enrichment fails, then resolves child identity again", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:notification-possible";
  await seedOrigin(sessionKey);
  vi.spyOn(sessionReads, "readSessionEntriesFromStoreInWorker").mockRejectedValueOnce(
    new Error("session worker unavailable"),
  );
  const exec = backgroundExec(sessionKey);
  const processTool = createProcessTool({ scopeKey: sessionKey });
  for (const recovered of [false, true]) {
    if (recovered) {
      await seedOrigin(sessionKey, "agent:main:main");
    }
    const started = await exec(
      "notification-possible",
      'process.stdout.write("EXEC_STARTED"); process.exitCode = 1',
    );
    const { sessionId } = runningSession(started.details);
    await withinTest(waitForExecScope(sessionKey), signal);
    if (!recovered) {
      await completion(signal);
    }
    expect(receipts).toHaveLength(1);
    expect(model).toHaveBeenCalledOnce();
    const result = await processTool.execute("collect", {
      action: "poll",
      sessionId,
    });
    expectCompleted(result.details, "EXEC_STARTED", 1);
  }
});

function waitForRelease(release: string) {
  onTestFinished(() => fs.writeFile(release, "release").catch(() => {}));
  return `const fs = require("node:fs"); const release = ${JSON.stringify(release)}; const done = () => { if (fs.existsSync(release)) { clearInterval(poll); process.stdout.write("WAITER_DONE"); } }; const poll = setInterval(done, 50); done();`;
}

test.for([
  {
    sessionKey: "agent:main:main",
    result: "stops only a later requester-bound task and wakes the chat once",
    hidden: false,
  },
  { sessionKey: "agent:main:subagent:worker", result: "stops the worker command", hidden: true },
])("$result after a requesterless plugin turn", async ({ sessionKey, hidden }, { signal }) => {
  await seedOrigin(sessionKey);
  const entry = expectDefined(loadSessionEntry({ agentId: "main", sessionKey }), "plugin session");
  const release = path.join(state.workspaceDir, `release-plugin-${entry.sessionId}`);
  async function runTurn(runId: string, requesterSessionKey?: string) {
    vi.spyOn(gatewayRpc, "callGateway").mockReturnValueOnce(createDeferredCore<never>().promise);
    await registerPluginSubagentRunFromGateway({
      runId,
      childAgentId: "main",
      childSessionKey: sessionKey,
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      task: "start a command",
      pluginId: "workboard",
      requester: requesterSessionKey ? { sessionKey: requesterSessionKey, origin: {} } : undefined,
      assertCurrent: () => entry,
    });
    const exec = backgroundExec(sessionKey, { agentId: "main", sessionId: entry.sessionId, runId });
    const started = runningSession((await exec(runId, waitForRelease(release))).details);
    emitAgentEvent({
      runId,
      sessionKey,
      sessionId: entry.sessionId,
      stream: "lifecycle",
      data: { phase: "end" },
    });
    return started;
  }
  try {
    const started = await runTurn("plugin-wake");
    await vi.waitFor(async () => {
      expect((await getSubagentRunByChildSessionKey(sessionKey))?.cleanupCompletedAt).toBeDefined();
    }, WAKE_WAIT);
    const task = hidden ? started : await runTurn("plugin-task", "agent:main:parent");
    await vi.waitFor(
      () => expect(getFinishedSession(task.sessionId)?.exitReason).toBe("manual-cancel"),
      WAKE_WAIT,
    );
    expect(receipts).toHaveLength(0);
    if (hidden) {
      return;
    }
    expect(started.followUp).toContain("Its exit wakes this conversation");
    expect(getFinishedSession(started.sessionId)?.exitReason).toBeUndefined();
    await fs.writeFile(release, "release");
    await withinTest(waitForExecScope(sessionKey), signal);
    await completion(signal);
    expect(receipts).toHaveLength(1);
    expect(model).toHaveBeenCalledOnce();
    const [params] = expectDefined(model.mock.calls[0], "completion turn");
    expect(params.sessionKey).toBe(sessionKey);
    expect(params.prompt).toContain("WAITER_DONE");
  } finally {
    await fs.writeFile(release, "release");
    await waitForExecScope(sessionKey);
    await resetSubagentRegistryForTests({ persist: false });
  }
});

test("reports only the marked command after a private parent turn closes", async ({ signal }) => {
  const sessionKey = "agent:main:telegram:group:-100001:topic:42";
  const runId = "parent-followup";
  const streaming = {
    ...config,
    agents: {
      ...config.agents,
      defaults: {
        ...config.agents?.defaults,
        blockStreamingDefault: "on" as const,
        blockStreamingChunk: { minChars: 1, maxChars: 160 },
        blockStreamingCoalesce: { minChars: 1, maxChars: 160, idleMs: 0 },
      },
    },
  };
  setRuntimeConfigSnapshot(streaming);
  vi.spyOn(loadedChannels, "getLoadedChannelPluginForRead").mockReturnValue(
    createChannelTestPluginBase({
      id: "telegram",
    }),
  );
  const scope = { agentId: "main", sessionKey };
  const route = { channel: "telegram", to: "-100001", threadId: "42", accountId: "default" };
  const entry = {
    sessionId: "parent-followup",
    lifecycleRevision: "original",
    permissionMode: "full" as const,
    chatType: "group" as const,
    delivery: normalizeSessionDeliveryState({ context: route }),
    updatedAt: Date.now(),
  };
  await replaceSessionEntry(scope, entry);
  const exec = createExecTool({
    config: streaming,
    ...fullGatewayExec,
    ...scope,
    runId,
    scopeKey: sessionKey,
    notifyOnExit: true,
    allowBackground: true,
    messageProvider: route.channel,
    currentChannelId: route.to,
    currentThreadTs: route.threadId,
    accountId: route.accountId,
  });
  const claim = claimAgentRunContext(
    runId,
    {
      ...scope,
      sessionEventDelivery: false,
      privateParentCompletion: true,
    },
    { trackOwner: true },
  );
  const release = (name: string) => path.join(state.workspaceDir, "report-" + name);
  try {
    await withGatewayToolCallerIdentity(
      {
        ...scope,
        operationalRunInstance: createOperationalRunInstanceRef(runId),
        receiptAuthority: () => true,
      },
      async () => {
        for (const [name, replyOnExit] of [
          ["requested", true],
          ["internal", false],
          ["earlier", true],
          ["sent", true],
          ["progress", true],
          ["changed", true],
        ] as const) {
          const result = await exec.execute(name, {
            command: nodeCommand(waitForRelease(release(name))),
            background: true,
            replyOnExit,
            awaitResults: false,
            pty: false,
            elevated: false,
          });
          runningSession(result.details);
        }
      },
    );
  } finally {
    releaseAgentRunContext(runId, claim);
  }
  const routeFinal = vi
    .spyOn(replyRoutes, "routePreparedReply")
    .mockResolvedValue({ ok: true, delivered: true });
  const routeProgress = vi
    .spyOn(replyRoutes, "routeReply")
    .mockResolvedValue({ ok: true, delivered: true });
  const post = {
    tool: "message",
    provider: route.channel,
    to: route.to,
    accountId: route.accountId,
    threadId: route.threadId,
  };
  for (const name of ["requested", "internal", "earlier", "sent", "progress", "changed"]) {
    if (name === "changed") {
      await replaceSessionEntry(scope, {
        ...entry,
        delivery: normalizeSessionDeliveryState({ context: { ...route, threadId: "43" } }),
      });
    }
    model.mockImplementationOnce(async (params) => {
      await admitModelTurn(params);
      expect(params.finalAnswerOnly, name).toBe(name === "internal" ? undefined : true);
      const text = name + " answer";
      await params.onBlockReply?.({ text });
      await params.onBlockReplyFlush?.({ reason: "terminal" });
      const said = name === "sent" ? "All checks passed." : "Still checking.";
      return {
        payloads: [
          { text: "interim", isCommentary: true },
          ...(name === "earlier"
            ? [setReplyPayloadMetadata({ text: "other input" }, { precedingInputAnswer: true })]
            : []),
          { text },
        ],
        ...(name === "sent" || name === "progress"
          ? {
              didSendViaMessagingTool: true,
              didDeliverSourceReplyViaMessageTool: name === "sent",
              messagingToolSentTexts: [said],
              messagingToolSentTargets: [
                { ...post, text: said, sourceReplyFinal: name === "sent" },
              ],
            }
          : {}),
        meta: { durationMs: 1, terminalReply: { disposition: "visible", text } },
      };
    });
    await fs.writeFile(release(name), "release");
    const outcome = await completion(signal);
    expect(outcome.delivered, name).toBe(["requested", "earlier", "progress"].includes(name));
    if (name === "changed") {
      expect(outcome.deliveryError).toContain("original conversation");
    } else {
      expect(outcome.deliveryError, name).toBeUndefined();
    }
  }
  expect(routeProgress).not.toHaveBeenCalled();
  expect(routeFinal.mock.calls.map(([{ plan }]) => plan.payload.text)).toEqual([
    "requested answer",
    "earlier answer",
    "progress answer",
  ]);
  const [call] = expectDefined(routeFinal.mock.calls[0], "requested reply");
  expect(call).toMatchObject(route);
  expect(JSON.stringify(call.plan)).toContain("requested answer");
  expect(JSON.stringify(call.plan)).not.toMatch(/interim|WAITER_DONE|internal answer/);
});

test.for(["launch", "later wait"])(
  "Stop leaves a background service running without waking its %s request",
  async (phase, { signal }) => {
    const sessionKey = "agent:main:dashboard:stopped-waiter";
    await seedOrigin(sessionKey);
    const origin = {
      agentId: "main",
      sessionKey,
      sessionId: sessionKey.replaceAll(":", "-"),
      runId: "launch",
    };
    const release = path.join(state.workspaceDir, `release-stopped-${phase}`);
    const notifyOnExitEmptySuccess = phase === "later wait";
    const started = await withExecRequestTurn({ identity: origin }, async () => {
      const exec = backgroundExec(sessionKey, { ...origin, notifyOnExitEmptySuccess });
      return runningSession((await exec("service", waitForRelease(release))).details);
    });
    const identity = { ...origin, runId: phase };
    if (phase === "later wait") {
      identity.sessionId = "rotated-waiter";
      await upsertSessionEntryCore(origin, { sessionId: identity.sessionId });
      const claim = await withExecRequestTurn({ identity }, async () =>
        createRequesterYieldCallback({
          requesterSessionKey: sessionKey,
          requesterAgentId: identity.agentId,
          requesterTurnRunId: identity.runId,
          sessionId: identity.sessionId,
        }),
      );
      expect(await claim?.()).toEqual({ execWakeArmed: true });
      expect(captureExecRequestCancellation(origin).cancel()).toBe(false);
    }
    const stop = captureExecRequestCancellation(identity);
    stop.cancel();
    await stop.settle();
    const awaitable = listYieldAwaitableExecs(origin).map((session) => session.id);
    await fs.writeFile(release, "release");
    await withinTest(waitForExecScope(sessionKey), signal);
    expect(getFinishedSession(started.sessionId)).toMatchObject({
      exitCode: 0,
      tail: "WAITER_DONE",
    });
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    expect(receipts).toHaveLength(0);
    expect(awaitable).toEqual(notifyOnExitEmptySuccess ? [started.sessionId] : []);
  },
);

test("tells a woken conversation to end its wait and names its other running commands", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:waiters";
  await seedOrigin(sessionKey);
  const exec = backgroundExec(sessionKey, { agentId: "main" });
  const release = path.join(state.workspaceDir, "release-waiters");
  try {
    const first = runningSession((await exec("first-waiter", waitForRelease(release))).details);
    expect(first.followUp).toContain(
      "Its exit wakes this conversation with the result, silent success included. If only waiting remains, end this turn now; do not poll it or start another command for the same result.",
    );
    expect(first.followUp).toContain("run one command that loops until it holds");
    expect(first.followUp).toContain(
      "pin the expected state: for example, wait for the exact commit you pushed and exit non-zero if it moved.",
    );
    expect(first.followUp).not.toContain("Also running");
    const second = runningSession((await exec("second-waiter", waitForRelease(release))).details);
    expect(second.followUp).toContain(`Also running in this conversation: ${first.sessionId} (`);
    const processTool = createProcessTool({ scopeKey: sessionKey });
    const idlePollText = async (sessionId: string) => {
      const result = await processTool.execute("idle-poll", { action: "poll", sessionId });
      return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    };
    const idle = await idlePollText(first.sessionId);
    expect(idle).toContain("end this turn instead of polling.");
    expect(idle).not.toContain("in a row");
    expect(await idlePollText(first.sessionId)).toContain(
      "Process still running. Nothing new in 2 polls in a row. Its exit wakes this conversation with the result, silent success included. If only waiting remains, end this turn now instead of polling; further polls of this command return nothing new until it prints or exits.",
    );
    const manual = runningSession(
      (
        await backgroundExec(sessionKey, { agentId: "main", notifyOnExit: false })(
          "manual-waiter",
          waitForRelease(release),
        )
      ).details,
    );
    await idlePollText(manual.sessionId);
    const manualIdle = await idlePollText(manual.sessionId);
    expect(manualIdle).toContain("Process still running.");
    expect(manualIdle).not.toContain("in a row");
  } finally {
    await fs.writeFile(release, "release");
    await withinTest(waitForExecScope(sessionKey), signal);
  }
});

function fillWakeQueue(sessionKey: string) {
  return Array.from({ length: 20 }, (_, i) =>
    expectDefined(enqueueRequiredSystemEventEntry(`other ${i}`, { sessionKey }), "queue slot"),
  );
}

test("keeps a stored exit result through a full wake queue and delivers it once there is room", async ({
  signal,
}) => {
  backoffSleep?.restore();
  const sessionKey = "agent:main:dashboard:full-queue-exit";
  await seedOrigin(sessionKey);
  const chat = chatRef({
    agentId: "main",
    sessionKey,
    storePath: resolveSessionStorePathCore(config.session?.store, { agentId: "main" }),
  });
  const stored = vi.spyOn(owedResults, "owe");
  const withheld = vi.spyOn(owedResults, "withhold");
  // Exits from earlier tests can settle late; only this conversation's row matters.
  const ownCall = ([owed]: [owedResults.Owed, ...unknown[]]) => owed.to.sessionKey === sessionKey;
  const release = path.join(state.workspaceDir, "release-full-queue-exit");
  const others = fillWakeQueue(sessionKey);
  try {
    const exec = backgroundExec(sessionKey, { agentId: "main" });
    runningSession((await exec("full-queue-exit", waitForRelease(release))).details);
    await fs.writeFile(release, "release");
    await vi.waitFor(() => expect(stored.mock.calls.some(ownCall)).toBe(true), WAKE_WAIT);
    const ownWrite = stored.mock.results[stored.mock.calls.findIndex(ownCall)];
    await withinTest(expectDefined(ownWrite, "owed write").value, signal);
    // The refused admission settles within a few reads of the stored row.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1_500);
    });
    expect(withheld.mock.calls.filter(ownCall)).toEqual([]);
    expect(await owedResults.shouldWake(chat)).toBe(true);
  } finally {
    consumeSelectedSystemEventEntries(sessionKey, others);
  }
  await completion(signal);
  expect(vi.mocked(sessionEvents.enqueueSessionEventForHost).mock.calls.at(-1)?.[0]).toMatch(
    /^Exec completed .*code 0, [^\n]+\nWAITER_DONE$/,
  );
  await vi.waitFor(async () => expect(await owedResults.shouldWake(chat)).toBe(false), WAKE_WAIT);
  expect(withheld.mock.calls.filter(ownCall)).toEqual([]);
  await withinTest(waitForExecScope(sessionKey), signal);
});

test("wakes a dashboard conversation on silent success, with exit, duration, a bounded tail and the output file", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:silent-waiter";
  await seedOrigin(sessionKey);
  const exec = backgroundExec(sessionKey, { agentId: "main" });
  const wakes = vi.mocked(sessionEvents.enqueueSessionEventForHost);
  const wake = async (script: string, run = exec) => {
    await run("silent-waiter", script);
    await withinTest(waitForExecScope(sessionKey), signal);
    await completion(signal);
    return String(wakes.mock.calls.at(-1)?.[0]);
  };
  expect(await wake("void 0")).toMatch(
    /^Exec completed \([^,]+, code 0, [^)]+\) with no output\.$/,
  );
  const short = await wake('process.stdout.write("x".repeat(3000) + "TAIL_END")');
  const [, shortPath] = expectDefined(
    /^Exec completed \([^,]+, code 0, [^)]+\), last 2000 of 3008 output chars:\nx{1992}TAIL_END\nFull output: (\S+) \(3008 bytes\)$/.exec(
      short,
    ),
    "wake with output file",
  );
  expect(await fs.readFile(expectDefined(shortPath, "path"), "utf8")).toBe(
    `${"x".repeat(3000)}TAIL_END`,
  );
  const padded = await wake('process.stdout.write("Invoice 1 missing" + "\\n".repeat(2500))');
  expect(padded).toContain("Invoice 1 missing");
  expect(padded).toContain("Full output:");
  const quiet = backgroundExec(sessionKey, { agentId: "main", notifyOnExitEmptySuccess: false });
  const spilled = await wake('process.stdout.write("FIRST" + "\\n".repeat(250000))', quiet);
  expect(spilled).toMatch(/Full output: \S+ \(250005 bytes\)/);
  const long = await wake('process.stdout.write("FIRST\\n" + "y".repeat(500000) + "LAST")');
  const [, longPath] = expectDefined(
    /\nFull output: (\S+) \(500010 bytes\)$/.exec(long),
    "long wake with output file",
  );
  expect(long).not.toContain("process log");
  expect(await fs.readFile(expectDefined(longPath, "path"), "utf8")).toBe(
    `FIRST\n${"y".repeat(500000)}LAST`,
  );
});

test("wakes the same conversation after its session id rotates while the command runs", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:rotated-waiter";
  await seedOrigin(sessionKey);
  const release = path.join(state.workspaceDir, "release-rotated-waiter");
  const started = runningSession(
    (
      await backgroundExec(sessionKey, { agentId: "main" })(
        "rotated-waiter",
        waitForRelease(release),
      )
    ).details,
  );
  const rotated = await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    { sessionId: "rotated-session" },
  );
  expect(rotated).toMatchObject({ sessionId: "rotated-session", lifecycleRevision: "original" });
  await fs.writeFile(release, "release");
  await withinTest(waitForExecScope(sessionKey), signal);
  await completion(signal);
  const [prompt] = expectDefined(model.mock.calls.at(-1), "rotated wake turn");
  expect(prompt.sessionId).toBe("rotated-session");
  expect(prompt.prompt).toContain(`Exec completed (${started.sessionId.slice(0, 8)}`);
});

test("wakes a reset conversation by its key", async ({ signal }) => {
  const sessionKey = "agent:main:dashboard:reset-waiter";
  await seedOrigin(sessionKey);
  const release = path.join(state.workspaceDir, "release-reset-waiter");
  runningSession(
    (await backgroundExec(sessionKey, { agentId: "main" })("reset-waiter", waitForRelease(release)))
      .details,
  );
  await upsertSessionEntryCore({ agentId: "main", sessionKey }, { lifecycleRevision: "reset" });
  const wakes = vi.mocked(sessionEvents.enqueueSessionEventForHost);
  const calls = wakes.mock.calls.length;
  await fs.writeFile(release, "release");
  await withinTest(waitForExecScope(sessionKey), signal);
  await vi.waitFor(() => expect(wakes.mock.calls.length).toBe(calls + 1), WAKE_WAIT);
});

async function startQuietCommand(sessionKey: string, callId: string, script: string) {
  const timers = vi.spyOn(globalThis, "setTimeout");
  try {
    const processId = runningSession(
      (await backgroundExec(sessionKey, { agentId: "main", runId: "quiet-run" })(callId, script))
        .details,
    ).sessionId;
    const [handler] = expectDefined(
      timers.mock.calls.find(([, delay]) => delay === 15 * 60_000),
      "quiet-output deadline",
    );
    return {
      processId,
      session: expectDefined(getSession(processId), "quiet process"),
      check: handler as () => void,
    };
  } finally {
    timers.mockRestore();
  }
}

test("notices a quiet background command once, and its exit still wakes the chat", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:quiet-waiter";
  await seedOrigin(sessionKey);
  const release = path.join(state.workspaceDir, "release-quiet-waiter");
  const { processId, session, check } = await startQuietCommand(
    sessionKey,
    "quiet",
    waitForRelease(release),
  );
  const wakes = vi.mocked(sessionEvents.enqueueSessionEventForHost);
  const calls = wakes.mock.calls.length;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
  const rescheduled = vi.spyOn(globalThis, "setTimeout");
  try {
    session.backgrounded = false;
    check();
    expect(rescheduled.mock.calls.map(([, delay]) => delay)).toEqual([60_000]);
    expect(wakes.mock.calls.length).toBe(calls);
    session.backgrounded = true;
    rescheduled.mockRestore();
    await awaitExecsForYield([session], "quiet-run");
    check();
    check();
  } finally {
    rescheduled.mockRestore();
    clock.mockRestore();
  }
  await vi.waitFor(() => expect(wakes.mock.calls.length).toBe(calls + 1), WAKE_WAIT);
  expect(String(wakes.mock.calls.at(-1)?.[0])).toMatch(
    new RegExp(
      `^Exec still running with no output for 1[56]m.*\\(${processId}, running .*\\nNo output yet\\.\\nNothing was stopped\\. Inspect: process poll ${processId}\\. Stop: process kill ${processId}\\.`,
    ),
  );
  await completion(signal);
  await fs.writeFile(release, "release");
  await withinTest(waitForExecScope(sessionKey), signal);
  await vi.waitFor(() => expect(wakes.mock.calls.length).toBe(calls + 2), WAKE_WAIT);
  expect(String(wakes.mock.calls.at(-1)?.[0])).toMatch(/^Exec completed /);
});

test("a command exit reclaims its queued stall alert and preserves a quiet sibling", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:pending-stall";
  await seedOrigin(sessionKey);
  const release = path.join(state.workspaceDir, "release-pending-stall");
  const siblingRelease = path.join(state.workspaceDir, "release-sibling-stall");
  const first = await startQuietCommand(sessionKey, "first", waitForRelease(release));
  const sibling = await startQuietCommand(sessionKey, "sibling", waitForRelease(siblingRelease));
  const pending = () => peekSystemEventEntries(sessionKey).map((event) => event.text);
  await withSessionTurn(
    {
      sessionKey,
      sessionId: sessionKey.replaceAll(":", "-"),
      agentId: "main",
      storePath: resolveSessionStorePathCore(config.session?.store, { agentId: "main" }),
    },
    async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
      try {
        first.check();
        sibling.check();
      } finally {
        clock.mockRestore();
      }
      expect(receipts).toHaveLength(2);
      const alert = expectDefined(receipts[0], "first quiet-command alert");
      expect(await withinTest(alert.accepted, signal)).toEqual({ ok: true });
      expect(model).not.toHaveBeenCalled();
      expect(pending()).toEqual([
        expect.stringContaining(first.processId),
        expect.stringContaining(sibling.processId),
      ]);
      const others: SystemEvent[] = [];
      try {
        for (let i = 0; i < 18; i++) {
          others.push(
            expectDefined(
              enqueueRequiredSystemEventEntry(`other ${i}`, { sessionKey }),
              "queue slot",
            ),
          );
        }
        expect(peekSystemEventEntries(sessionKey)).toHaveLength(20);
        await fs.writeFile(release, "release");
        await vi.waitFor(() => {
          expect(pending()).toEqual([
            expect.stringContaining(sibling.processId),
            ...others.map((event) => event.text),
            expect.stringMatching(/^Exec completed /),
          ]);
        }, WAKE_WAIT);
      } finally {
        consumeSelectedSystemEventEntries(sessionKey, others);
      }
    },
  );
  await vi.waitFor(() => expect(receipts).toHaveLength(3), { timeout: 30_000 });
  await completion(signal);
  const prompts = model.mock.calls.map(([params]) => params.prompt);
  expect(prompts).toEqual([
    expect.stringContaining(sibling.processId),
    expect.stringContaining("WAITER_DONE"),
  ]);
  expect(prompts[0]).not.toContain(first.processId);
  await fs.writeFile(siblingRelease, "release");
  await withinTest(waitForExecScope(sessionKey), signal);
  await completion(signal);
});

test("keeps an emoji whole when the quiet-command notice caps its command and output", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:quiet-surrogate";
  await seedOrigin(sessionKey);
  const release = path.join(state.workspaceDir, "release-quiet-surrogate");
  const output = `z${"\u{1F9EA}".repeat(100)}`;
  const { session, check } = await startQuietCommand(
    sessionKey,
    "quiet-surrogate",
    `process.stdout.write(${JSON.stringify(output)}); ${waitForRelease(release)}`,
  );
  await vi.waitFor(() => expect(session.tail).toContain("\u{1F9EA}"));
  const wakes = vi.mocked(sessionEvents.enqueueSessionEventForHost);
  const calls = wakes.mock.calls.length;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
  try {
    session.backgrounded = true;
    check();
  } finally {
    clock.mockRestore();
  }
  await vi.waitFor(() => expect(wakes.mock.calls.length).toBe(calls + 1), WAKE_WAIT);
  const notice = String(wakes.mock.calls.at(-1)?.[0]);
  expect(notice).not.toMatch(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
  );
  expect(notice).toContain(`Last output: z${"\u{1F9EA}".repeat(99)}`);
  await fs.writeFile(release, "release");
  await withinTest(waitForExecScope(sessionKey), signal);
});

test("does not promise a hidden subagent without sessions_yield an exit wake", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:hidden-waiter";
  await seedOrigin(sessionKey, "agent:main:main");
  const release = path.join(state.workspaceDir, "release-hidden-waiter");
  try {
    const started = runningSession(
      (await backgroundExec(sessionKey, { agentId: "main" })("hidden", waitForRelease(release)))
        .details,
    );
    expect(started.followUp).toContain("poll with a timeout");
    expect(started.followUp).not.toContain("wakes this conversation");
    const idle = await createProcessTool({ scopeKey: sessionKey }).execute("idle-poll", {
      action: "poll",
      sessionId: started.sessionId,
    });
    expect(idle.details).toMatchObject({
      output: expect.stringContaining("poll with a timeout"),
    });
    expect(idle.details).not.toHaveProperty("followUp");
  } finally {
    await fs.writeFile(release, "release");
    await withinTest(waitForExecScope(sessionKey), signal);
  }
});

test("resumes a hidden subagent on exit only after sessions_yield awaits the command", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:hidden-waiter";
  await seedOrigin(sessionKey, "agent:main:main");
  const exec = backgroundExec(sessionKey, {
    agentId: "main",
    runId: "hidden-run",
    sessionsYieldAvailabilityRef: { value: true },
  });
  const wakes = vi.mocked(sessionEvents.enqueueSessionEventForHost);
  for (const yielded of [false, true]) {
    const release = path.join(state.workspaceDir, `release-hidden-${yielded}`);
    const started = runningSession(
      (await exec(`hidden-${yielded}`, waitForRelease(release))).details,
    );
    expect(started.followUp).toContain("If only waiting remains, call sessions_yield now");
    expect(started.followUp).not.toContain("wakes this conversation");
    if (yielded) {
      expect(listYieldAwaitableExecs({ agentId: "research", sessionKey })).toEqual([]);
      const awaited = listYieldAwaitableExecs({ agentId: "main", sessionKey });
      expect(awaited.map((session) => session.id)).toEqual([started.sessionId]);
      await awaitExecsForYield(awaited);
    }
    await fs.writeFile(release, "release");
    await withinTest(waitForExecScope(sessionKey), signal);
    await vi.waitFor(
      () =>
        expect(
          wakes.mock.calls.filter(([, options]) => options.sessionKey === sessionKey),
        ).toHaveLength(yielded ? 1 : 0),
      WAKE_WAIT,
    );
  }
  expect(wakes.mock.calls.at(-1)?.[1]).toMatchObject({ source: "exec", sourceRunId: "hidden-run" });
  expect(wakes.mock.calls.at(-1)?.[0]).toMatch(/^Exec completed \([^)]*\):\nWAITER_DONE$/);
});

test.for(["before settlement", "after a later wait"])(
  "hands a resumed self-followup to the command exit %s",
  async (order, { signal }) => {
    const early = order === "before settlement";
    const key = "agent:main:dashboard:second-yield";
    await seedOrigin(key);
    const owner = SessionFollowupCompletion.bind({
      runId: "first",
      requesterSessionKey: key,
      requesterSessionId: key.replaceAll(":", "-"),
      requesterAgentId: "main",
      targetAgentId: "main",
      targetSessionKey: key,
      custody: {
        signal,
        assertCurrent: () => signal.throwIfAborted(),
        release() {},
        run: (run) => run(),
        runWithRequester: (run) => run(),
      },
    });
    onTestFinished(() => owner.close());
    owner.markAccepted("first");
    const child = createSubagentRunRecord({
      runId: "child",
      requesterSessionKey: key,
      endedAt: Date.now(),
      requesterSettleWake: { status: "pending", attemptCount: 0, rearmGeneration: 1 },
    });
    owner.promoteYield("first", [child], 1);
    const pause = { status: "ok", yielded: true } as const;
    await owner.settle("first", pause);
    owner.finishExecution("first");
    const next = owner.successor([child], "resumed", () => {});
    await owner.prepareSuccessor(next);
    owner.adopt(next);
    owner.markAccepted(next.runId);
    const release = path.join(state.workspaceDir, "release-followup-" + order);
    const answer = createDeferredCore();
    model.mockImplementationOnce(async (params) => {
      await admitModelTurn(params);
      expect(params.prompt).toContain("WAITER_DONE");
      await answer.promise;
      return {
        payloads: [{ text: "Command finished" }],
        meta: {
          durationMs: 1,
          terminalReply: { disposition: "visible", text: "Command finished" },
        },
      };
    });
    await backgroundExec(key, { agentId: "main", runId: next.runId })(
      "held",
      waitForRelease(release),
    );
    const claim = (requesterTurnRunId: string) =>
      createRequesterYieldCallback({
        requesterSessionKey: key,
        requesterAgentId: "main",
        requesterTurnRunId,
      })?.();
    expect(await claim(next.runId)).toEqual({ execWakeArmed: true });
    const finishCommand = async () => {
      await fs.writeFile(release, "release");
      await withinTest(waitForExecScope(key), signal);
    };
    try {
      if (early) {
        await finishCommand();
      }
      const second = await owner.settle(next.runId, pause);
      owner.finishExecution(next.runId);
      expect(second).toEqual({ kind: "yielded" });
      expect(await owner.take(1)).toBeUndefined();
      if (!early) {
        expect(await claim("later")).toEqual({ execWakeArmed: true });
        expect(await owner.take(1)).toBeUndefined();
        await finishCommand();
      }
    } finally {
      answer.resolve();
    }
    expect((await completion(signal)).summary).toBe("Command finished");
    await expect(withinTest(owner.take(), signal)).resolves.toEqual({
      status: "ok",
      terminalReply: { disposition: "silent" },
    });
    expect(model).toHaveBeenCalledOnce();
  },
);

async function startYieldedWait(name: string, commands: string[], signal: AbortSignal) {
  const key = `agent:main:telegram:direct:${name}`;
  await seedOrigin(key, undefined, "on");
  const runId = `${name}-asker`;
  const identity = { agentId: "main", sessionKey: key, sessionId: key.replaceAll(":", "-"), runId };
  const release = (command: string) => path.join(state.workspaceDir, `release-${name}-${command}`);
  await withExecRequestTurn({ identity }, async () => {
    const exec = createExecTool({
      config,
      ...fullGatewayExec,
      ...identity,
      scopeKey: key,
      notifyOnExit: true,
      allowBackground: true,
      sessionsYieldAvailabilityRef: { value: true },
      messageProvider: "telegram",
      currentChannelId: "telegram:1001",
    });
    for (const command of commands) {
      const result = await exec.execute(command, {
        command: nodeCommand(waitForRelease(release(command))),
        yieldMs: 10,
      });
      const details = runningSession(result.details);
      expect(details.followUp).toContain(
        "If only waiting remains, call sessions_yield with a short acknowledgment now",
      );
    }
    setCurrentExecRequestUnansweredUserReply(true);
  });
  const yieldAs = (requesterTurnRunId: string) =>
    createRequesterYieldCallback({
      requesterSessionKey: key,
      requesterAgentId: "main",
      requesterTurnRunId,
    })?.();
  expect(await yieldAs(runId)).toEqual({ execWakeArmed: true });
  const draft = { push: vi.fn(), retire: vi.fn(), fail: vi.fn() };
  const sent: Array<string | undefined> = [];
  const record = (text: string | undefined) => {
    sent.push(text);
    return { ok: true, delivered: true };
  };
  vi.spyOn(replyRoutes, "routeReply").mockImplementation(async ({ payload }) =>
    record(payload.text),
  );
  const finalRoute = vi
    .spyOn(replyRoutes, "routePreparedReply")
    .mockImplementation(async ({ plan }) => record(JSON.stringify(plan)));
  return {
    key,
    runId,
    draft,
    sent,
    finalRoute,
    yieldAs,
    rows: () => draft.push.mock.calls.map(([item]) => `${item.title ?? item.name}: ${item.status}`),
    exit: (command: string) => fs.writeFile(release(command), "release"),
    settled: () => withinTest(waitForExecScope(key), signal),
  };
}

test("one card spans a yielded wait, its siblings and a repeated wait", async ({ signal }) => {
  const wait = await startYieldedWait("card", ["first", "second"], signal);
  expect(adoptExecProgressDraft("someone-else", wait.draft)).toBe(false);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(false);
  expect(wait.rows()).toHaveLength(2);
  expect(wait.rows().every((row) => row.endsWith(": running"))).toBe(true);

  model.mockImplementationOnce(async (params) => {
    await admitModelTurn(params);
    emitAgentEvent({
      runId: params.runId,
      stream: "item",
      data: { itemId: "read-1", kind: "tool", name: "read", phase: "start", status: "running" },
    });
    expect(await wait.yieldAs(params.runId)).toEqual({ execWakeArmed: true });
    return {
      payloads: [],
      meta: { durationMs: 1, yielded: true, yieldAcknowledgment: "Still checking the second one." },
    };
  });
  await wait.exit("first");
  await completion(signal);
  expect(wait.rows()).toContain("read: running");
  expect(wait.rows().some((row) => row.endsWith(": completed"))).toBe(true);
  expect(wait.draft.retire).not.toHaveBeenCalled();
  expect(wait.sent).toEqual([]);

  const answering = createDeferredCore();
  const answer = createDeferredCore();
  model.mockImplementationOnce(async (params) => {
    await admitModelTurn(params);
    answering.resolve();
    await answer.promise;
    return { payloads: [{ text: "Both finished." }], meta: { durationMs: 1 } };
  });
  await wait.exit("second");
  await withinTest(answering.promise, signal);
  expect(wait.draft.retire).not.toHaveBeenCalled();
  answer.resolve();
  await completion(signal);
  await wait.settled();
  await vi.waitFor(() => expect(wait.draft.retire).toHaveBeenCalledOnce(), WAKE_WAIT);
  expect(wait.sent).toEqual([expect.stringContaining("Both finished.")]);
});

test("a yielded wait without a live card still sends its acknowledgment", async ({ signal }) => {
  const wait = await startYieldedWait("no-card", ["first", "second"], signal);
  model.mockImplementationOnce(async (params) => {
    await admitModelTurn(params);
    await wait.yieldAs(params.runId);
    return {
      payloads: [],
      meta: { durationMs: 1, yielded: true, yieldAcknowledgment: "Still checking the second one." },
    };
  });
  await wait.exit("first");
  await completion(signal);
  expect(wait.sent).toEqual([expect.stringContaining("Still checking the second one.")]);
  model.mockImplementationOnce(async (params) => {
    await admitModelTurn(params);
    return { payloads: [{ text: "Both finished." }], meta: { durationMs: 1 } };
  });
  await wait.exit("second");
  await completion(signal);
  expect(wait.sent.at(-1)).toContain("Both finished.");
  await wait.settled();
});

test.for([
  { reason: "withheld", route: { ok: true, delivered: false }, says: "Couldn’t answer" },
  {
    reason: "unconfirmed",
    route: { ok: true, delivered: false, ambiguous: true },
    says: "may not have reached you",
  },
  {
    reason: "partly withheld",
    route: { ok: true, delivered: false },
    firstDelivered: true,
    says: "Couldn’t answer",
  },
])("a live card reports a $reason answer", async (testCase, { signal }) => {
  const { reason, route, firstDelivered, says } = testCase;
  const wait = await startYieldedWait(reason, ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  wait.finalRoute.mockResolvedValue(route);
  if (firstDelivered) {
    wait.finalRoute.mockResolvedValueOnce({ ok: true, delivered: true });
  }
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    await params.onToolResult?.({ text: "Read the log." });
    return {
      payloads: [{ text: "Finished." }, { text: "Full report." }],
      meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
    };
  });
  await wait.exit("only");
  await wait.settled();
  await vi.waitFor(
    () => expect(wait.draft.fail.mock.calls).toEqual([[expect.stringContaining(says)]]),
    WAKE_WAIT,
  );
  expect(wait.draft.retire).not.toHaveBeenCalled();
  expect(wait.sent).toContainEqual(expect.stringContaining("Read the log."));
});

test.for([
  { child: "settled", expectsCompletionMessage: false },
  { child: "running", expectsCompletionMessage: true },
])("a $child child does not end a command's card", async (params, { signal }) => {
  const { child, expectsCompletionMessage } = params;
  const wait = await startYieldedWait(`child-${child}`, ["only"], signal);
  childOwner.adopt.mockClear();
  const operation = createReplyOperation({
    sessionKey: wait.key,
    sessionId: `session-child-${child}`,
    resetTriggered: false,
  });
  onTestFinished(() => operation.complete());
  const payload = { text: "Still checking." };
  await attachWaitingStatusProgressContinuation({
    payload,
    runId: wait.runId,
    acceptedSessionSpawns: [
      { runId: "child", childSessionKey: "agent:main:subagent:child", expectsCompletionMessage },
    ],
    operation,
  });
  expect(getReplyPayloadMetadata(payload)?.progressContinuation?.adopt(wait.draft)).toBe(true);
  expect(childOwner.adopt).toHaveBeenCalledTimes(expectsCompletionMessage ? 1 : 0);
  expect(wait.draft.push).toHaveBeenCalled();
  expect(wait.draft.push.mock.contexts.every((receiver) => receiver === wait.draft)).toBe(true);
  childOwner.adopt.mock.calls[0]?.[1].retire();
  expect(wait.draft.retire).not.toHaveBeenCalled();
  await Promise.all(retireExecYieldWake(wait.runId, wait.key, "main"));
  await wait.exit("only");
  await wait.settled();
  expect(wait.draft.retire).toHaveBeenCalledOnce();
});

test("a message steered into a waiting turn keeps its own acknowledgment", async ({ signal }) => {
  const wait = await startYieldedWait("steered", ["first", "second"], signal);
  const operation = createReplyOperation({
    sessionKey: wait.key,
    sessionId: "session-steered",
    resetTriggered: false,
  });
  noteReplyOperationSteeredUserInput(operation);
  const payload = { text: "Got your message." };
  await attachWaitingStatusProgressContinuation({
    payload,
    runId: wait.runId,
    acceptedSessionSpawns: [
      {
        runId: "child",
        childSessionKey: "agent:main:subagent:child",
        expectsCompletionMessage: true,
      },
    ],
    operation,
  });
  expect(getReplyPayloadMetadata(payload)?.progressContinuation).toBeUndefined();
  operation.complete();

  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  model.mockImplementationOnce(async (params) => {
    await admitModelTurn(params);
    noteReplyOperationSteeredUserInput(expectDefined(params.replyOperation, "wake operation"));
    await wait.yieldAs(params.runId);
    return {
      payloads: [],
      meta: { durationMs: 1, yielded: true, yieldAcknowledgment: "Got your message." },
    };
  });
  await wait.exit("first");
  await completion(signal);
  expect(wait.sent).toEqual([expect.stringContaining("Got your message.")]);
  expect(wait.draft.retire).not.toHaveBeenCalled();
  await Promise.all(retireExecYieldWake(wait.runId, wait.key, "main"));
  await wait.exit("second");
  await wait.settled();
});

test.for([
  { first: "partly withheld", second: "delivered", expects: "result-required", ending: "retire" },
  { first: "partly withheld", second: "missing", expects: "result-required", ending: "retire" },
  { first: "delivered", second: "pending", expects: "optional", ending: "fail" },
] as const)(
  "a $first answer, then a $second message-tool answer, ends the card with $ending",
  async ({ first, second, expects, ending }, { signal }) => {
    const wait = await startYieldedWait(`tool-${second}`, ["first", "second"], signal);
    expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
    wait.finalRoute
      .mockResolvedValueOnce({ ok: true, delivered: true })
      .mockResolvedValueOnce({ ok: true, delivered: first === "delivered" });
    model.mockImplementationOnce(async (params) => {
      await admitModelTurn(params);
      return {
        payloads: [{ text: "First finished." }, { text: "First report." }],
        meta: {
          durationMs: 1,
          terminalReply: { disposition: "visible", text: "First finished." },
        },
      };
    });
    await wait.exit("first");
    await completion(signal);
    let expectation: string | undefined;
    model.mockImplementation(async (params) => {
      await admitModelTurn(params);
      return {
        payloads: [{ text: "Second finished." }],
        meta: {
          durationMs: 1,
          terminalReply: { disposition: "visible", text: "Second finished." },
        },
      };
    });
    model.mockImplementationOnce(async (params) => {
      await admitModelTurn(params);
      expectation = params.terminalReplyExpectation;
      return {
        payloads: [],
        meta: { durationMs: 1 },
        didSendViaMessagingTool: second !== "missing",
        sourceReplyDeliveryState: second,
      };
    });
    await wait.exit("second");
    await wait.settled();
    await vi.waitFor(() => expect(wait.draft[ending]).toHaveBeenCalledOnce(), WAKE_WAIT);
    expect(wait.draft[ending === "fail" ? "retire" : "fail"]).not.toHaveBeenCalled();
    expect(expectation).toBe(expects);
    expect(wait.sent.some((text) => text?.includes("Second finished."))).toBe(second === "missing");
  },
);

test("an undelivered update does not reopen an answered request", async ({ signal }) => {
  const wait = await startYieldedWait("answered", ["first", "second", "third"], signal);
  wait.finalRoute
    .mockResolvedValueOnce({ ok: true, delivered: true })
    .mockResolvedValueOnce({ ok: true, delivered: false });
  const expectations: Array<string | undefined> = [];
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    expectations.push(params.terminalReplyExpectation);
    return {
      payloads: [{ text: "Finished." }],
      meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
    };
  });
  for (const command of ["first", "second", "third"]) {
    await wait.exit(command);
    await completion(signal);
  }
  await wait.settled();
  expect(expectations).toEqual(["result-required", "optional", "optional"]);
});

test.for([
  { queued: "while the answer is owed", commands: ["only"], expects: "result-required" },
  { queued: "behind the answer", commands: ["first", "only"], expects: "optional" },
])("a quiet notice queued $queued leaves the exit $expects", async (testCase, { signal }) => {
  const { commands, expects } = testCase;
  const timers = vi.spyOn(globalThis, "setTimeout");
  const wait = await startYieldedWait(`quiet-${expects}`, commands, signal);
  const [check] = expectDefined(
    timers.mock.calls.findLast(([, delay]) => delay === 15 * 60_000),
    "quiet-output deadline",
  );
  timers.mockRestore();
  const notice = () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    (check as () => void)();
    clock.mockRestore();
  };
  const reply = (text: string) => ({
    payloads: [{ text }],
    meta: { durationMs: 1, terminalReply: { disposition: "visible" as const, text } },
  });
  if (commands.length > 1) {
    model.mockImplementationOnce(async (params) => {
      await admitModelTurn(params);
      notice();
      return reply("All passed.");
    });
    await wait.exit("first");
  } else {
    notice();
  }
  const prompts: string[] = [];
  const expectations: Array<string | undefined> = [];
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    prompts.push(params.prompt);
    expectations.push(params.terminalReplyExpectation);
    return reply("Still running.");
  });
  await vi.waitFor(() => expect(prompts).toHaveLength(1), WAKE_WAIT);
  await completion(signal);
  expect(prompts[0]).toContain("Exec still running with no output");
  await wait.exit("only");
  await wait.settled();
  await vi.waitFor(() => expect(expectations).toHaveLength(2), WAKE_WAIT);
  expect(expectations[1]).toBe(expects);
});

test.for([
  { failed: "before reading the result", read: false },
  { failed: "after reading the result", read: true },
])(
  "a turn that failed $failed is tried again under the same card",
  async (testCase, { signal }) => {
    const wait = await startYieldedWait(`retry-${testCase.read}`, ["only"], signal);
    expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
    model.mockImplementationOnce(async (params) => {
      if (testCase.read) {
        await admitModelTurn(params);
      }
      throw new Error("model unavailable");
    });
    model.mockImplementation(async (params) => {
      await admitModelTurn(params);
      return {
        payloads: [{ text: "Finished." }],
        meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
      };
    });
    await wait.exit("only");
    await vi.waitFor(() => expect(wait.sent).toContainEqual(expect.stringContaining("Finished.")), {
      timeout: 15_000,
    });
    await wait.settled();
    expect(wait.draft.fail).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(wait.draft.retire).toHaveBeenCalledOnce(), WAKE_WAIT);
  },
);

test.for([
  { error: "billing", text: "Couldn’t answer with this result." },
  { error: "delivery", text: "Couldn’t answer with this result. Send a message to try again." },
])("a final $error error suggests a new message only if that helps", async (end, { signal }) => {
  const wait = await startYieldedWait(`final-${end.error}`, ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    if (end.error === "billing") {
      throw new FailoverError("no credits left", { reason: "billing", status: 402 });
    }
    return {
      payloads: [{ text: "Finished." }],
      meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
    };
  });
  wait.finalRoute.mockResolvedValue({
    ok: false,
    delivered: false,
    error: "Forbidden: bot was blocked by the user",
  });
  await wait.exit("only");
  await wait.settled();
  await vi.waitFor(() => expect(wait.draft.fail).toHaveBeenCalledOnce(), WAKE_WAIT);
  expect(wait.draft.fail).toHaveBeenCalledWith(end.text);
  expect(model).toHaveBeenCalledOnce();
});

test("a failure the chat app showed once does not stop the next tries", async ({ signal }) => {
  const wait = await startYieldedWait("shown-failure", ["only"], signal);
  let tries = 0;
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    if (++tries < 3) {
      throw new Error(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "Model refused this." },
        }),
      );
    }
    return {
      payloads: [{ text: "Finished." }],
      meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
    };
  });
  await wait.exit("only");
  await vi.waitFor(() => expect(wait.sent).toContainEqual(expect.stringContaining("Finished.")), {
    timeout: 20_000,
  });
  await wait.settled();
  expect(tries).toBe(3);
  expect(wait.sent).toEqual([
    expect.stringContaining("Model refused this"),
    expect.stringContaining("Finished."),
  ]);
});

test("an error the chat app may not have shown does not stop the next try", async ({ signal }) => {
  const wait = await startYieldedWait("unclear-error", ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  wait.finalRoute.mockResolvedValueOnce({
    ok: false,
    delivered: false,
    ambiguous: true,
    error: "chat unavailable",
  });
  let tries = 0;
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    if (++tries === 1) {
      throw new Error(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "Model refused this." },
        }),
      );
    }
    return {
      payloads: [{ text: "Finished." }],
      meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
    };
  });
  await wait.exit("only");
  await wait.settled();
  await vi.waitFor(() => expect(wait.draft.retire).toHaveBeenCalledOnce(), WAKE_WAIT);
  expect(JSON.stringify(wait.finalRoute.mock.calls[0]?.[0].plan)).toContain("Model refused this");
  expect(wait.sent).toEqual([expect.stringContaining("Finished.")]);
  expect(tries).toBe(2);
  expect(wait.draft.fail).not.toHaveBeenCalled();
});

test.for([
  { sent: "delivered", ending: "retire" },
  { sent: "pending", ending: "fail" },
] as const)(
  "a $sent message-tool answer is not repeated when its turn fails afterwards",
  async ({ sent, ending }, { signal }) => {
    const wait = await startYieldedWait(`sent-${sent}`, ["only"], signal);
    expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
    let tries = 0;
    model.mockImplementation(async (params) => {
      await admitModelTurn(params);
      tries++;
      return {
        payloads: [{ text: "Model failed.", isError: true }],
        meta: {
          durationMs: 1,
          error: { kind: "incomplete_turn", message: "Model failed.", fallbackSafe: false },
        },
        didSendViaMessagingTool: true,
        sourceReplyDeliveryState: sent,
      };
    });
    await wait.exit("only");
    await wait.settled();
    await vi.waitFor(() => expect(wait.draft[ending]).toHaveBeenCalledOnce(), WAKE_WAIT);
    expect(tries).toBe(1);
  },
);

test.for([
  {
    id: "start",
    why: "its start arrived",
    answer: ["Finished."],
    route: { delivered: true },
  },
  {
    id: "first",
    why: "the first of two messages arrived",
    answer: ["Finished.", "Full report."],
    firstRoute: { ok: true, delivered: true },
    route: { delivered: false },
  },
  {
    id: "unclear",
    why: "the chat app did not confirm it",
    answer: ["Finished."],
    route: { delivered: false, ambiguous: true },
  },
  {
    id: "held",
    why: "the send queue still holds it",
    answer: ["Finished."],
    route: { delivered: false, queueCustody: "held" as const },
  },
])("an answer is not repeated when $why", async ({ id, answer, firstRoute, route }, { signal }) => {
  const wait = await startYieldedWait(`part-${id}`, ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  if (firstRoute) {
    wait.finalRoute.mockResolvedValueOnce(firstRoute);
  }
  wait.finalRoute.mockResolvedValueOnce({ ok: false, error: "chat unavailable", ...route });
  let tries = 0;
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    tries++;
    return {
      payloads: answer.map((text) => ({ text })),
      meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
    };
  });
  await wait.exit("only");
  await wait.settled();
  await vi.waitFor(
    () =>
      expect(wait.draft.fail.mock.calls).toEqual([
        [expect.stringContaining("may not have reached you")],
      ]),
    WAKE_WAIT,
  );
  expect(tries).toBe(1);
});

test("a streamed part of an answer is not repeated when its turn fails afterwards", async ({
  signal,
}) => {
  setRuntimeConfigSnapshot({
    ...config,
    agents: {
      ...config.agents,
      defaults: {
        ...config.agents?.defaults,
        blockStreamingDefault: "on",
        blockStreamingChunk: { minChars: 1, maxChars: 160 },
        blockStreamingCoalesce: { minChars: 1, maxChars: 160, idleMs: 0 },
      },
    },
  });
  vi.spyOn(loadedChannels, "getLoadedChannelPluginForRead").mockReturnValue(
    createChannelTestPluginBase({ id: "telegram" }),
  );
  const wait = await startYieldedWait("streamed", ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  let tries = 0;
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    tries++;
    await params.onBlockReply?.({ text: "First half." });
    await params.onBlockReplyFlush?.({ reason: "terminal" });
    return {
      payloads: [{ text: "Model failed.", isError: true }],
      meta: {
        durationMs: 1,
        error: { kind: "incomplete_turn", message: "Model failed.", fallbackSafe: false },
      },
    };
  });
  await wait.exit("only");
  await wait.settled();
  await vi.waitFor(() => expect(wait.draft.fail).toHaveBeenCalledOnce(), WAKE_WAIT);
  expect(wait.sent.filter((text) => text?.includes("First half."))).toHaveLength(1);
  expect(tries).toBe(1);
  expect(wait.draft.fail).toHaveBeenCalledWith(expect.stringContaining("may not have reached you"));
});

test("an answer the chat app refused is sent again", async ({ signal }) => {
  const wait = await startYieldedWait("refused", ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  wait.finalRoute.mockResolvedValueOnce({
    ok: false,
    delivered: false,
    error: "chat unavailable",
  });
  model.mockImplementation(async (params) => {
    await admitModelTurn(params);
    return {
      payloads: [{ text: "Finished." }],
      meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Finished." } },
    };
  });
  await wait.exit("only");
  await vi.waitFor(() => expect(wait.sent).toEqual([expect.stringContaining("Finished.")]), {
    timeout: 15_000,
  });
  await wait.settled();
  expect(wait.draft.fail).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(wait.draft.retire).toHaveBeenCalledOnce(), WAKE_WAIT);
});

test("a later silent wake keeps an earlier undelivered result visible", async ({ signal }) => {
  const wait = await startYieldedWait("sibling", ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  joinExecWakeProgress(wait.runId, "first-wake")?.leave("failed");
  joinExecWakeProgress(wait.runId, "second-wake")?.leave();
  await Promise.all(retireExecYieldWake(wait.runId, wait.key, "main"));
  expect(wait.draft.fail).toHaveBeenCalledOnce();
  expect(wait.draft.retire).not.toHaveBeenCalled();
  await wait.exit("only");
  await wait.settled();
});

test("a yielded wait in an archived chat ends its card with the finished command", async ({
  signal,
}) => {
  const wait = await startYieldedWait("archived", ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  const chat = { agentId: "main", sessionKey: wait.key };
  await replaceSessionEntry(chat, {
    ...expectDefined(loadSessionEntry(chat), "waiting chat"),
    archivedAt: Date.now(),
  });
  await wait.exit("only");
  await wait.settled();
  await vi.waitFor(() => expect(wait.draft.fail).toHaveBeenCalledOnce(), WAKE_WAIT);
  expect(wait.draft.fail).toHaveBeenCalledWith("Couldn’t answer with this result.");
  expect(wait.rows().map((row) => row.split(": ").at(-1))).toEqual(["running", "completed"]);
  expect(model).not.toHaveBeenCalled();
});

test("stopping a yielded wait clears its card without reporting a failure", async ({ signal }) => {
  const wait = await startYieldedWait("stopped", ["only"], signal);
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(true);
  await Promise.all(retireExecYieldWake(wait.runId, wait.key, "main"));
  expect(wait.rows().map((row) => row.split(": ").at(-1))).toEqual(["running", "wait ended"]);
  expect(wait.draft.retire).toHaveBeenCalledOnce();
  expect(wait.draft.fail).not.toHaveBeenCalled();
  expect(adoptExecProgressDraft(wait.runId, wait.draft)).toBe(false);
  await wait.exit("only");
  await wait.settled();
  expect(model).not.toHaveBeenCalled();
});

test("tells a visible child whose parent awaits its result to yield instead of ending the turn", async ({
  signal,
}) => {
  const sessionKey = "agent:main:dashboard:visible-waiter";
  await replaceSessionEntry(
    { agentId: "main", sessionKey },
    {
      sessionId: "visible-waiter",
      lifecycleRevision: "original",
      updatedAt: Date.now(),
      sessionStartedAt: Date.now(),
      permissionMode: "full",
      spawnedBy: "agent:main:main",
      spawnDepth: 1,
      createdVia: "spawn",
    },
  );
  const exec = backgroundExec(sessionKey, {
    agentId: "main",
    runId: "visible-run",
    sessionsYieldAvailabilityRef: { value: true },
  });
  onTestFinished(() => {
    subagentRuns.delete("visible-run");
  });
  const setRun = (parentWaits: boolean) =>
    subagentRuns.set(
      "visible-run",
      createSubagentRunRecord({
        runId: "visible-run",
        childSessionKey: sessionKey,
        childAgentId: "main",
        expectsCompletionMessage: true,
        ...(parentWaits ? {} : { startedAt: 1, endedAt: 2 }),
      }),
    );
  const processTool = createProcessTool({ scopeKey: sessionKey });
  const pollText = async (sessionId: string) => {
    const result = await processTool.execute("visible-poll", { action: "poll", sessionId });
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
  for (const parentWaits of [false, true]) {
    setRun(parentWaits);
    const release = path.join(state.workspaceDir, `release-visible-${parentWaits}`);
    try {
      const started = runningSession(
        (await exec(`visible-${parentWaits}`, waitForRelease(release))).details,
      );
      expect(started.followUp).toContain("Its exit wakes this conversation with the result");
      if (parentWaits) {
        expect(started.followUp).toContain(
          "Your parent receives this turn's reply as your final result, so if only waiting remains, call sessions_yield now",
        );
        expect(started.followUp).not.toContain("end this turn");
        const awaited = listYieldAwaitableExecs({ agentId: "main", sessionKey });
        expect(awaited.map((session) => session.id)).toEqual([started.sessionId]);
        expect(await pollText(started.sessionId)).toContain(
          "call sessions_yield instead of polling",
        );
        setRun(false);
        const laterPoll = await pollText(started.sessionId);
        expect(laterPoll).toContain(
          "If only waiting remains, call sessions_yield with a short acknowledgment",
        );
        expect(laterPoll).not.toContain("Your parent receives");
      } else {
        expect(started.followUp).toContain(
          "If only waiting remains, call sessions_yield with a short acknowledgment now",
        );
      }
    } finally {
      await fs.writeFile(release, "release");
      await withinTest(waitForExecScope(sessionKey), signal);
    }
  }
});

test("resumes a yielded cron run in place with the exit instead of a session event", async ({
  signal,
}) => {
  const sessionKey = "agent:main:cron:nightly:run:yielded";
  await seedOrigin(sessionKey);
  const exec = backgroundExec(sessionKey, {
    agentId: "main",
    runId: "cron-yield-run",
    sessionsYieldAvailabilityRef: { value: true },
  });
  using resume = openExecYieldResume({ agentId: "main", sessionKey });
  const release = path.join(state.workspaceDir, "release-cron-yield");
  try {
    const started = runningSession((await exec("cron-yield", waitForRelease(release))).details);
    expect(started.followUp).toContain("If only waiting remains, call sessions_yield now");
    await awaitExecsForYield(listYieldAwaitableExecs({ agentId: "main", sessionKey }));
    await fs.writeFile(release, "release");
    expect(await withinTest(resume.next(signal), signal)).toMatch(
      /^Exec completed \([^)]*\):\nWAITER_DONE$/,
    );
    expect(await resume.next(signal)).toBeUndefined();
    expect(vi.mocked(sessionEvents.enqueueSessionEventForHost)).not.toHaveBeenCalled();
  } finally {
    await fs.writeFile(release, "release");
    await withinTest(waitForExecScope(sessionKey), signal);
  }
});

test("reports manual collection after destination capture fails, then recovers on the same tool", async ({
  signal,
}) => {
  const sessionKey = "agent:main:exec-capture-failure";
  await seedOrigin(sessionKey);
  sessionChanges.invalidate({
    agentId: "main",
    sessionKey,
    storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
    factsInvalidated: true,
  });
  let faults = 0;
  const capture = sessionEvents.captureSessionEventTargetForHost;
  vi.spyOn(sessionEvents, "captureSessionEventTargetForHost").mockImplementation(
    async (...args) => {
      if (args[0] === "main" && args[1] === sessionKey && faults === 0) {
        faults++;
        throw new Error("session event destination unavailable");
      }
      return capture(...args);
    },
  );
  const exec = backgroundExec(sessionKey, { agentId: "main", notifyOnExitEmptySuccess: true });
  const processTool = createProcessTool({ scopeKey: sessionKey });
  for (const recovered of [false, true]) {
    const release = path.join(state.workspaceDir, `release-${recovered}`);
    const child = `const fs = require("node:fs"); const release = ${JSON.stringify(release)}; const watcher = fs.watch(${JSON.stringify(state.workspaceDir)}, () => { if (fs.existsSync(release)) { watcher.close(); process.stdout.write("EXEC_COLLECTED"); } }); if (fs.existsSync(release)) { watcher.close(); process.stdout.write("EXEC_COLLECTED"); }`;
    try {
      const started = await exec("capture-failure", child);
      expect(faults).toBe(1);
      const handle = runningSession(started.details);
      const followUp = expectDefined(handle.followUp, "background continuation guidance");
      expect(followUp).toContain(
        recovered ? "Its exit wakes this conversation with the result" : "poll with a timeout",
      );
      if (!recovered) {
        expect(followUp).not.toContain("wakes this conversation");
      }
      expect(started.content).toContainEqual({
        type: "text",
        text: expect.stringContaining(followUp),
      });
      for (const action of ["list", "poll", "log"] as const) {
        const running = await processTool.execute("inspect", {
          action,
          sessionId: handle.sessionId,
        });
        if (!recovered) {
          const guidance = expect.stringContaining("before ending the turn");
          expect(running.details).toMatchObject(
            action === "list"
              ? { sessions: [{ sessionId: handle.sessionId, followUp: guidance }] }
              : { sessionId: handle.sessionId, output: guidance },
          );
        }
      }
      await fs.writeFile(release, "release");
      await withinTest(waitForExecScope(sessionKey), signal);
      if (recovered) {
        await completion(signal);
      }
      expect(receipts).toHaveLength(recovered ? 1 : 0);
      expect(model).toHaveBeenCalledTimes(recovered ? 1 : 0);
      const collected = await processTool.execute("collect", {
        action: "poll",
        sessionId: handle.sessionId,
      });
      expectCompleted(collected.details, "EXEC_COLLECTED");
    } finally {
      await fs.writeFile(release, "release");
      await withinTest(waitForExecScope(sessionKey), signal);
    }
  }
});

test.for(["completed", "retry", "revoked", "missing"] as const)(
  "keeps the original guest review authority through exec completion: %s",
  async (scenario, { signal }) => {
    const sessionKey = `agent:main:guest-review-${scenario}`;
    await seedOrigin(sessionKey);
    const revoked = new AbortController();
    let references = 1;
    const guest = ensureProfileForEmail("original-guest@example.test");
    const gateway = createContext();
    gateway.getRuntimeConfig = () => config;
    gateway.resolveGatewayContext = () => gateway;
    const authority = createTestOperatorAuthority({
      profileId: guest.id,
      scopes: ["operator.write"],
      signal: revoked.signal,
      retain() {
        if (references === 0) {
          throw new Error("Guest requester was already released");
        }
        references++;
        return () => {
          references--;
        };
      },
      modelPolicy: {
        models: [{ provider: "mock-openai", model: "gpt-5.6-luna" }],
        allows: (ref) => ref.provider === "mock-openai" && ref.model === "gpt-5.6-luna",
      },
    });
    const admin = createTestOperatorAuthority({
      profileId: "another-admin",
      scopes: ["operator.admin"],
    });
    const enqueueFromAdmin = await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey, operatorAuthority: admin },
      () =>
        AsyncLocalStorage.bind((...args: Parameters<typeof enqueue>) => {
          const [text, options] = args;
          const interruptFirstWake = scenario === "retry" && receipts.length === 0;
          const receipt = enqueue(text, {
            ...options,
            assertAcceptanceCurrent: () => {
              options.assertAcceptanceCurrent?.();
              if (interruptFirstWake && receipts.length > 0) {
                throw new GatewayOperatorAccessUnavailableError();
              }
            },
          });
          receipts.push(receipt);
          return receipt;
        }),
    );
    vi.mocked(sessionEvents.enqueueSessionEventForHost).mockImplementation(enqueueFromAdmin);
    const constructReview = (capabilities: PluginToolExecutionCapabilities) =>
      reviewFactory.create({
        ...capabilities,
        sandbox: {
          workspaceDir: "/workspace",
          installedSkillRoots: { autoreview: "/protected/autoreview" },
          run: vi.fn(),
        },
        assertInvocationCurrent() {},
      });
    const original = scenario === "missing" ? undefined : authority;
    const reached = createDeferredCore<PluginToolExecutionCapabilities>();
    const proceed = createDeferredCore();
    model.mockImplementation(async (params) => {
      const admitted = await expectDefined(params.preparedRunAdmission, "event admission").admit(
        "gateway",
        params.runId,
      );
      await params.userTurnTranscriptRecorder?.persistApproved();
      params.onExecutionPhase?.({ phase: "model_call_started" });
      await params.onExecutionStarted?.();
      await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
      const current = readAdmittedRunOperatorAuthority(admitted);
      reached.resolve(
        preparePluginToolExecutionCapabilities({
          authority: current,
          config: params.config,
          agentId: "main",
        })(() => {}),
      );
      await proceed.promise;
      expect(current?.profileId).toBe(original?.profileId);
      expect(params.senderIsOwner).not.toBe(true);
      return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
    });
    try {
      const started = await withPluginRuntimeGatewayContextResolver(
        () => gateway,
        () =>
          withGatewayToolCallerIdentity(
            { agentId: "main", sessionKey, operatorAuthority: original },
            () =>
              backgroundExec(sessionKey, { agentId: "main" })(
                "guest-command",
                'process.stdout.write("GUEST_COMMAND_DONE")',
              ),
          ),
      );
      runningSession(started.details);
      references--;
      await withinTest(waitForExecScope(sessionKey), signal);
      const continued = await withinTest(reached.promise, signal);
      expect(Boolean(constructReview(continued)), "background completion keeps AutoReview").toBe(
        scenario !== "missing",
      );
      if (scenario !== "missing") {
        const execute = expectDefined(continued.modelExecution, "guest reviewer capability");
        const action = vi.fn(async ({ model: selectedModel }: { model: string }) => selectedModel);
        await expect(execute.run({ model: null, explicit: false }, action)).resolves.toBe(
          "mock-openai/gpt-5.6-luna",
        );
        await expect(
          execute.run({ model: "mock-openai/admin-only", explicit: true }, action),
        ).rejects.toThrow();
        expect(action).toHaveBeenCalledOnce();
        if (scenario === "revoked") {
          revoked.abort(new Error("original guest revoked"));
          await expect(execute.run({ model: null, explicit: false }, action)).rejects.toThrow(
            "original guest revoked",
          );
          expect(action).toHaveBeenCalledOnce();
        }
      }
      proceed.resolve();
      if (scenario === "revoked") {
        expect(
          await withinTest(expectDefined(receipts.at(-1), "revoked event").settled, signal),
        ).toMatchObject({ status: "cancelled" });
      } else {
        await completion(signal);
      }
      await vi.waitFor(() => expect(references).toBe(0));
    } finally {
      proceed.resolve();
      await withinTest(waitForExecScope(sessionKey), signal);
    }
  },
);
