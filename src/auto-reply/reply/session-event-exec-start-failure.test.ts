import "../../test-utils/prepare-compiled-subprocesses.js";
import { assert, describe, expect, it as test, vi } from "vitest";
import { resolveAdmittedRunActiveAssertion } from "../../agents/admitted-run-context.js";
import { runtimeManagedRun } from "../../agents/bash-tools.exec-runtime.test-support.js";
import { admitModelTurn } from "../../agents/bash-tools.lifecycle.test-support.js";
import { testing as cliBackends } from "../../agents/cli-backends.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { FailoverError } from "../../agents/failover-error.js";
import { CLI_LIVE_SESSION_LIMIT_ERROR_CODE } from "../../agents/failover/error.js";
import { createCausedAbortError } from "../../agents/run-termination.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { continueSessionQueuedInputs } from "../../gateway/queued-chat-inputs.js";
import { scheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import { getGlobalHookRunner, resetGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { PluginHookBeforeMessageWriteEvent } from "../../plugins/hook-types.js";
import { markGatewayRestartDraining } from "../../process/gateway-work-admission.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.state.js";
import {
  captureCurrentSessionRunInterruptTarget,
  interruptReplyRunTarget,
} from "../../sessions/session-controller.stop-runtime.js";
import * as wakeOwner from "../../sessions/wake.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import {
  installHook,
  lifecycleErrors,
  payloads,
  recovery,
  restart,
  result,
  rewriteUser,
  route,
  routeReplies,
  scope,
  sessionId,
  setStoredContent,
  startExecution,
  userContents,
  withExecWakeState,
  type ExecFixture,
} from "./session-event-exec-wake.test-support.js";
import { enqueueSessionEventForHost } from "./session-event-handoff.js";
import { configureEventState } from "./session-event.test-support.js";

vi.mock(import("../../agents/embedded-agent-runner/run.js"), async (original) => ({
  ...(await original()),
  runEmbeddedAgent: vi.fn(),
}));
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const media = [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }];
const blocks = (text: string) => [{ type: "text" as const, text }];
const timeout = () => new Error("Sandbox container mount inspection timed out.");

const it = test.extend<{ exec: ExecFixture }>({
  exec: ({ task, signal }, use) =>
    withExecWakeState(`owed-start-${task.id}`, signal, async (exec) => {
      model.mockReset().mockImplementation(exec.success);
      await use(exec);
    }),
});

describe("before the saved result is read", () => {
  it.for([
    { input: "arg", submitted: false },
    { input: "stdin", submitted: false },
    { input: "arg", submitted: true },
  ] as const)(
    "retries a failed $input CLI only before submission (submitted: $submitted)",
    async ({ input, submitted }, { exec, onTestFinished }) => {
      cliBackends.setDepsForTest({
        resolveRuntimeCliBackends: () => [
          {
            id: "wake-cli",
            pluginId: "test",
            nativeToolMode: "selectable",
            toolAvailabilityEnforcement: "execution-args",
            resolveExecutionArgs: ({ baseArgs }) => baseArgs,
            config: { command: process.execPath, output: "text", input, sessionMode: "none" },
          },
        ],
      });
      onTestFinished(cliBackends.resetDepsForTest);
      const { agents } = exec.config;
      await configureEventState(exec.state, {
        agents: { ...agents, defaults: { ...agents?.defaults, model: "wake-cli/test" } },
      });
      const pending: string[][] = [];
      const submissions: string[] = [];
      using spawn = vi.spyOn(getProcessSupervisor(), "spawn").mockImplementation(async (child) => {
        assert(child.mode === "child" && child.prepareInput && child.onInputSubmitted);
        await child.prepareInput();
        pending.push((await exec.items()).map((item) => item.state));
        if (!submitted && pending.length === 1) {
          throw new Error("spawn EAGAIN");
        }
        submissions.push(child.input || child.resolveArgs?.().join(" ") || "");
        child.onInputSubmitted();
        if (submitted) {
          throw new Error("CLI exited");
        }
        return runtimeManagedRun(child, "Result received.");
      });
      await exec.wake(await exec.save());
      expect(spawn).toHaveBeenCalledTimes(submitted ? 1 : 2);
      expect(pending).toEqual(submitted ? [["queued"]] : [["queued"], ["queued"]]);
      expect(submissions).toEqual([expect.stringContaining(result)]);
      expect(await userContents(exec)).toEqual([result]);
      expect(await exec.items()).toEqual([]);
    },
  );

  it.for(["direct", "fallback"] as const)(
    "does not start a new turn after the CLI slot wait ends (%s)",
    async (kind, { exec }) => {
      model.mockImplementationOnce(async () => {
        const operation = getSessionControllerOperation(scope.sessionKey);
        assert.isDefined(operation);
        const attempt = {
          provider: "claude-cli",
          model: "sonnet",
          reason: "overloaded" as const,
          code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
        };
        // The in-turn wait has already finished. Only its terminal cause reaches settlement.
        const refusal =
          kind === "direct" ? attempt : { reason: "overloaded" as const, attempts: [attempt] };
        operation.fail("run_failed", new FailoverError("full", refusal));
        throw new Error("CLI slot wait ended");
      });
      await exec.wake(await exec.save());
      expect(model).toHaveBeenCalledOnce();
      expect(await exec.items()).toMatchObject([{ state: "cancelled", endCause: "failed" }]);
    },
  );

  it.for(["preflight", "sign-in"] as const)(
    "warns once per kind of %s failure",
    async (kind, { exec, onTestFinished }) => {
      using routed = routeReplies();
      const errors = lifecycleErrors(onTestFinished);
      const login = new FailoverError("Invalid API key", { reason: "auth", status: 401 });
      const failure = kind === "preflight" ? timeout() : login;
      model
        .mockRejectedValueOnce(timeout())
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure);
      await exec.wake(await exec.save(), route);
      const prompt = { isError: true, text: expect.stringMatching(/sign in/i) };
      expect(payloads(routed)).toMatchObject([
        { isError: true },
        ...(kind === "sign-in" ? [prompt] : []),
        { text: "Result received." },
      ]);
      if (kind === "sign-in") {
        expect(errors.map(({ suppressed }) => suppressed)).toEqual([false, false, true]);
      }
      expect(model).toHaveBeenCalledTimes(4);
      expect(await userContents(exec)).toEqual([result]);
      expect(await exec.items()).toEqual([]);
    },
  );

  it("waits for a model without repeating the no-model warning", async ({ exec }) => {
    using routed = routeReplies();
    const { config, state, target } = exec;
    await configureEventState(state, {
      ...config,
      agents: { ...config.agents, defaults: { ...config.agents?.defaults, model: undefined } },
    });
    let attempts = 0;
    await exec.wake(await exec.save(), route, async () => {
      if (++attempts === 4) {
        await configureEventState(state, config);
      }
      return { target };
    });
    expect(model).toHaveBeenCalledOnce();
    expect(payloads(routed)).toMatchObject([
      { text: expect.stringContaining("No model is configured") },
      { text: "Result received." },
    ]);
  });

  it("does not hide the first real error after an interrupted start", async ({
    exec,
    onTestFinished,
  }) => {
    const errors = lifecycleErrors(onTestFinished);
    model
      .mockImplementationOnce(async (params) => {
        await startExecution(params);
        const running = captureCurrentSessionRunInterruptTarget(scope.sessionKey);
        assert.isDefined(running);
        await interruptReplyRunTarget(running, null);
        params.abortSignal?.throwIfAborted();
        throw timeout();
      })
      .mockRejectedValueOnce(timeout());
    await exec.wake(await exec.save());
    expect(model).toHaveBeenCalledTimes(3);
    expect(errors).toEqual([
      { status: "killed", suppressed: false },
      { status: "failed", suppressed: false },
    ]);
  });

  it("puts a saved result off on a settings change without using up a try", async ({ exec }) => {
    await exec.save();
    const receipt = exec.send();
    changeSettings(exec);
    await expect(receipt.settled).resolves.toMatchObject({ status: "failed", paused: true });
    expect(model).not.toHaveBeenCalled();
    expect(await exec.items()).toMatchObject([{ state: "queued" }]);
  });
});

const changeSettings = ({ config }: ExecFixture) =>
  setRuntimeConfigSnapshot({ ...config, messages: { ackReaction: "eyes" } });

describe("after the saved result is read", () => {
  it.for(["preflight timeout", "provider review"] as const)(
    "does not retry after model routing: %s",
    async (failure, { exec }) => {
      const handler = vi.fn(async () => undefined);
      installHook({
        hookName: "before_model_resolve",
        pluginId: "routing",
        source: "test",
        handler,
      });
      model.mockImplementationOnce(async (params) => {
        if (failure === "provider review") {
          const operation = getSessionControllerOperation(scope.sessionKey);
          assert.isDefined(operation);
          operation.abort(createCausedAbortError("provider-review"));
          params.abortSignal?.throwIfAborted();
        }
        throw timeout();
      });
      await exec.wake(await exec.save());
      expect(handler).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ prompt: expect.stringContaining(result) }),
        expect.anything(),
      );
      expect(model).toHaveBeenCalledOnce();
      expect(await exec.items()).toMatchObject([{ state: "cancelled", endCause: "failed" }]);
    },
  );

  it.for(["before", "during"] as const)(
    "handles a settings change %s before_prompt_build across the read boundary",
    async (when, { exec }) => {
      const handler = vi.fn(() => {
        if (when === "during") {
          changeSettings(exec);
        }
      });
      installHook({
        hookName: "before_prompt_build",
        pluginId: "prompt-hook",
        source: "test",
        handler,
      });
      let setupContinued = false;
      model.mockImplementation(async (params) => {
        const admission = await params.preparedRunAdmission!.admit("gateway", params.runId);
        if (when === "before") {
          changeSettings(exec);
        }
        await scheduledNoticePrompt(params.runId)?.();
        await getGlobalHookRunner()!.runBeforePromptBuild(
          { prompt: params.prompt, messages: [] },
          { runId: params.runId },
        );
        resolveAdmittedRunActiveAssertion(admission, params.abortSignal)!();
        setupContinued = true;
        throw timeout();
      });
      await exec.save();
      const outcome = await exec.wait(exec.send().settled);
      expect(model).toHaveBeenCalledOnce();
      if (when === "before") {
        expect(outcome).toMatchObject({ status: "failed", paused: true });
        expect(handler).not.toHaveBeenCalled();
        expect(setupContinued).toBe(false);
        expect(await exec.items()).toMatchObject([{ state: "queued" }]);
      } else {
        expect(handler).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ prompt: expect.stringContaining(result) }),
          expect.anything(),
        );
        expect(setupContinued).toBe(true);
        expect(await exec.items()).toMatchObject([{ state: "cancelled", endCause: "failed" }]);
      }
    },
  );

  it("leaves non-exec session event config readmission unchanged", async ({ exec, signal }) => {
    let promptCallbackSeen = false;
    model
      .mockImplementationOnce(async (params) => {
        const admission = await params.preparedRunAdmission!.admit("gateway", params.runId);
        const beforePrompt = scheduledNoticePrompt(params.runId);
        promptCallbackSeen = beforePrompt !== undefined;
        await beforePrompt?.();
        changeSettings(exec);
        resolveAdmittedRunActiveAssertion(admission, params.abortSignal)!();
        throw timeout();
      })
      .mockImplementationOnce(exec.success);
    const receipt = enqueueSessionEventForHost("Device state updated", {
      ...scope,
      source: "device",
      expectedTarget: exec.target,
      abortSignal: signal,
      deliver: false,
    });
    await expect(exec.wait(receipt.settled)).resolves.toMatchObject({ status: "completed" });
    expect(promptCallbackSeen).toBe(false);
    expect(model).toHaveBeenCalledTimes(2);
  });

  it("keeps post-read errors visible after a startup warning", async ({ exec }) => {
    using routed = routeReplies();
    model
      .mockRejectedValueOnce(timeout())
      .mockRejectedValueOnce(timeout())
      .mockImplementationOnce(async (params) => {
        await admitModelTurn(params);
        throw new Error("The model stopped responding.");
      });
    await exec.wake(await exec.save(), route);
    expect(model).toHaveBeenCalledTimes(3);
    expect(payloads(routed)).toMatchObject([{ isError: true }, { isError: true }]);
    expect(await userContents(exec)).toEqual([result]);
  });

  it("still retries an unread preflight failure after the run signals start", async ({ exec }) => {
    model.mockImplementationOnce(async (params) => {
      await startExecution(params);
      throw timeout();
    });
    await exec.wake(await exec.save());
    expect(model).toHaveBeenCalledTimes(2);
    expect(await userContents(exec)).toEqual([result]);
  });
});

it("does not claim an interrupted queued result before the retry reads it", async ({
  exec,
  signal,
}) => {
  using routed = routeReplies();
  const busy = createEnteredGate();
  model
    .mockImplementationOnce(async (params) => {
      await admitModelTurn(params);
      await busy.hold();
      return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
    })
    .mockImplementationOnce(async (params) => {
      await admitModelTurn(params);
      throw new Error("The model stopped responding.");
    });
  const owed = await exec.save();
  const earlier = enqueueSessionEventForHost("Earlier work", {
    ...scope,
    source: "task",
    expectedTarget: exec.target,
    abortSignal: signal,
    deliver: false,
  });
  try {
    await busy.waitForEntry(earlier.settled, "earlier work did not start", signal);
    let attempts = 0;
    const wake = exec.wake(owed, route, async () => {
      attempts++;
      return { target: exec.target };
    });
    await vi.waitFor(
      () => expect(getExistingFollowupQueue(scope.sessionKey)?.items).toHaveLength(1),
      { timeout: 20_000 },
    );
    expect(clearFollowupQueue(scope.sessionKey, "interrupt")).toBe(1);
    expect(routed).not.toHaveBeenCalled();
    busy.release();
    await exec.wait(earlier.settled);
    await wake;
    expect(attempts).toBe(2);
    expect(model).toHaveBeenCalledTimes(2);
    expect(payloads(routed)).toMatchObject([{ isError: true }]);
    expect(await userContents(exec)).toEqual(["Earlier work", result]);
  } finally {
    busy.release();
  }
});

it.for(["string", "folded blocks"] as const)(
  "keeps a %s rewrite across an unread retry",
  async (kind, { exec }) => {
    const rewrite = rewriteUser((text) =>
      kind === "string" ? `hook:${text}` : blocks(`hook:${text}`),
    );
    const items = [await exec.save()];
    if (kind === "folded blocks") {
      items.push(await exec.save("exec:1", "RESULT_B"));
    }
    model.mockRejectedValueOnce(timeout());
    await Promise.all(items.map((item) => exec.wake(item)));
    const text = kind === "string" ? result : `${result}\nRESULT_B`;
    expect(rewrite.mock.calls).toEqual([[text]]);
    expect(await userContents(exec)).toEqual([
      kind === "string" ? `hook:${text}` : blocks(`hook:${text}`),
    ]);
    expect(await exec.items()).toEqual([]);
  },
);

const failDuringRestart = () =>
  model.mockImplementationOnce(async () => {
    markGatewayRestartDraining();
    throw timeout();
  });

describe("restart recovery", () => {
  it("keeps an approved context exclusion after restart without the write hook", async ({
    exec,
    signal,
  }) => {
    const fixture = await recovery(exec);
    installHook({
      hookName: "before_message_write",
      pluginId: "exclude",
      source: "test",
      handler: ({ message }: PluginHookBeforeMessageWriteEvent) => ({
        message: { ...message, excludeFromContext: true },
      }),
    });
    failDuringRestart();
    await exec.wake(await exec.save("exec:0", result, fixture.source));
    resetGlobalHookRunner();
    expect(await restart(fixture, signal)).toBe(1);
    expect((await exec.events()).map(readTranscriptEventMessage)).toContainEqual(
      expect.objectContaining({ role: "user", content: result, excludeFromContext: true }),
    );
    expect(await exec.items()).toEqual([]);
  });

  it.for([
    { name: "approved string", content: `hook:${result}` },
    { name: "approved text blocks", content: blocks(`hook:${result}`) },
    { name: "approved media-only blocks", content: media },
    { name: "blank blocks", content: blocks("   ") },
    { name: "hook installed after restart", content: `hook:${result}` },
  ])("recovers a saved result: $name", async ({ name, content }, { exec, signal }) => {
    const fixture = await recovery(exec);
    const lateHook = name === "hook installed after restart";
    let rewrite = lateHook ? undefined : rewriteUser(() => content);
    failDuringRestart();
    await exec.wake(await exec.save("exec:0", result, fixture.source));
    expect(model).toHaveBeenCalledOnce();
    rewrite ??= rewriteUser(() => content);
    const woke = await restart(fixture, signal);
    expect(rewrite.mock.calls).toEqual([[result]]);
    if (name === "blank blocks") {
      expect(woke).toBe(0);
      expect(await exec.items()).toMatchObject([
        { state: "cancelled", endCause: "restart-unrecoverable" },
      ]);
    } else {
      expect(woke).toBe(1);
      expect(await userContents(exec)).toEqual([content]);
      expect(await exec.items()).toEqual([]);
    }
  });

  it("retires string, text-block, media-only and legacy-provenance exec results without a requester", async ({
    exec,
    signal,
  }) => {
    const fixture = await recovery(exec);
    const legacyMedia = [{ type: "image" as const, data: "bGVnYWN5", mimeType: "image/png" }];
    await exec.save("exec:string", "STRING_RESULT");
    await exec.save("exec:blocks");
    await exec.save("exec:media");
    await exec.save("exec:legacy-blocks");
    await exec.save("exec:legacy-media");
    await exec.save("exec:legacy-blank");
    setStoredContent(exec, "exec:blocks", blocks("TEXT_RESULT"), true);
    setStoredContent(exec, "exec:media", media, true);
    setStoredContent(exec, "exec:legacy-blocks", blocks("LEGACY_TEXT_RESULT"), false, true);
    setStoredContent(exec, "exec:legacy-media", legacyMedia, false, true);
    setStoredContent(exec, "exec:legacy-blank", blocks("   "), false, true);
    using wakes = vi.spyOn(wakeOwner, "wakeForOwed");
    await continueSessionQueuedInputs(fixture.context, fixture.target, {
      signal,
      assertCurrent: fixture.assertCurrent,
    });
    expect(wakes).not.toHaveBeenCalled();
    const retired = { state: "cancelled", endCause: "restart-unrecoverable" };
    expect(await exec.items()).toMatchObject([
      retired,
      retired,
      retired,
      retired,
      retired,
      retired,
    ]);
    expect(model).not.toHaveBeenCalled();
    const report = (content: unknown) =>
      expect.objectContaining({
        type: "custom_message",
        display: true,
        excludeFromContext: true,
        content,
      });
    const reports = (await exec.events()).filter(
      (event) =>
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        event.type === "custom_message",
    );
    expect(reports).toHaveLength(5);
    expect(reports).toEqual(
      expect.arrayContaining([
        report(expect.stringContaining("STRING_RESULT")),
        report(expect.arrayContaining(blocks("TEXT_RESULT"))),
        report(expect.arrayContaining(media)),
        report(expect.arrayContaining(blocks("LEGACY_TEXT_RESULT"))),
        report(expect.arrayContaining(legacyMedia)),
      ]),
    );
  });

  it("recovers pre-upgrade SQLite exec rows without write markers across two restarts", async ({
    exec,
    signal,
  }) => {
    const fixture = await recovery(exec);
    for (const [id, text] of [
      ["raw", "RAW_RESULT"],
      ["approved", "APPROVED_RESULT"],
      ["failed", "FAILED_RESULT"],
    ]) {
      await exec.save(`exec:${id}`, text, fixture.source);
    }
    const approved = blocks("hook:APPROVED_RESULT");
    setStoredContent(exec, "exec:approved", approved, false);
    const db = exec.database();
    // Pre-upgrade rows had no write marker, even for approved blocks.
    db.prepare(
      `UPDATE session_pending_inputs SET message_json = json_remove(message_json, '$.execWritePrepared', '$.excludeFromContext') WHERE session_id = ?`,
    ).run(sessionId);
    db.prepare(
      `UPDATE session_pending_inputs SET state = 'cancelled', end_cause = 'failed' WHERE idempotency_key = 'exec:failed'`,
    ).run();
    const read = () =>
      db
        .prepare(
          `SELECT idempotency_key AS id, state, end_cause AS cause, json_extract(message_json, '$.content') AS content, json_extract(message_json, '$.execWritePrepared') AS prepared FROM session_pending_inputs WHERE session_id = ? ORDER BY idempotency_key`,
        )
        .all(sessionId);
    const failed = {
      id: "exec:failed",
      state: "cancelled",
      cause: "failed",
      content: "FAILED_RESULT",
      prepared: null,
    };
    const queued = { state: "queued", cause: null, prepared: null };
    const approvedRow = { ...queued, id: "exec:approved", content: JSON.stringify(approved) };
    const raw = { ...queued, id: "exec:raw", content: "RAW_RESULT" };
    expect(read()).toEqual([approvedRow, failed, raw]);

    const rewrite = rewriteUser((text) => blocks(`hook:${text}`));
    const rewritten = blocks("hook:RAW_RESULT");
    failDuringRestart();
    await restart(fixture, signal);
    expect(rewrite.mock.calls).toEqual([["RAW_RESULT"]]);
    expect(read()).toEqual([
      approvedRow,
      failed,
      { ...raw, content: JSON.stringify(rewritten), prepared: 1 },
    ]);

    await restart(fixture, signal);
    expect(rewrite.mock.calls).toEqual([["RAW_RESULT"]]);
    expect(read()).toEqual([failed]);
    expect(await userContents(exec)).toEqual([rewritten, approved]);
  });
});
