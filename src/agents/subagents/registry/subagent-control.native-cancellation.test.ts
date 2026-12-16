// Load the fixture mocks before their consumers.
// oxfmt-ignore
import { installSpawnBoundaryFixture } from "../spawn/subagent-spawn.production-boundary.fixture.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../../test/helpers/promise.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { GatewayRequestContext } from "../../../gateway/server-methods/types.js";
import { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "../../../gateway/server-plugin-runtime-client.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createPluginRecord } from "../../../plugins/loader-records.js";
import { createRuntimeTestRegistry } from "../../../plugins/registry-runtime.test-helpers.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../../../plugins/runtime/index.js";
import { createPluginSubagentRequesterContext } from "../../../plugins/runtime/subagent-requester-context.js";
import {
  beginSessionEffect,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
  startSessionControllerInterruption,
  type SessionEffectRef,
} from "../../../sessions/session-controller.lifecycle.js";
import {
  getRpcSource,
  getRpcSourceIdentity,
  requestRpcSourceCancellation,
} from "../../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../../sessions/session-lifecycle-admission.test-support.js";
import { createAgentRunDirectAbortError } from "../../run-termination.js";
import { createSubagentsTool } from "../../tools/subagents-tool.js";
import { collectFailure } from "../spawn/subagent-spawn.fixtures.test-support.js";
import * as nativeControl from "./subagent-control.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { observeRootWork } from "./subagent-registry.browser-cleanup.test-support.js";
import { registerSubagentRun } from "./subagent-registry.test-helpers.js";
import { resolveSubagentSessionStatus } from "./subagent-session-metrics.js";

const killNative = nativeControl.killSubagentRunAdmin;

describe("native subagent cancellation", () => {
  const options = installSpawnBoundaryFixture();
  const { parentSessionKey, parentRunId } = options;
  it.for([
    "before interruption",
    "after interruption",
    "already interrupted",
    "blocked drain",
  ] as const)(
    "separates native stop acceptance from caller revocation %s",
    async (transition, { signal }) => {
      const bound = await options.createBoundParent();
      const { createGatewaySubagentRuntime } =
        await import("../../../gateway/server-plugin-subagent-runtime.js");
      const context = bound.context as unknown as GatewayRequestContext;
      const scoped = <T>(work: () => T) =>
        withPluginRuntimeGatewayRequestScope(
          {
            context,
            resolveGatewayContext: bound.resolveGatewayContext,
            isWebchatConnect: () => false,
          },
          work,
        );
      const wait = <T>(work: PromiseLike<T>) => withinTest(work, signal);
      const register = (runId: string, sessionKey: string, ownerKey: string) =>
        scoped(() =>
          registerSubagentRun({
            runId,
            childSessionKey: sessionKey,
            childAgentId: "main",
            sessionEntry: expectDefined(
              loadSessionEntry({ storePath: bound.storePath, sessionKey }),
              "registered session",
            ),
            requesterSessionKey: ownerKey,
            controllerSessionKey: ownerKey,
            requesterDisplayKey: ownerKey,
            task: runId,
            cleanup: "keep",
            expectsCompletionMessage: false,
          }),
        );
      const plugins = createRuntimeTestRegistry(
        createPluginRuntime({
          subagent: createGatewaySubagentRuntime(bound.resolveGatewayContext),
          allowGatewaySubagentBinding: true,
        }),
      );
      const plugin = createPluginRecord({
        id: "native-cancellation-producer",
        source: "native-cancellation-producer.test.ts",
        origin: "bundled",
        enabled: true,
        configSchema: false,
      });
      const api = plugins.createApi(plugin, { config: bound.cfg });
      setActivePluginRegistry(plugins.registry);
      const { runtime } = await options.createBoundGateway(bound);
      const requester = "agent:main:telegram:direct:native-cancellation";
      const nextRunId = "native-cancellation-ancestor-next";
      const targetKey = "agent:main:subagent:native-cancellation-target";
      const targetRunId = "native-cancellation-target";
      const releaseTerminal = createDeferred();
      const terminalReady = createDeferred<unknown>();
      const targetWait = createDeferred<{ completion: Promise<unknown> }>();
      const entered = createDeferred();
      const releaseCancellation = createDeferred();
      const waitCleanup = new AbortController();
      const waitFacade = await runtime.createAgentTurnFacade({
        client: createSyntheticPluginRuntimeClient({ operatorRoleActor: { kind: "system" } }),
      });
      const waitForAgent = vi
        .spyOn(runtime.lifecycle, "waitForAgent")
        .mockImplementation(
          <T>(
            params: Parameters<typeof runtime.lifecycle.waitForAgent>[0],
            timeoutMs?: number,
          ): Promise<T> => {
            const completion = waitFacade
              .wait<T>(params, timeoutMs, waitCleanup.signal)
              .then(async (response) => {
                if (params.runId === targetRunId) {
                  terminalReady.resolve(response);
                  await releaseTerminal.promise;
                }
                return response;
              });
            if (params.runId === targetRunId) {
              targetWait.resolve({ completion });
            }
            return completion;
          },
        );
      const failures: unknown[] = [];
      let pending: ReturnType<ReturnType<typeof createSubagentsTool>["execute"]> | undefined;
      let pendingSettled: Promise<PromiseSettledResult<unknown>[]> | undefined;
      let blockedAdmission: SessionEffectRef | undefined;
      const blockedAdmissionReleased = vi.fn();
      let stopObserving: (() => void) | undefined;
      let restoreNativeControl: (() => void) | undefined;
      let retired = false;
      const releaseFixtureWork = () => {
        releaseCancellation.resolve();
        releaseTerminal.resolve();
        stopObserving?.();
        blockedAdmission?.release();
        for (const entry of rpcSourceTesting.values()) {
          requestRpcSourceCancellation(entry, new Error("native cancellation fixture cleanup"));
        }
      };
      const retireFixture = () => {
        if (retired) {
          return;
        }
        retired = true;
        waitForAgent.mockRestore();
        restoreNativeControl?.();
        releaseFixtureWork();
        waitCleanup.abort(new Error("native cancellation wait cleanup"));
      };
      onTestFinished(retireFixture);
      const settleRootWork = observeRootWork();
      await register(parentRunId, parentSessionKey, requester);
      const ancestor = subagentRuns.get(parentRunId)!;
      api.on("before_dispatch", async () => {
        await api.runtime.subagent.run({
          sessionKey: parentSessionKey,
          message: "Continue the ancestor session",
          completionDelivery: "current-requester",
          idempotencyKey: nextRunId,
          disableTools: true,
        });
        return { handled: true };
      });
      // Another session takes control of the ancestor: a plugin run is controlled by its requester.
      const takeover = "agent:main:main";
      const takeoverContext = expectDefined(
        createPluginSubagentRequesterContext({
          sessionKey: takeover,
          origin: { channel: "telegram", to: "telegram:native-cancellation-takeover" },
        }),
        "native cancellation takeover requester",
      );
      const hookRunner = createHookRunner(plugins.registry, { catchErrors: false });
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        await dispatchGatewayMethodInProcess(
          "agent",
          {
            sessionKey: targetKey,
            message: "Wait for native cancellation",
            idempotencyKey: targetRunId,
          },
          {
            resolveGatewayContext: bound.resolveGatewayContext,
            agentRunTracking: "native_subagent",
            operatorRoleActor: { kind: "system" },
          },
        );
        await register(targetRunId, targetKey, parentSessionKey);
        const target = expectDefined(getRpcSource(targetRunId), "target run");
        const onAbort = vi.fn(() => entered.resolve());
        target.input.abortSignal.addEventListener("abort", onAbort, { once: true });
        if (transition === "blocked drain") {
          blockedAdmission = await beginSessionEffect({
            scope: bound.storePath,
            identities: [targetKey, getRpcSourceIdentity(target).sessionId],
            sourceInput: target.input,
            assertAllowed: () => {},
          });
          void blockedAdmission.released.then(blockedAdmissionReleased);
        }
        if (transition === "already interrupted") {
          startSessionControllerInterruption({
            scope: bound.storePath,
            identities: [targetKey, getRpcSourceIdentity(target).sessionId],
            reason: createAgentRunDirectAbortError("rpc"),
          });
        }
        const nativeKillSpy = vi
          .spyOn(nativeControl, "killSubagentRunAdmin")
          .mockImplementation(async (...args) => {
            if (transition === "before interruption") {
              entered.resolve();
              await releaseCancellation.promise;
            }
            return await killNative(...args);
          });
        restoreNativeControl = () => nativeKillSpy.mockRestore();
        const tool = createSubagentsTool({ config: bound.cfg, agentSessionKey: requester });
        pending = tool.execute("native-cancel", { action: "cancel", runId: targetRunId });
        // Observe refusal immediately while the fixture controls the publication boundary.
        pendingSettled = Promise.allSettled([pending]);
        await wait(
          awaitGateBeforeSettlement(
            entered.promise,
            pending,
            `Native cancellation settled before the ${transition} interruption signal`,
          ),
        );
        if (transition === "already interrupted") {
          const claimed = createDeferred();
          const inspectClaim = () => {
            if (subagentRuns.get(targetRunId)?.killIntent) {
              claimed.resolve();
            }
          };
          const stopObservingClaim = subscribeSubagentRunChanges("persistence", inspectClaim);
          try {
            inspectClaim();
            await wait(
              awaitGateBeforeSettlement(
                claimed.promise,
                pending,
                "Cancellation returned before admission interruption",
              ),
            );
          } finally {
            stopObservingClaim();
          }
        }
        await vi.advanceTimersByTimeAsync(1);
        if (transition !== "blocked drain") {
          await wait(
            hookRunner.runBeforeDispatch(
              { content: "Change ancestor control" },
              { sessionKey: takeover },
              takeoverContext,
            ),
          );
          const replacement = expectDefined(subagentRuns.get(nextRunId), "new ancestor");
          expect(replacement.generation).toBeGreaterThan(ancestor.generation!);
          expect(replacement).toMatchObject({
            controllerSessionKey: takeover,
            requesterSessionKey: takeover,
          });
        }
        const interrupted = transition !== "before interruption";
        if (interrupted) {
          await vi.advanceTimersByTimeAsync(9);
          expect(target.adapter.abortStopReason).toBe("rpc");
          expect(await wait(terminalReady.promise)).toMatchObject({
            stopReason: "rpc",
            timeoutPhase: "queue",
            providerStarted: false,
          });
        }
        releaseCancellation.resolve();
        if (transition === "blocked drain") {
          const originalClaim = expectDefined(
            subagentRuns.get(targetRunId)?.killIntent,
            "accepted native kill claim",
          );
          expect(target.input.abortSignal.aborted).toBe(true);
          expect(onAbort).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(SESSION_CONTROLLER_DRAIN_TIMEOUT_MS);
          const cancellation = await wait(pending);
          expect(subagentRuns.get(targetRunId)?.killIntent).toEqual(originalClaim);
          expect(cancellation.details).toMatchObject({
            killed: false,
            error: expect.stringContaining("cleanup is pending"),
          });
          expect(blockedAdmission?.isActive()).toBe(false);
          expect(blockedAdmissionReleased).not.toHaveBeenCalled();
          expect(resolveSubagentSessionStatus(subagentRuns.get(targetRunId))).toBe("running");
          const settled = createDeferred();
          stopObserving = subscribeSubagentRunChanges("persistence", () => {
            if (resolveSubagentSessionStatus(subagentRuns.get(targetRunId)) === "killed") {
              settled.resolve();
            }
          });
          blockedAdmission?.release();
          releaseTerminal.resolve();
          await wait(settled.promise);
          expect(resolveSubagentSessionStatus(subagentRuns.get(targetRunId))).toBe("killed");
          expect(subagentRuns.get(targetRunId)).toMatchObject({
            killIntent: undefined,
            killReconciliation: {
              killedAt: originalClaim.requestedAt,
              taskCancellationAccepted: true,
            },
          });
          options.assertNoModelExecution();
        } else {
          if (interrupted) {
            // The kill scope admitted this Stop before control changed; it finishes and reports.
            expect((await wait(pending)).details).toMatchObject({ found: true, killed: true });
          } else {
            // Control changed before the kill scope admitted the Stop, so nothing stops.
            await wait(expect(pending).rejects.toThrow("Subagent cancellation owner changed"));
          }
          expect(target.input.abortSignal.aborted).toBe(interrupted);
          expect(onAbort).toHaveBeenCalledTimes(Number(interrupted));
          expect(resolveSubagentSessionStatus(subagentRuns.get(targetRunId))).toBe(
            interrupted ? "killed" : "running",
          );
          expect(subagentRuns.get(targetRunId)?.killIntent).toBeUndefined();
          options.assertNoModelExecution();
          releaseTerminal.resolve();
        }
      } catch (error) {
        failures.push(error);
      } finally {
        try {
          releaseFixtureWork();
          await vi.advanceTimersByTimeAsync(20);
          // Pre-interruption cleanup produces the terminal response that the other cases observed.
          if (pending && !signal.aborted) {
            const { completion } = await wait(targetWait.promise);
            await wait(completion);
          }
        } catch (error) {
          failures.push(error);
        } finally {
          vi.useRealTimers();
          retireFixture();
        }
        await pendingSettled;
        failures.push(...(await options.closeBoundGateway(bound, runtime, targetRunId)));
        await collectFailure(failures, () => settleRootWork(true));
        options.throwBoundFailures(failures);
      }
    },
  );
});
