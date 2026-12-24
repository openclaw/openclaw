import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { admitModelTurn, completionConfig } from "../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { FailoverError } from "../agents/failover/error.js";
import {
  appendFailedCandidateAttempt,
  throwFallbackFailureSummary,
} from "../agents/model-fallback-attempt.js";
import type { FallbackAttempt, ModelFallbackCandidate } from "../agents/model-fallback.types.js";
import {
  configureEventState,
  runEventFixture,
} from "../auto-reply/reply/session-event.test-support.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { createChatAbortSignalReason } from "../gateway/chat-abort.js";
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
  { id: "aggregate_401_routed", target: named, route: sendAlert, final: "status" },
  { id: "formatted_401_routed", target: named, route: sendAlert, final: "status" },
  { id: "aggregate_401_owner", target: named, owner: true, final: "status" },
  { id: "aggregate_401_unrouted", target: named, oneShot: true, final: "status" },
  { id: "aggregate_oauth_routed", target: named, route: sendAlert, final: "oauth" },
  { id: "aggregate_oauth_unrouted", target: named, final: "oauth" },
  { id: "aggregate_unmarked_routed", target: named, route: sendAlert, final: "unmarked" },
  { id: "aggregate_typed_key_owner", target: named, owner: true, oneShot: true, final: "key" },
  { id: "aggregate_webhook", target: named, route: webhook, final: "status" },
  { id: "revoked_owner", target: named, owner: true, final: "key", revoked: true },
  { id: "revoked_unrouted_one_shot", target: named, oneShot: true, final: "key", revoked: true },
  {
    id: "revoked_owner_one_shot",
    target: named,
    owner: true,
    oneShot: true,
    final: "key",
    revoked: true,
  },
  {
    id: "revoked_routed_one_shot",
    target: named,
    route: sendAlert,
    oneShot: true,
    final: "key",
    revoked: true,
  },
  {
    id: "revoked_webhook_one_shot",
    target: named,
    route: webhook,
    oneShot: true,
    final: "key",
    revoked: true,
  },
  {
    id: "revoked_disabled_recurring",
    target: named,
    route: sendAlert,
    disabled: true,
    final: "key",
    revoked: true,
  },
] as const;

type FinalAttempt = "status" | "oauth" | "unmarked" | "key";

function authFallbackError(final: FinalAttempt): FailoverError {
  const candidates: ModelFallbackCandidate[] = [
    {
      provider: "anthropic",
      model: "early-fixture",
      routeOrigin: "requested",
      routeResolution: "resolved",
    },
    {
      provider: "openai",
      model: "final-fixture",
      routeOrigin: "configured-fallback",
      routeResolution: "resolved",
    },
  ];
  const [first, last] = candidates;
  const earlier = "OAuth token refresh failed for anthropic: invalid_grant. Please sign in again.";
  const finalOAuth = "OAuth token refresh failed for openai: invalid_grant. Please sign in again.";
  const terminalText =
    final === "oauth"
      ? finalOAuth
      : final === "status"
        ? "401 Unauthorized"
        : "401: invalid API key";
  const lastError = new FailoverError(terminalText, {
    reason: "auth_permanent",
    provider: last!.provider,
    model: last!.model,
    status: 401,
    ...(final === "key" ? { code: "invalid_api_key" } : {}),
    ...(final === "oauth" ? { authMode: "oauth" } : {}),
    rawError: final === "oauth" || final === "status" ? terminalText : undefined,
  });
  const attempts: FallbackAttempt[] = [];
  appendFailedCandidateAttempt({
    attempts,
    candidate: first!,
    error: new FailoverError(earlier, {
      reason: "auth_permanent",
      provider: first!.provider,
      model: first!.model,
      status: 401,
      authMode: "oauth",
      rawError: earlier,
    }),
  });
  appendFailedCandidateAttempt({ attempts, candidate: last!, error: lastError });
  try {
    return throwFallbackFailureSummary({
      attempts,
      candidates,
      lastError,
      label: "models",
      formatAttempt: ({ provider, model: modelId, error }) =>
        provider + "/" + modelId + ": " + error,
    });
  } catch (error) {
    if (!(error instanceof FailoverError)) {
      throw error;
    }
    return error;
  }
}

it("keeps typed terminal auth recovery through session-bound Cron dispatches", ({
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
    let formattedFallback: string | undefined;
    const runSessionEvent = vi.fn<NonNullable<CronServiceDeps["runSessionEvent"]>>(
      async (request) => {
        const result = await runGatewayCronSessionEvent(request, resolveCronTarget, storePath);
        // Exercise a formatted diagnostic at Cron's input without replacing the real terminal receipt.
        return request.job.name === "formatted_401_routed"
          ? { ...result, error: expectDefined(formattedFallback, "formatted fallback diagnostic") }
          : result;
      },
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
        const final = "final" in spec ? spec.final : undefined;
        model.mockImplementationOnce(async (params) => {
          await admitModelTurn(params);
          if ("revoked" in spec) {
            expectDefined(params.replyOperation, "synthetic reply owner").abort(
              createChatAbortSignalReason("auth-revoked", "rpc"),
            );
          }
          if (final) {
            const error = authFallbackError(final);
            if (spec.id === "formatted_401_routed") {
              formattedFallback = error.message;
            }
            throw error;
          }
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
          enabled: !("disabled" in spec),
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
          ...("owner" in spec ? { owner: { agentId: "main", sessionKey: namedKey } } : {}),
          ...("route" in spec ? { failureAlert: spec.route } : {}),
        });
        const runMode = "revoked" in spec && oneShot ? "due" : "force";
        await expect(cron.run(job.id, runMode)).resolves.toEqual({ ok: true, ran: true });
        expect(runSessionEvent).toHaveBeenCalledOnce();
        const settled = await runSessionEvent.mock.results[0]!.value;
        const saved = expectDefined(cron.getJob(job.id), "settled Cron job");
        const reason = final ? "auth_permanent" : "auth";
        expect(settled).toMatchObject({
          status: "error",
          executionStarted: true,
          errorClassification: { kind: "reason", reason },
        });
        expect(saved.state.lastErrorReason).toBe(reason);
        if ("revoked" in spec) {
          expect(settled.terminalAuthRecovery, spec.id).toBeUndefined();
          expect(saved.enabled, spec.id).toBe(!oneShot && !("disabled" in spec));
          if (oneShot || "disabled" in spec) {
            expect(saved.state.nextRunAtMs, spec.id).toBeUndefined();
          } else {
            expect(saved.state.nextRunAtMs, spec.id).toBeGreaterThan(now);
          }
        }
        const delivery = "route" in spec;
        let notice;
        if (delivery) {
          expect(sendCronFailureAlert).toHaveBeenCalledOnce();
          expect(enqueueSessionEvent).not.toHaveBeenCalled();
          const alert = alertCallArg(sendCronFailureAlert);
          if (spec.id === "aggregate_oauth_routed") {
            await alert.onDeliverySettled({ delivered: false, status: "not-delivered" });
            expect(enqueueSessionEvent).toHaveBeenCalledWith(
              expect.any(String),
              expect.objectContaining({ plainOnly: true }),
            );
          }
          const { payload, mode, to, channel, runAtMs } = alert;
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
        const spec = expectDefined(
          cases.find(({ id }) => id === notice.id),
          "notice case",
        );
        if (notice.id === "aggregate_webhook") {
          return [];
        }
        const expected =
          "revoked" in spec || notice.id === "ambiguous_401" || notice.id === "webhook_control"
            ? "none"
            : "final" in spec
              ? spec.final === "oauth"
                ? "openai"
                : spec.final === "key"
                  ? "key"
                  : "none"
              : "key";
        const actual = notice.text?.includes(keyHint)
          ? "key"
          : notice.text?.includes("/login anthropic")
            ? "anthropic"
            : notice.text?.includes("/login openai")
              ? "openai"
              : "none";
        return actual === expected ? [] : [{ id: notice.id, actual, expected }];
      });
      expect(mismatches).toEqual([]);
      const incorrectFinality = notices.flatMap((notice) => {
        const spec = expectDefined(
          cases.find(({ id }) => id === notice.id),
          "notice case",
        );
        const isWebhook = "mode" in notice && notice.mode === "webhook";
        const expected = !isWebhook && "oneShot" in spec ? 1 : 0;
        const actual = notice.text?.split("This one-time run has ended.").length ?? 1;
        return actual - 1 === expected ? [] : [{ id: notice.id, actual: actual - 1, expected }];
      });
      expect(incorrectFinality).toEqual([]);
      for (const notice of notices) {
        if (notice.id.startsWith("revoked_") && !("mode" in notice && notice.mode === "webhook")) {
          expect(notice.text).not.toMatch(/sign in|signed in|Models|login|rerun|run it again/i);
          expect(notice.text).toContain("Check automation history for details.");
        }
        if (notice.id === "formatted_401_routed" && "payload" in notice) {
          expect(notice.payload.presentation).toBeUndefined();
        }
        if (notice.id === "aggregate_oauth_routed" && "payload" in notice) {
          expect(notice.payload.presentation).toMatchObject({
            blocks: [
              {
                type: "buttons",
                buttons: [{ action: { type: "command", command: "/login openai" } }],
              },
            ],
          });
        }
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
