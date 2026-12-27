import "../../test-utils/prepare-compiled-subprocesses.js";
import { assert, expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { FailoverError } from "../../agents/failover-error.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  listSessionPendingInputs,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { resolveSessionLifecycleTerminal } from "../../config/sessions/session-run-lifecycle-projection.js";
import { captureQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import {
  pairedOperator,
  recoveryFixture,
} from "../../gateway/operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "../../gateway/queued-chat-inputs.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookBeforeMessageWriteEvent } from "../../plugins/hook-types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { owe } from "../../sessions/owed.js";
import {
  captureCurrentSessionRunInterruptTarget,
  interruptReplyRunTarget,
} from "../../sessions/session-controller.stop-runtime.js";
import * as wakeOwner from "../../sessions/wake.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import * as routedReplies from "./route-reply.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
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

const route = { channel: "telegram", to: "123" };

it.for([
  { scenario: "retry", route },
  { scenario: "timeout after model routing", routingHook: true },
  { scenario: "sign-in fails twice after a timeout", route, signIn: true },
  { scenario: "pre-upgrade block rewrite", rewrite: "blocks", restart: true, legacy: true },
  { scenario: "no model is configured", route, noModel: true },
  { scenario: "error after the result is read", route, failsAfterRead: true },
  {
    scenario: "interrupted before a post-read error",
    route,
    failsAfterRead: true,
    interrupt: true,
  },
  { scenario: "an interrupted start leaves the first real error visible", interruptStart: true },
  { scenario: "setup fails after start", started: true },
  { scenario: "string rewrite", rewrite: "string" },
  { scenario: "metadata-only retry", rewrite: "metadata" },
  { scenario: "folded retry", rewrite: "blocks", fold: true },
  { scenario: "restart after string rewrite", rewrite: "string", restart: true },
  { scenario: "restart after block rewrite", rewrite: "blocks", restart: true },
  { scenario: "restart after blank rewrite", rewrite: "blank", restart: true },
  { scenario: "hook activated after restart", rewrite: "string", restart: true, lateHook: true },
  { scenario: "restart after metadata rewrite", rewrite: "metadata", restart: true },
])("saved exec result: $scenario", async (test, { signal, onTestFinished }) => {
  const { rewrite } = test;
  await withOpenClawTestState(
    { label: "owed-start-failure", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = completionConfig(state.workspaceDir);
      const initial = test.noModel
        ? {
            ...config,
            agents: {
              ...config.agents,
              defaults: { ...config.agents?.defaults, model: undefined },
            },
          }
        : config;
      await configureEventState(state, initial);
      const scope = { agentId: "main", sessionKey: "agent:main:owed-start" };
      const sessionId = "owed-start-session";
      const restart = test.restart
        ? await recoveryFixture(state.stateDir, ensureProfileForEmail("exec@example.test").id, {
            ...scope,
            sessionId,
            config,
            device: pairedOperator(),
          })
        : undefined;
      await replaceSessionEntry(scope, {
        ...restart?.entry,
        sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        permissionMode: "full",
      });
      const hookInputs: unknown[] = [];
      const installHook = () => {
        const registry = createEmptyPluginRegistry();
        registry.typedHooks.push({
          hookName: "before_message_write",
          pluginId: "rewrite",
          source: "test",
          handler: ({ message }: PluginHookBeforeMessageWriteEvent) => {
            if (message.role === "user") {
              hookInputs.push(message.content);
            }
            if (message.role === "user" && typeof message.content === "string") {
              if (rewrite === "metadata") {
                return { message: { ...message, timestamp: message.timestamp + 1 } };
              }
              const text = rewrite === "blank" ? " " : `hook:${message.content}`;
              return {
                message: {
                  ...message,
                  content: rewrite === "blocks" ? [{ type: "text" as const, text }] : text,
                },
              };
            }
            return undefined;
          },
        });
        initializeGlobalHookRunner(registry);
        onTestFinished(resetGlobalHookRunner);
      };
      const resolveModel = vi.fn(async () => undefined);
      if (test.routingHook) {
        const registry = createEmptyPluginRegistry();
        registry.typedHooks.push({
          hookName: "before_model_resolve",
          pluginId: "routing",
          source: "test",
          handler: resolveModel,
        });
        initializeGlobalHookRunner(registry);
        onTestFinished(resetGlobalHookRunner);
      } else if (rewrite && !test.lateHook) {
        installHook();
      }
      model.mockReset();
      const errors: { status: string | undefined; suppressed: boolean }[] = [];
      if (test.interruptStart || test.signIn) {
        onTestFinished(
          onAgentEvent((event) => {
            if (event.stream === "lifecycle" && event.data.phase === "error") {
              errors.push({
                status: resolveSessionLifecycleTerminal(event).status,
                suppressed: event.data.suppressErrorNotice === true,
              });
            }
          }),
        );
      }
      const busy = test.interrupt ? createEnteredGate() : undefined;
      if (busy) {
        model.mockImplementationOnce(async (params) => {
          await admitModelTurn(params);
          await busy.hold();
          return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
        });
      } else if (!test.noModel) {
        model.mockImplementationOnce(async (params) => {
          if (test.started || test.interruptStart) {
            await params.preparedRunAdmission?.admit("gateway", params.runId);
            await params.onExecutionStarted?.();
            await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
          }
          if (test.interruptStart) {
            const running = captureCurrentSessionRunInterruptTarget(scope.sessionKey);
            assert.isDefined(running);
            await interruptReplyRunTarget(running, null);
            params.abortSignal?.throwIfAborted();
          }
          if (restart) {
            markGatewayRestartDraining();
          }
          throw new Error("Sandbox container mount inspection timed out.");
        });
      }
      using routed = test.route
        ? vi
            .spyOn(routedReplies, "routePreparedReply")
            .mockResolvedValue({ ok: true, delivered: true })
        : undefined;
      if (test.signIn) {
        const login = new FailoverError("Invalid API key", { reason: "auth", status: 401 });
        model.mockRejectedValueOnce(login).mockRejectedValueOnce(login);
      } else if (test.interruptStart || (test.route && !test.noModel && !busy)) {
        model.mockRejectedValueOnce(new Error("Sandbox container mount inspection timed out."));
        if (!test.failsAfterRead && !test.interruptStart) {
          model.mockRejectedValueOnce(new Error("Sandbox container mount inspection timed out."));
        }
      }
      model.mockImplementation(async (params) => {
        await admitModelTurn(params);
        if (test.failsAfterRead) {
          throw new Error("The model stopped responding.");
        }
        return { payloads: [{ text: "Result received." }], meta: { durationMs: 1 } };
      });
      try {
        const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
        const to = chatRef({ ...scope, storePath: target.storePath! });
        const results = test.fold ? ["RESULT_A", "RESULT_B"] : ["RESULT_A"];
        const owed = results.map((text, index) => ({
          id: `exec:${index}`,
          to,
          kind: "exec" as const,
          text,
          originFacts: restart && {
            operatorSource: captureQueuedOperatorRecoverySource(restart.sourceAuthority),
          },
        }));
        for (const item of owed) {
          await owe(item);
        }
        const earlier =
          busy &&
          enqueueSessionEventForHost("Earlier work", {
            ...scope,
            source: "task",
            expectedTarget: target,
            abortSignal: signal,
            deliver: false,
          });
        if (busy && earlier) {
          await busy.waitForEntry(earlier.settled, "earlier work did not start", signal);
        }
        let attempts = 0;
        const admit = async () => {
          attempts++;
          if (test.noModel && attempts === 4) {
            await configureEventState(state, config);
          }
          return { target };
        };
        const wakes = owed.map((item) =>
          wakeOwner.wakeForOwed({
            owed: item,
            requester: "owner",
            admit,
            sessionId,
            options: { deliveryContext: test.route },
          }),
        );
        if (busy && earlier) {
          await vi.waitFor(
            () => expect(getExistingFollowupQueue(scope.sessionKey)?.items).toHaveLength(1),
            { timeout: 20_000 },
          );
          expect(clearFollowupQueue(scope.sessionKey, "interrupt")).toBe(1);
          expect(routed).not.toHaveBeenCalled();
          busy.release();
          await withinTest(earlier.settled, signal);
        }
        await withinTest(Promise.all(wakes.map((wake) => wake.settled)), signal);
        if (restart) {
          expect(model).toHaveBeenCalledOnce();
          resetGatewayWorkAdmission();
          if (test.legacy) {
            // Before execWritePrepared, an approved block rewrite was stored without the flag.
            const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId, env: state.env });
            const updated = db
              .prepare(
                `UPDATE session_pending_inputs SET message_json = json_remove(message_json, '$.execWritePrepared')
               WHERE state = 'queued' AND json_type(message_json, '$.content') = 'array'`,
              )
              .run();
            expect(updated.changes).toBe(1);
          }
          if (test.lateHook) {
            installHook();
          }
          using wake = vi.spyOn(wakeOwner, "wakeForOwed");
          await continueSessionQueuedInputs(restart.context, restart.target, {
            signal,
            assertCurrent: restart.assertCurrent,
          });
          if (rewrite === "blank") {
            expect(wake).not.toHaveBeenCalled();
            const saved = { ...scope, sessionId, storePath: target.storePath };
            expect((await listSessionPendingInputs(saved)).items).toMatchObject([
              { state: "cancelled", endCause: "restart-unrecoverable" },
            ]);
            return;
          }
          await withinTest(
            Promise.all(wake.mock.results.map((result) => result.value.settled)),
            signal,
          );
        }

        const { items } = await listSessionPendingInputs({
          ...scope,
          sessionId,
          storePath: target.storePath,
        });
        const messages = (await loadTranscriptEvents({ ...scope, sessionId })).map(
          readTranscriptEventMessage,
        );
        const text = test.fold ? "RESULT_A\nRESULT_B" : "RESULT_A";
        if (rewrite) {
          expect(hookInputs).toEqual(restart && rewrite === "metadata" ? [text, text] : [text]);
        }
        if (test.routingHook) {
          expect(resolveModel).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ prompt: expect.stringContaining(text) }),
            expect.anything(),
          );
          expect(model).toHaveBeenCalledOnce();
          expect(items).toMatchObject([{ state: "cancelled", endCause: "failed" }]);
          return;
        }
        expect(items).toEqual([]);
        if (busy) {
          expect(attempts).toBe(2);
          expect(model).toHaveBeenCalledTimes(2);
          expect(routed?.mock.calls.map(([{ plan }]) => plan.payload)).toMatchObject([
            { isError: true, text: expect.any(String) },
          ]);
        } else if (test.interruptStart) {
          expect(model).toHaveBeenCalledTimes(3);
          expect(errors).toEqual([
            { status: "killed", suppressed: false },
            { status: "failed", suppressed: false },
          ]);
        } else if (test.signIn) {
          expect(routed?.mock.calls.map(([{ plan }]) => plan.payload)).toMatchObject([
            { isError: true },
            { isError: true, text: expect.stringMatching(/sign in/i) },
            { text: "Result received." },
          ]);
          expect(errors.map((error) => error.suppressed)).toEqual([false, false, true]);
        } else if (routed) {
          expect(model).toHaveBeenCalledTimes(test.noModel ? 1 : test.failsAfterRead ? 3 : 4);
          expect(routed.mock.calls.map(([{ plan }]) => plan.payload)).toMatchObject([
            test.noModel
              ? { text: expect.stringContaining("No model is configured") }
              : { isError: true, text: expect.any(String) },
            test.failsAfterRead
              ? { isError: true, text: expect.any(String) }
              : { text: "Result received." },
          ]);
        } else {
          expect(model).toHaveBeenCalledTimes(2);
        }
        expect(messages.filter((m) => m?.role === "user").map((m) => m?.content)).toEqual([
          ...(busy ? ["Earlier work"] : []),
          rewrite === "blocks"
            ? [{ type: "text", text: `hook:${text}` }]
            : rewrite === "string"
              ? `hook:${text}`
              : text,
        ]);
      } finally {
        busy?.release();
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
      }
    },
  );
});

it("a settings change puts a saved exec result off without using up a try", async () => {
  await withOpenClawTestState(
    { label: "owed-settings-change", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = completionConfig(state.workspaceDir);
      await configureEventState(state, config);
      const scope = { agentId: "main", sessionKey: "agent:main:owed-settings" };
      const sessionId = "owed-settings-session";
      await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now() });
      model.mockReset();
      try {
        const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
        const storePath = target.storePath!;
        const id = "exec:settings";
        await owe({ id, to: chatRef({ ...scope, storePath }), kind: "exec", text: "RESULT" });
        const receipt = enqueueSessionEventForHost("RESULT", {
          ...scope,
          source: "exec",
          execResultStored: true,
          contextKey: id,
          sourceTurnId: id,
          expectedTarget: target,
        });
        setRuntimeConfigSnapshot({ ...config, messages: { ackReaction: "eyes" } });
        await expect(receipt.settled).resolves.toMatchObject({ status: "failed", paused: true });
        expect(model).not.toHaveBeenCalled();
        const { items } = await listSessionPendingInputs({ ...scope, sessionId, storePath });
        expect(items).toMatchObject([{ state: "queued" }]);
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
      }
    },
  );
});
