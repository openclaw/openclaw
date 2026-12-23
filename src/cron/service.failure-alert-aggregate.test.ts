import { expect, it, vi } from "vitest";
import { NoUsableProviderAuthSourceError } from "../agents/auth-profiles/selection-error.js";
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
const accountHint = "Check or add a provider account under Models in the OpenClaw app.";
const accountScenarios = ["last_account_missing", "earlier_account_missing"] as const;
const isAccountScenario = (scenario: string): scenario is (typeof accountScenarios)[number] =>
  accountScenarios.some((candidate) => candidate === scenario);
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
const scenarios = {
  last_account_missing: ["status", "account"],
  earlier_account_missing: ["account", "status"],
  key: ["workspace", "key"],
  workspace: ["key", "workspace"],
  status: ["key", "status"],
  unmarked: ["key", "unmarked"],
  oauth_to_typed_key: ["oauth", "unmarked_key"],
  oauth_to_code_only: ["oauth", "unmarked_code_only"],
  single_key: ["key"],
  classified_key: ["key"],
  single_oauth: ["oauth"],
  single_neutral: ["workspace"],
  oauth_to_key: ["oauth", "key"],
  key_to_oauth: ["key", "oauth"],
  oauth_to_neutral: ["oauth", "workspace"],
  neutral_to_oauth: ["workspace", "oauth"],
} as const;
type Scenario = keyof typeof scenarios;
type NoticeCase = {
  id: string;
  surface: "matrix" | "agent-session" | "webhook";
  terminal: boolean;
  scenario: Scenario;
  expected: "key" | "oauth" | "account" | "none";
};
const cases: NoticeCase[] = [
  {
    id: "scheduled_routed_key",
    surface: "matrix",
    terminal: false,
    scenario: "key",
    expected: "key",
  },
  {
    id: "terminal_routed_key",
    surface: "matrix",
    terminal: true,
    scenario: "key",
    expected: "key",
  },
  {
    id: "scheduled_unrouted_key",
    surface: "agent-session",
    terminal: false,
    scenario: "key",
    expected: "key",
  },
  {
    id: "terminal_unrouted_key",
    surface: "agent-session",
    terminal: true,
    scenario: "key",
    expected: "key",
  },
  {
    id: "earlier_key_last_workspace",
    surface: "matrix",
    terminal: false,
    scenario: "workspace",
    expected: "none",
  },
  {
    id: "earlier_key_last_401",
    surface: "agent-session",
    terminal: true,
    scenario: "status",
    expected: "none",
  },
  {
    id: "last_key_text_without_provenance",
    surface: "agent-session",
    terminal: false,
    scenario: "unmarked",
    expected: "none",
  },
  {
    id: "webhook_key_control",
    surface: "webhook",
    terminal: false,
    scenario: "key",
    expected: "none",
  },
];
for (const [scenario, expected] of [
  ["single_key", "key"],
  ["classified_key", "key"],
  ["single_oauth", "oauth"],
  ["single_neutral", "none"],
  ["oauth_to_key", "key"],
  ["key_to_oauth", "oauth"],
  ["oauth_to_neutral", "none"],
  ["neutral_to_oauth", "oauth"],
  ["oauth_to_typed_key", "key"],
  ["oauth_to_code_only", "none"],
] as const) {
  for (const [surface, route] of [
    ["matrix", "routed"],
    ["agent-session", "unrouted"],
  ] as const) {
    for (const [terminal, schedule] of [
      [false, "scheduled"],
      [true, "terminal"],
    ] as const) {
      cases.push({
        id: scenario + "_" + route + "_" + schedule,
        surface,
        terminal,
        scenario,
        expected,
      });
    }
  }
}
for (const scenario of accountScenarios) {
  for (const surface of ["matrix", "agent-session", "webhook"] as const) {
    cases.push({
      id: scenario + "_" + surface,
      surface,
      terminal: false,
      scenario,
      expected: scenario === "last_account_missing" && surface !== "webhook" ? "account" : "none",
    });
  }
}
cases.push({
  id: "webhook_mixed_oauth_control",
  surface: "webhook",
  terminal: false,
  scenario: "oauth_to_neutral",
  expected: "none",
});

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

const oauthError = "OAuth token refresh failed for openai: invalid_grant. Please sign in again.";
const loginHint =
  "Your model provider needs a new login. Send /login openai from a private chat or the OpenClaw app.";

function failWithSummary(scenario: Scenario): never {
  const attempts: FallbackAttempt[] = [];
  const routeCases = scenarios[scenario];
  let lastError: FailoverError | undefined;
  for (const [i, kind] of routeCases.entries()) {
    const candidate = models[i];
    if (!candidate) {
      throw new Error("Expected a synthetic fallback candidate");
    }
    const message =
      kind === "workspace"
        ? "403: deactivated workspace"
        : kind === "status"
          ? "401 Unauthorized"
          : kind === "oauth"
            ? oauthError
            : apiKeyError;
    const classifiedKey = scenario === "classified_key";
    lastError = new FailoverError(
      scenario === "single_key" || classifiedKey
        ? "The model provider rejected your API key."
        : message,
      {
        reason: classifiedKey ? "auth" : "auth_permanent",
        ...(classifiedKey || kind === "unmarked_key" || kind === "unmarked_code_only"
          ? { code: "invalid_api_key" }
          : {}),
        provider: candidate.provider,
        model: candidate.model,
        status: kind === "workspace" ? 403 : kind === "unmarked_code_only" ? undefined : 401,
        rawError: kind.startsWith("unmarked") || classifiedKey ? undefined : message,
        ...(kind === "oauth" ? { authMode: "oauth" } : {}),
      },
    );
    appendFailedCandidateAttempt({ attempts, candidate, error: lastError });
  }
  try {
    throwFallbackFailureSummary({
      attempts,
      candidates: models.slice(0, routeCases.length),
      lastError,
      label: "models",
      formatAttempt: ({ provider, model, error, reason }) =>
        provider + "/" + model + ": " + error + (reason ? " (" + reason + ")" : ""),
    });
  } catch (error) {
    if (scenario === "single_key" || scenario === "classified_key") {
      expect(error).toBe(lastError);
      expect(lastError?.attempts).toBeUndefined();
      throw new Error("The model provider rejected your API key.", { cause: error });
    }
    throw error;
  }
}

async function failWithAccountFallback(scenario: (typeof accountScenarios)[number]) {
  const { runWithModelFallback } = await vi.importActual<
    typeof import("../agents/model-fallback-runner.js")
  >("../agents/model-fallback-runner.js");
  const routes: string[] = [];
  try {
    await runWithModelFallback({
      cfg: undefined,
      provider: models[0]!.provider,
      model: models[0]!.model,
      fallbacksOverride: [models[1]!.provider + "/" + models[1]!.model],
      skipAuthProfileRuntime: true,
      run: async (provider, model) => {
        const kind = scenarios[scenario][routes.length];
        routes.push(provider + "/" + model);
        const missing = kind === "account";
        const message = missing ? 'No API key found for provider "openai".' : "401 Unauthorized";
        throw new FailoverError(message, {
          provider,
          model,
          reason: "auth_permanent",
          status: 401,
          rawError: message,
          ...(missing ? { cause: new NoUsableProviderAuthSourceError(message) } : {}),
        });
      },
    });
  } catch (error) {
    expect(routes).toEqual(models.map(({ provider, model }) => provider + "/" + model));
    throw error;
  }
  throw new Error("Expected the real fallback runner to exhaust both candidates");
}

async function collectAggregateNotices() {
  vi.useRealTimers();
  const outcomes = new Map<Scenario, RunCronAgentTurnResult>();
  for (const last of Object.keys(scenarios) as Scenario[]) {
    harness.resolveCronSessionMock.mockReturnValue(
      harness.makeCronSession({
        sessionEntry: harness.makeCronSessionEntry({ sessionId: "aggregate-" + last }),
      }),
    );
    harness.runWithModelFallbackMock.mockImplementationOnce(async () =>
      isAccountScenario(last) ? await failWithAccountFallback(last) : failWithSummary(last),
    );
    const outcome = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({ sessionKey: "cron:aggregate-" + last }),
    );
    expect(outcome, last + ": " + outcome.error).toMatchObject({
      status: "error",
      errorClassification: {
        kind: "reason",
        reason: last === "classified_key" ? "auth" : "auth_permanent",
      },
    });
    if (last === "classified_key") {
      expect(outcome.terminalAuthRecovery).toEqual({ kind: "api-key-rejected" });
    }
    if (scenarios[last].length === 2) {
      expect(outcome.error).toContain("All models failed (2): ");
    } else if (last === "single_key") {
      expect(outcome.error).toBe("The model provider rejected your API key.");
    } else if (last === "classified_key") {
      expect(outcome.error).toBe("The model provider rejected your API key. | invalid_api_key");
    }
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
        const outcome = outcomes.get(item.scenario);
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
        expect(state?.state.lastErrorReason).toBe(
          item.scenario === "classified_key" ? "auth" : "auth_permanent",
        );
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

it("uses only the selected terminal credential failure through the real Cron catch", async () => {
  const captures = await collectAggregateNotices();
  const humanNotices = captures.filter((row) => row.surface !== "webhook");
  const mismatches = humanNotices.flatMap((row) => {
    const item = cases.find((entry) => entry.id === row.id);
    if (!item || !row.text) {
      throw new Error("Missing notice for " + row.id);
    }
    const guidance = row.text
      .split("\n")
      .find((line) => line === keyHint || line === loginHint || line === accountHint);
    const expected =
      item.expected === "key"
        ? keyHint
        : item.expected === "oauth"
          ? loginHint
          : item.expected === "account"
            ? accountHint
            : undefined;
    return guidance === expected
      ? []
      : [{ id: row.id, guidance: guidance ?? null, expected: expected ?? null }];
  });
  expect(mismatches).toEqual([]);
  for (const row of humanNotices) {
    const item = cases.find((entry) => entry.id === row.id);
    expect(row.text).not.toContain(apiKeyError);
    if (item?.expected === "account") {
      expect(row.text).toContain("This automation is still scheduled.");
      expect(row.text).not.toMatch(/sign in|\/login|rerun|run it again/i);
    }
    if (item?.scenario === "classified_key") {
      expect(row.text?.split(keyHint)).toHaveLength(2);
      expect(row.text).not.toMatch(
        /sign in|signed in|\/login|rerun|run it again|check the provider account|invalid_api_key/i,
      );
    }
    if (row.surface === "matrix" && item?.expected === "oauth") {
      expect(row.payload?.presentation).toMatchObject({
        blocks: [
          { type: "buttons", buttons: [{ action: { type: "command", command: "/login openai" } }] },
        ],
      });
    } else {
      expect(row.payload?.presentation).toBeUndefined();
    }
  }
}, 40_000);
