import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { admitModelTurn, completionConfig } from "../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { FailoverError } from "../agents/failover/error.js";
import {
  configureEventState,
  runEventFixture,
} from "../auto-reply/reply/session-event.test-support.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  admitGatewayCronOccurrence,
  runGatewayCronSessionEvent,
} from "../gateway/server-cron-event-dispatch.js";
import { createGatewayCronTargetResolver } from "../gateway/server-cron-targets.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { alertCallArg } from "./service.failure-alert.test-helpers.js";
import { CronService } from "./service.js";
import { createNoopLogger } from "./service.test-harness.js";
import type { CronServiceDeps } from "./service/state.js";

// mock-isolation: Replace only model execution; reply ownership, settlement, and Cron stay real.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const keyHint = "Check or replace the provider’s API key under Models in the OpenClaw app.";
const namedKey = "agent:main:synthetic-automation";
const named = "session:agent:main:synthetic-automation";
const sendAlert = { channel: "matrix", to: "!session-alert:matrix-qa.test", after: 1 } as const;
const webhook = { mode: "webhook", to: "https://example.invalid/alerts", after: 1 } as const;
const cases = [
  { id: "named_routed_one_shot", target: named, route: sendAlert, oneShot: true },
  { id: "named_routed_recurring", target: named, route: sendAlert },
  { id: "named_unrouted_one_shot", target: named, oneShot: true },
  { id: "named_unrouted_recurring", target: named },
  { id: "main_agent_turn", target: "main", route: sendAlert },
  { id: "main_system_event", target: "main", route: sendAlert, systemEvent: true },
  { id: "ambiguous_401", target: named, route: sendAlert, ambiguous: true },
  { id: "webhook_control", target: named, route: webhook },
] as const;

it("keeps typed terminal key recovery through session-bound Cron dispatches", ({
  onTestFinished,
}) =>
  runEventFixture("cron-session-key-recovery", onTestFinished, async (state) => {
    const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
    for (const sessionKey of [namedKey, "agent:main:main"]) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        { sessionId: sessionKey.replaceAll(":", "-"), updatedAt: 1 },
      );
    }
    const storePath = state.statePath("cron", "jobs.json");
    const { resolveCronTarget } = createGatewayCronTargetResolver(state.env, { warn() {} });
    const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>();
    const enqueueSessionEvent = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>(
      async () => ({ ok: true }),
    );
    const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>((request) =>
      runGatewayCronSessionEvent(request, resolveCronTarget, storePath),
    );
    const now = Date.UTC(2026, 0, 2);
    const cron = new CronService({
      cronEnabled: true,
      defaultAgentId: "main",
      scheduler: createTestGatewayScheduler(),
      nowMs: () => now,
      storePath,
      log: createNoopLogger(),
      admitScheduledOccurrence: ({ job }) =>
        admitGatewayCronOccurrence(job, () => ({ agentId: "main", cfg })),
      resolveSessionEventTarget: resolveCronTarget,
      runSessionEvent,
      enqueueSessionEvent,
      sendCronFailureAlert,
      enqueueSystemEvent() {},
      runIsolatedAgentJob: async () => {
        throw new Error("Expected the real session-event path");
      },
    });
    const notices = [];
    model.mockReset();
    try {
      await cron.start();
      for (const spec of cases) {
        sendCronFailureAlert.mockClear();
        enqueueSessionEvent.mockClear();
        runSessionEvent.mockClear();
        const ambiguous = "ambiguous" in spec;
        model.mockImplementationOnce(async (params) => {
          await admitModelTurn(params);
          throw new FailoverError("Synthetic provider authentication failed", {
            reason: "auth",
            status: 401,
            ...(ambiguous ? {} : { code: "invalid_api_key" }),
            provider: params.provider,
          });
        });
        const oneShot = "oneShot" in spec;
        const job = await cron.add({
          name: spec.id,
          enabled: true,
          agentId: "main",
          sessionTarget: spec.target,
          schedule: oneShot
            ? { kind: "at", at: new Date(now).toISOString() }
            : { kind: "every", everyMs: 60_000 },
          wakeMode: "now",
          deleteAfterRun: false,
          payload:
            "systemEvent" in spec
              ? { kind: "systemEvent", text: "Synthetic scheduled task" }
              : { kind: "agentTurn", message: "Synthetic scheduled task" },
          delivery: { mode: "none" },
          ...("route" in spec ? { failureAlert: spec.route } : {}),
        });
        await expect(cron.run(job.id, "force")).resolves.toEqual({ ok: true, ran: true });
        expect(runSessionEvent).toHaveBeenCalledOnce();
        const settled = await runSessionEvent.mock.results[0]!.value;
        const saved = expectDefined(cron.getJob(job.id), "settled Cron job");
        expect(settled).toMatchObject({
          status: "error",
          executionStarted: true,
          errorClassification: { kind: "reason", reason: "auth" },
        });
        expect(saved.state.lastErrorReason).toBe("auth");
        const delivery = "route" in spec;
        let notice;
        if (delivery) {
          expect(sendCronFailureAlert).toHaveBeenCalledOnce();
          expect(enqueueSessionEvent).not.toHaveBeenCalled();
          const { payload, mode, to, channel, runAtMs } = alertCallArg(sendCronFailureAlert);
          notice = { text: payload.text, payload, mode, to, channel, runAtMs };
        } else {
          expect(sendCronFailureAlert).not.toHaveBeenCalled();
          expect(enqueueSessionEvent).toHaveBeenCalledOnce();
          const [text, opts] = enqueueSessionEvent.mock.calls[0]!;
          expect(opts?.skipRepairAfterPost).toBe(true);
          notice = {
            text,
            skipRepairAfterPost: opts?.skipRepairAfterPost,
            sessionKey: opts?.sessionKey ?? null,
          };
        }
        notices.push({
          id: spec.id,
          ...notice,
          reason: saved.state.lastErrorReason,
          lastError: saved.state.lastError,
          enabled: saved.enabled,
          nextRunAtMs: saved.state.nextRunAtMs ?? null,
        });
        if (saved.enabled) {
          await cron.update(job.id, { enabled: false });
        }
      }
      expect(model).toHaveBeenCalledTimes(cases.length);
      const mismatches = notices.flatMap((notice) => {
        const expected = notice.id !== "ambiguous_401" && notice.id !== "webhook_control";
        const count = (notice.text?.split(keyHint).length ?? 1) - 1;
        return count === Number(expected) ? [] : [{ id: notice.id, count, expected }];
      });
      expect(mismatches).toEqual([]);
      for (const notice of notices) {
        if (notice.text?.includes(keyHint)) {
          expect(notice.text).not.toMatch(
            /sign in|signed in|\/login|rerun|run it again|invalid_api_key/i,
          );
          if ("payload" in notice) {
            expect(notice.payload.presentation).toBeUndefined();
          }
        }
      }
    } finally {
      cron.stop();
      await drainGlobalSingletonLifecycleState("restart");
      resetSystemEventsForTest();
      model.mockReset();
    }
  }));
