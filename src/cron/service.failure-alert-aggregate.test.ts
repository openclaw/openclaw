import { expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover-error.js";
import {
  appendFailedCandidateAttempt,
  throwFallbackFailureSummary,
} from "../agents/model-fallback-attempt.js";
import type { FallbackAttempt, ModelFallbackCandidate } from "../agents/model-fallback.types.js";
import { makeIsolatedAgentParamsFixture } from "./isolated-agent/job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./isolated-agent/run.suite-helpers.js";
import * as harness from "./isolated-agent/run.test-harness.js";
import type { RunCronAgentTurnResult } from "./isolated-agent/run.types.js";
import { alertCallArg, setupFailureAlertSuite } from "./service.failure-alert.test-helpers.js";

const runCronIsolatedAgentTurn = await harness.loadRunCronIsolatedAgentTurn();
setupRunCronIsolatedAgentTurnSuite();
const { withFailureAlertCron } = setupFailureAlertSuite();
const apiKeyError = "401: authentication failed (status=503): api key revoked";
const keyHint = "Check or replace the provider’s API key under Models in the OpenClaw app.";
const models: ModelFallbackCandidate[] = [
  { provider: "openai", model: "gpt-5.4", routeOrigin: "requested", routeResolution: "resolved" },
  {
    provider: "openai",
    model: "gpt-5.4-mini",
    routeOrigin: "configured-fallback",
    routeResolution: "resolved",
  },
];
const cases = [
  { id: "scheduled_routed_key", surface: "matrix", terminal: false, last: "key" },
  { id: "terminal_routed_key", surface: "matrix", terminal: true, last: "key" },
  { id: "scheduled_unrouted_key", surface: "agent-session", terminal: false, last: "key" },
  { id: "terminal_unrouted_key", surface: "agent-session", terminal: true, last: "key" },
  { id: "earlier_key_last_workspace", surface: "matrix", terminal: false, last: "workspace" },
  { id: "earlier_key_last_401", surface: "agent-session", terminal: true, last: "status" },
  {
    id: "last_key_text_without_provenance",
    surface: "agent-session",
    terminal: false,
    last: "unmarked",
  },
  { id: "webhook_key_control", surface: "webhook", terminal: false, last: "key" },
] as const;

type AggregateCapture = {
  id: string;
  surface: (typeof cases)[number]["surface"];
  reason?: string;
  enabled?: boolean;
  nextRunAtMs: number | null;
  recordedError?: string;
  executionStarted?: boolean;
  text?: string;
  skipRepairAfterPost?: true;
  sessionKey?: string | null;
} & Partial<
  Pick<ReturnType<typeof alertCallArg>, "payload" | "mode" | "to" | "channel" | "runAtMs">
>;

function failWithSummary(last: (typeof cases)[number]["last"]) {
  const attempts: FallbackAttempt[] = [];
  const [firstModel, lastModel] = models;
  if (!firstModel || !lastModel) {
    throw new Error("Expected two fallback routes");
  }
  const failure = (
    model: ModelFallbackCandidate,
    message: string,
    status: number,
    providerDiagnostic = true,
  ) =>
    new FailoverError(message, {
      reason: "auth_permanent",
      provider: model.provider,
      model: model.model,
      status,
      rawError: providerDiagnostic ? message : undefined,
    });
  const first = failure(
    firstModel,
    last === "key" ? "403: deactivated workspace" : apiKeyError,
    last === "key" ? 403 : 401,
  );
  const latest = failure(
    lastModel,
    last === "workspace"
      ? "403: deactivated workspace"
      : last === "status"
        ? "401 Unauthorized"
        : apiKeyError,
    last === "workspace" ? 403 : 401,
    last !== "unmarked",
  );
  appendFailedCandidateAttempt({ attempts, candidate: firstModel, error: first });
  appendFailedCandidateAttempt({ attempts, candidate: lastModel, error: latest });
  expect(attempts.at(-1)).toMatchObject({ reason: "auth_permanent", status: latest.status });
  expect(attempts.at(-1)?.errorIsProviderDiagnostic).toBe(last === "unmarked" ? undefined : true);
  return throwFallbackFailureSummary({
    attempts,
    candidates: models,
    lastError: latest,
    label: "models",
    formatAttempt: ({ provider, model, error, reason }) =>
      provider + "/" + model + ": " + error + (reason ? " (" + reason + ")" : ""),
  });
}

async function collectAggregateNotices() {
  vi.useRealTimers();
  const outcomes = new Map<(typeof cases)[number]["last"], RunCronAgentTurnResult>();
  for (const last of ["key", "workspace", "status", "unmarked"] as const) {
    harness.resolveCronSessionMock.mockReturnValue(
      harness.makeCronSession({
        sessionEntry: harness.makeCronSessionEntry({ sessionId: "aggregate-" + last }),
      }),
    );
    harness.runWithModelFallbackMock.mockImplementationOnce(async () => failWithSummary(last));
    const outcome = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({ sessionKey: "cron:aggregate-" + last }),
    );
    expect(outcome, last + ": " + outcome.error).toMatchObject({
      status: "error",
      errorClassification: { kind: "reason", reason: "auth_permanent" },
    });
    expect(outcome.error).toContain("All models failed (2): ");
    outcomes.set(last, outcome);
  }
  vi.useFakeTimers();
  const now = Date.UTC(2026, 0, 1);
  vi.setSystemTime(now);
  const captures: AggregateCapture[] = [];
  await withFailureAlertCron(
    {},
    async ({ cron, addJob, sendCronFailureAlert, enqueueSessionEvent, runIsolatedAgentJob }) => {
      for (const item of cases) {
        sendCronFailureAlert.mockClear();
        enqueueSessionEvent.mockClear();
        const outcome = outcomes.get(item.last);
        if (!outcome?.error) {
          throw new Error("Missing real Cron catch result");
        }
        runIsolatedAgentJob.mockResolvedValueOnce(outcome);
        const job = await addJob(item.id, {
          delivery: { mode: "none" },
          ...(item.terminal
            ? { schedule: { kind: "at", at: new Date(now).toISOString() }, deleteAfterRun: false }
            : {}),
          ...(item.surface === "matrix"
            ? {
                failureAlert: {
                  channel: "matrix",
                  to: "!automation-access:matrix-qa.test",
                  after: 1,
                },
              }
            : {}),
          ...(item.surface === "webhook"
            ? { failureAlert: { mode: "webhook", to: "https://example.invalid/alerts", after: 1 } }
            : {}),
        });
        await expect(cron.run(job.id, "force")).resolves.toEqual({ ok: true, ran: true });
        const state = cron.getJob(job.id);
        expect(state?.state.lastErrorReason).toBe("auth_permanent");
        expect(state?.enabled).toBe(!item.terminal);
        expect(state?.state.nextRunAtMs ?? null).toBe(item.terminal ? null : now + 60_000);
        expect(state?.state.lastError).toBe(outcome.error);
        const facts = {
          id: item.id,
          surface: item.surface,
          reason: state?.state.lastErrorReason,
          enabled: state?.enabled,
          nextRunAtMs: state?.state.nextRunAtMs ?? null,
          recordedError: state?.state.lastError,
          executionStarted: outcome.executionStarted,
        };
        if (item.surface === "agent-session") {
          expect(sendCronFailureAlert).not.toHaveBeenCalled();
          expect(enqueueSessionEvent).toHaveBeenCalledOnce();
          const [text, opts] = enqueueSessionEvent.mock.calls[0]!;
          expect(opts?.skipRepairAfterPost).toBe(true);
          captures.push({
            ...facts,
            text,
            skipRepairAfterPost: opts?.skipRepairAfterPost,
            sessionKey: opts?.sessionKey ?? null,
          });
        } else {
          expect(enqueueSessionEvent).not.toHaveBeenCalled();
          expect(sendCronFailureAlert).toHaveBeenCalledOnce();
          const { payload, mode, to, channel, runAtMs } = alertCallArg(sendCronFailureAlert);
          captures.push({ ...facts, text: payload.text, payload, mode, to, channel, runAtMs });
        }
        await cron.update(job.id, { enabled: false });
      }
    },
  );
  return captures;
}

it("retains key recovery only for the final provider rejection through the real Cron catch", async () => {
  const captures = await collectAggregateNotices();
  for (const [i, { text, id, surface }] of captures.entries()) {
    if (surface === "webhook") {
      expect(text).toContain("Cause: auth_permanent");
      expect(text).toContain("Last error: All models failed (2):");
      expect(text).not.toContain(keyHint);
    } else {
      expect(text, id).toBe(
        [
          surface === "agent-session"
            ? '⚠️ Automation "' + id + '" failed.'
            : 'Automation "' + id + '" failed',
          "OpenClaw didn’t have the access this automation needed.",
          "Check automation history for details.",
          ...(i < 4 ? [keyHint] : []),
        ].join("\n"),
      );
    }
  }
}, 60_000);
