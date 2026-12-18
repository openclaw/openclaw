import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { coerceToFailoverError, FailoverError } from "../agents/failover-error.js";
import { makeIsolatedAgentParamsFixture } from "./isolated-agent/job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./isolated-agent/run.suite-helpers.js";
import * as harness from "./isolated-agent/run.test-harness.js";
import type { RunCronAgentTurnResult } from "./isolated-agent/run.types.js";
import { alertCallArg, setupFailureAlertSuite } from "./service.failure-alert.test-helpers.js";
import type { CronService } from "./service.js";

const runCronIsolatedAgentTurn = await harness.loadRunCronIsolatedAgentTurn();
setupRunCronIsolatedAgentTurnSuite();
const { withFailureAlertCron } = setupFailureAlertSuite();

const inputs = {
  auth: [
    { status: 401, message: "Unauthorized" },
    "auth",
    "OpenClaw didn’t have the access this automation needed.",
  ],
  proxy: [
    new Error("Proxy notice: Status: Internal Server Error; code:500"),
    "timeout",
    "The run was interrupted before it finished.",
  ],
  warming: [
    new Error("ModelNotReadyException"),
    "overloaded",
    "The model wasn’t available to finish this run.",
  ],
  unavailable: [
    { status: 404, message: "Not Found" },
    "model_not_found",
    "OpenClaw couldn’t use this automation’s model.",
  ],
  limited: [
    { status: 429, message: "Too Many Requests" },
    "rate_limit",
    "A rate limit interrupted the model request.",
  ],
  certificate: [
    new FailoverError("Synthetic certificate failure", { reason: "tls_certificate" }),
    "tls_certificate",
    "OpenClaw couldn’t verify the model provider’s security certificate.",
  ],
  format: [
    new FailoverError("Synthetic unusable reply", { reason: "format" }),
    "format",
    "OpenClaw couldn’t get a usable reply.",
  ],
  missing_detail: [
    new Error("Unknown error (no error details in response)"),
    "no_error_details",
    "The run failed without reporting a cause.",
  ],
} as const;
type Input = keyof typeof inputs;
const route = { channel: "matrix", to: "!automation-neutral:matrix-qa.test", after: 1 } as const;
const webhook = { mode: "webhook", to: "https://example.invalid/alerts", after: 1 } as const;
const cases = [
  { id: "auth_unrouted_recurring", input: "auth" },
  { id: "auth_unrouted_one_shot", input: "auth", oneShot: true },
  { id: "auth_owner", input: "auth", owner: true },
  { id: "auth_routed", input: "auth", destination: route },
  { id: "auth_owner_one_shot", input: "auth", owner: true, oneShot: true },
  { id: "auth_routed_one_shot", input: "auth", destination: route, oneShot: true },
  { id: "auth_webhook_one_shot", input: "auth", destination: webhook, oneShot: true },
  { id: "auth_webhook", input: "auth", destination: webhook },
  { id: "proxy_recurring", input: "proxy", destination: route },
  { id: "proxy_one_shot", input: "proxy", oneShot: true, destination: route },
  { id: "proxy_webhook", input: "proxy", destination: webhook },
  { id: "warming", input: "warming", destination: route },
  { id: "generic_404", input: "unavailable", destination: route },
  { id: "generic_429", input: "limited", destination: route },
  { id: "terminal_429", input: "limited", oneShot: true, destination: route },
  { id: "terminal_429_webhook", input: "limited", oneShot: true, destination: webhook },
  { id: "disabled_429", input: "limited", disabled: true, destination: route },
  { id: "certificate", input: "certificate", destination: route },
  { id: "format", input: "format", destination: route },
  { id: "missing_detail", input: "missing_detail", destination: route },
  { id: "legacy_auth", input: "legacy", oneShot: true },
] as const;

type FinishedJob = NonNullable<ReturnType<CronService["getJob"]>>;
type NoticeCapture = Pick<FinishedJob["state"], "lastError" | "consecutiveErrors"> &
  Partial<
    Pick<ReturnType<typeof alertCallArg>, "payload" | "mode" | "to" | "channel" | "runAtMs">
  > & {
    id: (typeof cases)[number]["id"];
    text?: string;
    enabled: FinishedJob["enabled"];
    reason: FinishedJob["state"]["lastErrorReason"];
    nextRunAtMs: number | null;
    firedAt: number[];
    sessionKey?: string | null;
    skipRepairAfterPost?: true;
  };

it("uses only supported access and interruption facts in real failure alerts", async () => {
  vi.useRealTimers();
  const outcomes = new Map<Input | "legacy", RunCronAgentTurnResult>();
  for (const input of Object.keys(inputs) as Input[]) {
    const [failure, reason] = inputs[input];
    const error = expectDefined(
      coerceToFailoverError(failure, { provider: "openai", model: "fixture" }),
      input,
    );
    expect(error.reason).toBe(reason);
    if (input === "proxy") {
      expect(error.timeout).toBeUndefined();
    }
    harness.resolveCronSessionMock.mockReturnValue(
      harness.makeCronSession({
        sessionEntry: harness.makeCronSessionEntry({ sessionId: "neutral-" + input }),
      }),
    );
    harness.runWithModelFallbackMock.mockRejectedValueOnce(error);
    const outcome = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({ sessionKey: "cron:neutral-" + input }),
    );
    expect(outcome).toMatchObject({
      status: "error",
      errorClassification: { kind: "reason", reason },
    });
    if (input === "auth") {
      expect(outcome.terminalAuthRecovery).toEqual({ kind: "none" });
    }
    outcomes.set(input, outcome);
  }
  outcomes.set("legacy", {
    status: "error",
    error: "Sign in again.",
    errorClassification: { kind: "reason", reason: "auth" },
  });
  vi.useFakeTimers();
  const now = Date.UTC(2026, 0, 3);
  vi.setSystemTime(now);
  const notices: NoticeCapture[] = [];
  await withFailureAlertCron(
    {},
    async ({
      cron,
      addJob,
      runIsolatedAgentJob,
      sendCronFailureAlert,
      enqueueSessionEvent,
      runCronFailureRepair,
    }) => {
      for (const spec of cases) {
        vi.setSystemTime(now);
        sendCronFailureAlert.mockClear();
        enqueueSessionEvent.mockClear();
        const outcome = expectDefined(outcomes.get(spec.input), spec.id);
        runIsolatedAgentJob.mockResolvedValue(outcome);
        const job = await addJob(spec.id, {
          delivery: { mode: "none" },
          schedule:
            "oneShot" in spec
              ? { kind: "at", at: new Date(now).toISOString() }
              : { kind: "every", everyMs: 600_000 },
          deleteAfterRun: false,
          ...("disabled" in spec ? { enabled: false } : {}),
          ...("destination" in spec ? { failureAlert: spec.destination } : {}),
          ...("owner" in spec
            ? { owner: { agentId: "main", sessionKey: "agent:main:synthetic-owner" } }
            : {}),
        });
        const firedAt = [];
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt > 0) {
            vi.setSystemTime(
              expectDefined(cron.getJob(job.id)?.state.nextRunAtMs, spec.id + " scheduled retry"),
            );
          }
          firedAt.push(Date.now());
          await expect(cron.run(job.id, attempt === 0 ? "force" : "due")).resolves.toEqual({
            ok: true,
            ran: true,
          });
          if (sendCronFailureAlert.mock.calls.length || enqueueSessionEvent.mock.calls.length) {
            break;
          }
        }
        const saved = expectDefined(cron.getJob(job.id), spec.id + " completed state");
        const sent = "destination" in spec;
        let capture;
        if (sent) {
          expect(sendCronFailureAlert).toHaveBeenCalledOnce();
          expect(enqueueSessionEvent).not.toHaveBeenCalled();
          const { payload, mode, to, channel, runAtMs } = alertCallArg(sendCronFailureAlert);
          capture = { text: payload.text, payload, mode, to, channel, runAtMs };
        } else {
          expect(sendCronFailureAlert).not.toHaveBeenCalled();
          expect(enqueueSessionEvent).toHaveBeenCalledOnce();
          const [text, opts] = enqueueSessionEvent.mock.calls[0]!;
          expect(opts?.skipRepairAfterPost).toBe(true);
          capture = {
            text,
            sessionKey: opts?.sessionKey ?? null,
            skipRepairAfterPost: opts?.skipRepairAfterPost,
          };
        }
        notices.push({
          id: spec.id,
          ...capture,
          enabled: saved.enabled,
          reason: saved.state.lastErrorReason,
          lastError: saved.state.lastError,
          consecutiveErrors: saved.state.consecutiveErrors,
          nextRunAtMs: saved.state.nextRunAtMs ?? null,
          firedAt,
        });
        if (saved.enabled) {
          await cron.update(job.id, { enabled: false });
        }
      }
      expect(runCronFailureRepair).not.toHaveBeenCalled();
    },
  );
  const mismatches = notices.flatMap((notice) => {
    const spec = expectDefined(
      cases.find((row) => row.id === notice.id),
      "notice fixture",
    );
    if (notice.mode === "webhook") {
      return [];
    }
    const expected =
      spec.input === "legacy"
        ? "This one-time run has ended; sign in, then run it again."
        : inputs[spec.input][2];
    return notice.text?.includes(expected) ? [] : [{ id: spec.id, actual: notice.text, expected }];
  });
  expect(mismatches).toEqual([]);
  for (const notice of notices) {
    const spec = expectDefined(
      cases.find((row) => row.id === notice.id),
      "notice fixture",
    );
    if ("oneShot" in spec || "disabled" in spec) {
      expect(notice.enabled, notice.id).toBe(false);
      expect(notice.nextRunAtMs, notice.id).toBeNull();
    }
    if (notice.mode === "webhook") {
      expect(notice.text, notice.id).not.toMatch(
        /Check automation history|This one-time run has ended/,
      );
      continue;
    }
    if (notice.id.startsWith("auth_")) {
      expect(notice.text?.includes("This one-time run has ended."), notice.id).toBe(
        "oneShot" in spec,
      );
      expect(notice.text).not.toMatch(/sign in|signed in|\/login|run it again/i);
    }
    if (["proxy", "warming", "certificate", "format"].includes(spec.input)) {
      expect(notice.text?.match(/Check automation history/g), notice.id).toHaveLength(1);
    }
    if (spec.input === "limited") {
      if (notice.id === "generic_429") {
        expect(notice.nextRunAtMs).not.toBeNull();
        expect(notice.text).toContain("Next run:");
        expect(notice.text).not.toContain("Check automation history");
      } else {
        expect(notice.nextRunAtMs).toBeNull();
        expect(notice.text).not.toContain("Next run:");
        expect(notice.text).toContain("Check automation history to see where it stopped.");
        expect(notice.text).not.toMatch(/retry|run it again|OpenClaw will/i);
      }
    }
    if (notice.id.startsWith("proxy_")) {
      expect(notice.text).not.toMatch(/ran out of time|timed out|deadline/i);
    }
  }
}, 30_000);
