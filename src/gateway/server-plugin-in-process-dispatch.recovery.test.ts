import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { runAnnounceAgentCall } from "../agents/subagents/announce/subagent-announce-completion-delivery.js";
import { reserveSubagentControllerSource } from "../agents/subagents/announce/subagent-announce-controller-source.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  retireSessionControllerInput,
  tryClaimSessionControllerTask,
} from "../sessions/session-controller.mailbox.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

it.for(["public handoff", "private observation"] as const)(
  "releases a settle wake reserved before recovery when its caller cancels (%s)",
  async (mode, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const agentId = "main";
      const sessionKey = "agent:main:settle-requester";
      const runId = "settle-wake";
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const context = createContext([], () => cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const startup = createAgentDatabaseStartupObservation(new Map(), signal);
      context.agentDatabaseStartup = startup;
      const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
      await replaceSessionEntry(
        { agentId, sessionKey, storePath },
        { sessionId: "requester-id", updatedAt: 1 },
      );
      const child = createSubagentRunRecord({
        runId: "settled-child",
        createdAt: 1,
        endedAt: 2,
        outcome: { status: "ok" },
        requesterAgentId: agentId,
        requesterSessionKey: sessionKey,
      });
      bindGatewayContextResolver(child, resolveGatewayContext);
      const wake = expectDefined(
        await reserveSubagentControllerSource(child, runId, runId),
        "wake reservation",
      );
      const recovery = createDeferred();
      startup.registerInputRecovery(agentId, {
        sessions: new Map([[sessionKey, recovery.promise]]),
        completion: recovery.promise,
      });
      const resume = reserveSessionControllerSource(sessionKey, {
        target: wake.target,
        policy: { mode: "followup" },
      });
      const parked = createDeferred<AbortSignal | undefined>();
      const wait = startup.waitForAgentPreparation;
      vi.spyOn(startup, "waitForAgentPreparation").mockImplementation((id, options) => {
        const pending = wait(id, options);
        if (options?.forInput && options.sessionKey === sessionKey) {
          parked.resolve(options.signal);
        }
        return pending;
      });
      const caller = new AbortController();
      const cancellation = new Error("settle wake cancelled");
      const privateCompletion = mode === "private observation";
      const delivery = runAnnounceAgentCall({
        agentParams: {
          agentId,
          sessionKey,
          idempotencyKey: runId,
          message: "Review the child result.",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: child.childSessionKey,
            sourceTool: "subagent_settle",
          },
        },
        controllerInput: wake,
        expectFinal: true,
        ...(privateCompletion && { privateCompletion: true, timeoutMs: 0 }),
        isExecutionAllowed: () => true,
        signal: caller.signal,
        resolveGatewayContext,
      });
      try {
        if (privateCompletion) {
          await expect(delivery).rejects.toThrow("gateway request timeout for agent");
          await withinTest(parked.promise, signal);
        } else {
          await withinTest(
            awaitGateBeforeSettlement(parked.promise, delivery, "wake did not wait for recovery"),
            signal,
          );
        }
        expect(tryClaimSessionControllerTask(resume)).toBeUndefined();
        caller.abort(cancellation);
        if (!privateCompletion) {
          await expect(delivery).rejects.toBe(cancellation);
        }
        retireSessionControllerInput(wake);
        expect((await parked.promise)?.reason, "cancelled caller's pending admission").toBe(
          cancellation,
        );
        await withinTest(wake.settlement.promise, signal);
        expect(tryClaimSessionControllerTask(resume)).toBeDefined();
        expect(context.dedupe.size).toBe(0);
      } finally {
        caller.abort(cancellation);
        recovery.reject(cancellation);
        if (resume.claim) {
          releaseSessionControllerClaim(resume.claim);
        }
        retireSessionControllerInput(wake);
        retireSessionControllerInput(resume);
        await Promise.allSettled([delivery, wake.settlement.promise, resume.settlement.promise]);
      }
    });
  },
);
