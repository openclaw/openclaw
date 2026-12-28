import { describe, expect, it, vi } from "vitest";
import { AUTH_INVALID_TOKEN_USER_TEXT } from "../agents/failover/user-copy.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { cronScriptFailureMetadata } from "./script-failure.js";
import {
  alertCallArg,
  createTelegramDelivery,
  expectAlertFields,
  expectAlertTextContaining,
  setupFailureAlertSuite,
} from "./service.failure-alert.test-helpers.js";
import type { CronFailureNotificationDetail } from "./types.js";

const privateError = "TOKEN=opaque /private/path command --secret provider body stack";
const timeoutFailure = { status: "error", error: "timeout", provider: "anthropic" } as const;
const oauthRefreshFailure = {
  status: "error",
  provider: "openai",
  errorClassification: { kind: "reason", reason: "auth_permanent" },
  error:
    'FailoverError: OAuth token refresh failed for openai: OpenAI Codex token refresh failed (401): {"error":{"message":"Your session has ended. Please log in again.","type":"invalid_request_error"}}',
} as const;
const telegramRoute = { channel: "telegram", to: "19098680" };

const { withFailureAlertCron } = setupFailureAlertSuite();

it("passes an explicit failure thread to the delivery hook", () =>
  withAlerts(async ({ addJob, runJob, sendCronFailureAlert }) => {
    const job = await addJob("threaded failure", {
      failureAlert: { ...telegramRoute, threadId: 42 },
    });
    await runJob(job, 1, timeoutFailure);
    expect(sendCronFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ ...telegramRoute, threadId: 42 }),
    );
  }));
type AlertParams = Parameters<typeof withFailureAlertCron>;
type AlertContext = Parameters<AlertParams[1]>[0];
type RunResult = NonNullable<AlertParams[0]["runResult"]>;
type AlertCase = AlertContext & {
  runJob: (job: { id: string }, count: number, result?: RunResult) => Promise<void>;
};

function skipped(
  error: string,
  source: "model-preflight" | "cron-preflight" = "model-preflight",
): RunResult {
  return {
    status: "skipped",
    error,
    diagnostics: {
      entries: [{ ts: Date.now(), source, severity: "warn", message: error }],
    },
  };
}

function withAlerts(run: (context: AlertCase) => Promise<void>, options: AlertParams[0] = {}) {
  return withFailureAlertCron(
    {
      failureAlert: { enabled: true, after: 1 },
      ...options,
    },
    (context) =>
      run({
        ...context,
        addJob: (name, overrides) =>
          context.addJob(name, { delivery: createTelegramDelivery(), ...overrides }),
        runJob: async (job, count, result) => {
          if (result) {
            context.runIsolatedAgentJob.mockResolvedValue(result);
          }
          await context.cron.run(job.id, "force");
          expect(context.sendCronFailureAlert).toHaveBeenCalledTimes(count);
        },
      }),
  );
}

describe("CronService failure alerts", () => {
  const move = { to: "-1002222222222", threadId: 77 };
  it.each([
    { name: "inherited recipient", sentTopic: 77 },
    { name: "owned job", owned: true, sentTopic: 77 },
    {
      name: "owned job without a new topic",
      owned: true,
      delivery: { to: move.to },
      sentTopic: undefined,
    },
    {
      name: "owned job with an encoded topic",
      owned: true,
      delivery: { to: `${move.to}:topic:77` },
      sentTopic: undefined,
    },
    { name: "unrelated default topic", defaultTopic: 99, sentTopic: 77 },
    {
      name: "default topic with an encoded destination",
      delivery: { to: `${move.to}:topic:77` },
      defaultTopic: 99,
      owned: true,
      sentTopic: undefined,
    },
    {
      name: "default topic with a topicless destination",
      delivery: { to: move.to },
      defaultTopic: 99,
      owned: true,
      sentTopic: undefined,
    },
    {
      name: "same chat with a different encoded announcement topic",
      delivery: { to: "-1001111111111:topic:77" },
      sentTopic: 41,
    },
    { name: "separate alert account", accountId: "alerts", sentTopic: 77 },
    { name: "replacement topic", replacement: 88, sentTopic: 88 },
    {
      name: "global failure recipient",
      failureTo: "channel:333333333333333333",
      sentTopic: 41,
    },
    {
      name: "same recipient with a prefix",
      delivery: { ...move, to: "telegram:-1001111111111" },
      sentTopic: 41,
    },
  ])(
    "routes an edited announcement's alert with $name",
    ({ replacement, failureTo, delivery = move, owned, accountId, defaultTopic, sentTopic }) =>
      withAlerts(
        async ({ cron, addJob, runJob, sendCronFailureAlert, runCronFailureRepair }) => {
          const job = await addJob("weekly report", {
            ...(owned ? { owner: { sessionKey: "agent:main:owner" } } : {}),
            delivery: { mode: "announce", channel: "telegram", to: "-1001111111111", threadId: 33 },
            failureAlert: { after: 1, threadId: 41, ...(accountId ? { accountId } : {}) },
          });
          await cron.update(job.id, {
            delivery,
            ...(replacement !== undefined ? { failureAlert: { threadId: replacement } } : {}),
          });

          const saved = (await cron.readJob(job.id))?.failureAlert;
          expect.soft(saved && saved.threadId).toBe(sentTopic);
          await runJob(job, 1, timeoutFailure);
          expect(runCronFailureRepair).not.toHaveBeenCalled();
          const alert = expectAlertFields(sendCronFailureAlert, { to: failureTo ?? delivery.to });
          expect(alert.threadId).toBe(sentTopic);
          expect(alert.accountId).toBe(accountId);
        },
        {
          failureAlert: {
            enabled: true,
            ...(defaultTopic ? { channel: "telegram", threadId: defaultTopic } : {}),
            ...(failureTo ? { channel: "discord", to: failureTo } : {}),
          },
        },
      ),
  );

  it("follows the next channel after moving to a chat without a topic", () =>
    withAlerts(async ({ cron, addJob, runJob, sendCronFailureAlert, runCronFailureRepair }) => {
      const job = await addJob("weekly report", {
        owner: { sessionKey: "agent:main:owner" },
        failureAlert: { after: 1, threadId: 41 },
      });
      await cron.update(job.id, { delivery: { to: move.to } });
      await cron.update(job.id, { delivery: { channel: "slack", to: "channel:C123" } });
      await runJob(job, 1, timeoutFailure);
      expect(runCronFailureRepair).not.toHaveBeenCalled();
      expectAlertFields(sendCronFailureAlert, { channel: "slack", to: "channel:C123" });
    }));

  it("follows the configured destination when an edit restores defaults", () =>
    withAlerts(
      async ({ cron, addJob, runJob, sendCronFailureAlert, runCronFailureRepair }) => {
        const job = await addJob("weekly report", {
          owner: { sessionKey: "agent:main:owner" },
          delivery: { mode: "announce", to: "telegram:-1001111111111" },
          failureAlert: { after: 1, threadId: 41 },
        });
        await cron.update(job.id, { delivery: { to: null } });
        await runJob(job, 1, timeoutFailure);
        expect(runCronFailureRepair).not.toHaveBeenCalled();
        expectAlertFields(sendCronFailureAlert, { channel: "telegram", ...move });
      },
      { delivery: { channel: "telegram", ...move } },
    ));

  it("still requests owner repair when no alert destination was selected", () =>
    withAlerts(async ({ cron, addJob, runJob, runCronFailureRepair }) => {
      const job = await addJob("weekly report", {
        owner: { sessionKey: "agent:main:owner" },
        failureAlert: { after: 1 },
      });
      await cron.update(job.id, { delivery: move });
      await runJob(job, 0, timeoutFailure);
      expect(runCronFailureRepair).toHaveBeenCalledTimes(1);
    }));

  it("restores normal alerts after clearing a webhook URL and reloading broken jobs", () =>
    withAlerts(
      async ({ cron, createService, addJob, sendCronFailureAlert }) => {
        const delivery = {
          ...createTelegramDelivery(),
          accountId: "primary-account",
          threadId: 42,
          directPolicy: "block" as const,
        };
        const failureAlert = { mode: "webhook", accountId: "webhook-account", after: 1 } as const;
        const edited = await addJob("Edited report", {
          delivery,
          failureAlert: { ...failureAlert, to: "https://alerts.example.test/cron" },
        });
        await cron.update(edited.id, { failureAlert: { to: null } });
        const broken = await addJob("Saved report without a webhook URL", {
          delivery,
          failureAlert,
        });
        cron.stop();
        const resumed = createService();
        try {
          await resumed.start();
          for (const job of [edited, broken]) {
            await resumed.run(job.id, "force");
            expect(expectAlertFields(sendCronFailureAlert, delivery).job.id).toBe(job.id);
          }
        } finally {
          resumed.stop();
        }
      },
      { failureAlert: undefined },
    ));

  it.each([
    ["trigger", "cron trigger evaluator is unavailable"],
    ["payload", "cron script payload executor is unavailable"],
  ] as const)("points to history when the %s script runtime is unavailable", (source, diagnostic) =>
    withAlerts(
      async ({ cron, addJob, runJob, runIsolatedAgentJob, runScriptJob, sendCronFailureAlert }) => {
        const job = await addJob("Script report", {
          delivery: { mode: "none" },
          failureAlert: { ...telegramRoute, after: 2 },
          ...(source === "trigger"
            ? { trigger: { script: "return { fire: true };" } }
            : { payload: { kind: "script", script: "return {};" } }),
        });
        await runJob(job, 0);
        await runJob(job, 1);
        expect(runIsolatedAgentJob).not.toHaveBeenCalled();
        expect(runScriptJob).not.toHaveBeenCalled();
        expect(cron.getJob(job.id)?.state).toMatchObject({
          lastError: diagnostic,
          lastErrorReason: "server_error",
          consecutiveErrors: 2,
        });
        expect(alertCallArg(sendCronFailureAlert).payload).toEqual({
          text: [
            'Automation "Script report" failed 2 times in a row',
            "A service error interrupted the automation.",
            "Check automation history to see where it stopped.",
          ].join("\n"),
        });
      },
      { scriptRunnerUnavailable: true },
    ),
  );

  it.each(["announce", "webhook"] as const)(
    "keeps model recovery and diagnostics separate on %s alerts",
    (mode) =>
      withAlerts(async ({ cron, addJob, runJob, sendCronFailureAlert }) => {
        const webhook = { mode: "webhook", to: "https://example.invalid/alerts" } as const;
        const error = "Synthetic model lookup failed (private catalog detail)";
        const job = await addJob("Weekly report", {
          failureAlert: mode === "webhook" ? webhook : telegramRoute,
        });
        await runJob(job, 1, {
          status: "error",
          error,
          errorClassification: { kind: "reason", reason: "model_not_found" },
        });
        const alert = expectAlertFields(
          sendCronFailureAlert,
          mode === "webhook" ? webhook : { ...telegramRoute, mode },
        );
        const lines =
          mode === "webhook"
            ? ["Cause: model_not_found", `Last error: ${error}`]
            : [
                "OpenClaw couldn’t use this automation’s model.",
                "In Automations, check this automation’s model and choose an available one.",
                "OpenClaw couldn't confirm whether a message was delivered.",
              ];
        expect(alert.text).toBe(['Automation "Weekly report" failed', ...lines].join("\n"));
        expect(cron.getJob(job.id)?.state.lastErrorReason).toBe("model_not_found");
      }),
  );

  it.each([
    [
      "auth_permanent",
      "Automation owner access was revoked.",
      "OpenClaw didn’t have the access this automation needed.",
    ],
    [
      "session_expired",
      "CLI backend cannot resume from the stored checkpoint.",
      "OpenClaw couldn’t continue the session this automation uses.",
    ],
    [
      "empty_response",
      "CLI backend returned an empty response.",
      "OpenClaw didn’t get a reply from this run.",
    ],
  ] as const)("does not assume a provider cause for %s", (reason, error, explanation) =>
    withAlerts(async ({ cron, addJob, runJob, sendCronFailureAlert }) => {
      const job = await addJob("Scheduled report", {
        delivery: { mode: "none" },
        failureAlert: telegramRoute,
      });
      await runJob(job, 1, {
        status: "error",
        error,
        executionStarted: true,
        errorClassification: { kind: "reason", reason },
      });
      expect(cron.getJob(job.id)?.state.lastErrorReason).toBe(reason);
      expect(alertCallArg(sendCronFailureAlert).payload).toEqual({
        text: [
          'Automation "Scheduled report" failed',
          explanation,
          "Check automation history for details.",
        ].join("\n"),
      });
    }),
  );

  it("does not suggest signing in or rerunning an unrouted one-shot with revoked access", () =>
    withAlerts(
      async ({ cron, addJob, runJob, enqueueSessionEvent }) => {
        const job = await addJob("One-time report", {
          schedule: { kind: "at", at: new Date(Date.now()).toISOString() },
          deleteAfterRun: false,
          delivery: { mode: "none" },
        });
        await runJob(job, 0, {
          status: "error",
          error: "Automation owner access was revoked.",
          executionStarted: true,
          errorClassification: { kind: "reason", reason: "auth_permanent" },
        });
        expect(cron.getJob(job.id)?.enabled).toBe(false);
        expect(cron.getJob(job.id)?.state.nextRunAtMs).toBeUndefined();
        expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
          [
            '⚠️ Automation "One-time report" failed.',
            "OpenClaw didn’t have the access this automation needed.",
            "Check automation history for details.",
            "This one-time run has ended.",
          ].join("\n"),
          expect.objectContaining({ skipRepairAfterPost: true }),
        );
      },
      { failureAlert: undefined },
    ));

  it("keeps permanent-auth webhook diagnostics unchanged", () =>
    withAlerts(async ({ addJob, runJob, sendCronFailureAlert }) => {
      const job = await addJob("Webhook report", {
        failureAlert: { mode: "webhook", to: "https://example.invalid/alerts" },
      });
      await runJob(job, 1, {
        status: "error",
        error: "Automation owner access was revoked.",
        errorClassification: { kind: "reason", reason: "auth_permanent" },
      });
      expect(alertCallArg(sendCronFailureAlert).text).toBe(
        [
          'Automation "Webhook report" failed',
          "Cause: auth_permanent",
          "Last error: Automation owner access was revoked.",
          AUTH_INVALID_TOKEN_USER_TEXT,
          "OpenClaw will check again on a later scheduled run.",
        ].join("\n"),
      );
    }));

  it.each([false, true])(
    "includes confirmed provider login guidance in an unrouted agent notice (one-shot=%s)",
    (oneShot) =>
      withAlerts(
        async ({ cron, addJob, runJob, enqueueSessionEvent, runCronFailureRepair }) => {
          const job = await addJob("Private report", {
            delivery: { mode: "none" },
            ...(oneShot
              ? {
                  schedule: { kind: "at", at: new Date(Date.now()).toISOString() },
                  deleteAfterRun: false,
                }
              : {}),
          });
          await runJob(job, 0, oauthRefreshFailure);
          const saved = cron.getJob(job.id);
          expect(saved?.enabled).toBe(!oneShot);
          if (oneShot) {
            expect(saved?.state.nextRunAtMs).toBeUndefined();
          } else {
            expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
          }
          expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
            [
              '⚠️ Automation "Private report" failed.',
              "OpenClaw didn’t have the access this automation needed.",
              "Check automation history for details.",
              ...(oneShot ? ["This one-time run has ended."] : []),
              "Your model provider needs a new login. Send /login openai from a private chat or the OpenClaw app.",
            ].join("\n"),
            expect.objectContaining({ skipRepairAfterPost: true }),
          );
          expect(runCronFailureRepair).not.toHaveBeenCalled();
        },
        { failureAlert: undefined },
      ),
  );

  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])(
    "gives Models guidance for a rejected provider API key (routed=%s, one-shot=%s)",
    (routed, oneShot) =>
      withAlerts(
        async ({ cron, addJob, runJob, enqueueSessionEvent, sendCronFailureAlert }) => {
          const job = await addJob("Private report", {
            delivery: { mode: "none" },
            ...(routed ? { failureAlert: telegramRoute } : {}),
            ...(oneShot
              ? {
                  schedule: { kind: "at", at: new Date(Date.now()).toISOString() },
                  deleteAfterRun: false,
                }
              : {}),
          });
          await runJob(job, routed ? 1 : 0, {
            status: "error",
            error: "401: authentication failed (status=503): api key revoked",
            provider: "openai",
            errorClassification: { kind: "reason", reason: "auth_permanent" },
          });
          const saved = cron.getJob(job.id);
          expect(saved?.state.lastErrorReason).toBe("auth_permanent");
          expect(saved?.enabled).toBe(!oneShot);
          if (oneShot) {
            expect(saved?.state.nextRunAtMs).toBeUndefined();
          } else {
            expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
          }
          const text = [
            routed
              ? 'Automation "Private report" failed'
              : '⚠️ Automation "Private report" failed.',
            "OpenClaw didn’t have the access this automation needed.",
            "Check automation history for details.",
            ...(oneShot ? ["This one-time run has ended."] : []),
            "Check or replace the provider’s API key under Models in the OpenClaw app.",
          ].join("\n");
          if (routed) {
            expect(enqueueSessionEvent).not.toHaveBeenCalled();
            expect(alertCallArg(sendCronFailureAlert).payload).toEqual({ text });
          } else {
            expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
              text,
              expect.objectContaining({ skipRepairAfterPost: true }),
            );
          }
        },
        { failureAlert: undefined },
      ),
  );

  it.each(["401 Unauthorized", "api key revoked"])(
    "keeps permanent access wording neutral without a confirmed provider rejection: %s",
    (error) =>
      withAlerts(async ({ addJob, runJob, sendCronFailureAlert }) => {
        const job = await addJob("Private report", {
          delivery: { mode: "none" },
          failureAlert: telegramRoute,
        });
        await runJob(job, 1, {
          status: "error",
          error,
          errorClassification: { kind: "reason", reason: "auth_permanent" },
        });
        expect(alertCallArg(sendCronFailureAlert).payload).toEqual({
          text: [
            'Automation "Private report" failed',
            "OpenClaw didn’t have the access this automation needed.",
            "Check automation history for details.",
          ].join("\n"),
        });
      }),
  );

  it.each([
    [
      "model_not_found",
      "OpenClaw couldn’t use this automation’s model.",
      "choose an available model",
    ],
    [
      "context_overflow",
      "The input was too large for the model.",
      "choose a model that supports larger inputs",
    ],
    [
      "route_unavailable",
      "The configured connection couldn’t serve this model.",
      "choose another model",
    ],
  ] as const)(
    "points to the conversation model for a main-session %s failure",
    (reason, explanation, action) =>
      withAlerts(
        async ({ cron, addJob, runSessionEvent, runIsolatedAgentJob, sendCronFailureAlert }) => {
          const job = await addJob("Main conversation report", {
            sessionTarget: "main",
            payload: { kind: "systemEvent", text: "Run the report." },
            delivery: { mode: "none" },
            failureAlert: telegramRoute,
          });
          runSessionEvent.mockResolvedValue({
            status: "error",
            error: "Synthetic provider diagnostic",
            errorClassification: { kind: "reason", reason },
          });
          await cron.run(job.id, "force");
          expect(runSessionEvent).toHaveBeenCalledOnce();
          expect(runIsolatedAgentJob).not.toHaveBeenCalled();
          expect(cron.getJob(job.id)?.state.lastErrorReason).toBe(reason);
          expect(sendCronFailureAlert).toHaveBeenCalledOnce();
          expect(alertCallArg(sendCronFailureAlert).text).toBe(
            [
              'Automation "Main conversation report" failed',
              explanation,
              `In the conversation this automation uses, ${action}.`,
            ].join("\n"),
          );
        },
      ),
  );

  it.each([
    [
      "server_error",
      false,
      "Synthetic Gateway preparation unavailable",
      "A service error interrupted the automation.",
      "Check automation history to see where it stopped.",
    ],
    [
      "format",
      true,
      "Synthetic accepted request ended without a visible assistant reply",
      "OpenClaw couldn’t get a usable reply.",
      "Check automation history for details.",
    ],
  ] as const)(
    "uses neutral recovery wording for a scheduled %s failure",
    (reason, executionStarted, error, explanation, step) =>
      withAlerts(async ({ cron, addJob, runJob, sendCronFailureAlert }) => {
        const job = await addJob("Scheduled report", {
          delivery: { mode: "none" },
          failureAlert: telegramRoute,
        });
        await runJob(job, 1, {
          status: "error",
          error,
          executionStarted,
          errorClassification: { kind: "reason", reason },
        });
        const saved = cron.getJob(job.id);
        expect(saved?.state.lastErrorReason).toBe(reason);
        expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
        expect(alertCallArg(sendCronFailureAlert).text).toBe(
          ['Automation "Scheduled report" failed', explanation, step].join("\n"),
        );
      }),
  );

  it("offers a neutral recovery step for a terminal one-shot without scheduling another run", () =>
    withAlerts(async ({ cron, addJob, runIsolatedAgentJob, sendCronFailureAlert }) => {
      const job = await addJob("One-shot model request", {
        schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
        deleteAfterRun: false,
        delivery: { mode: "none" },
        failureAlert: { ...telegramRoute, after: 9 },
      });
      runIsolatedAgentJob.mockResolvedValue({
        status: "error",
        error: "Synthetic model service error",
        errorClassification: { kind: "reason", reason: "server_error" },
      });
      for (let attempt = 1; attempt <= 4; attempt++) {
        vi.setSystemTime(cron.getJob(job.id)!.state.nextRunAtMs!);
        await expect(cron.run(job.id, "due")).resolves.toEqual({ ok: true, ran: true });
        expect(sendCronFailureAlert).toHaveBeenCalledTimes(attempt === 4 ? 1 : 0);
      }
      const saved = cron.getJob(job.id);
      expect(saved).toMatchObject({
        enabled: false,
        state: { lastErrorReason: "server_error", consecutiveErrors: 4 },
      });
      expect(saved?.state.nextRunAtMs).toBeUndefined();
      expect(alertCallArg(sendCronFailureAlert).text).toBe(
        [
          'Automation "One-shot model request" failed 4 times in a row',
          "Latest run: A service error interrupted the automation.",
          "Check automation history to see where it stopped.",
        ].join("\n"),
      );
    }));

  it("clears model recovery guidance when execution succeeds but delivery fails", () =>
    withAlerts(async ({ cron, addJob, runJob, sendCronFailureAlert }) => {
      const job = await addJob("Completed report", {
        delivery: {
          ...createTelegramDelivery(),
          failureDestination: { channel: "telegram", to: "19098681" },
        },
        failureAlert: { after: 8 },
      });
      await runJob(job, 0, {
        status: "error",
        error: "Synthetic earlier model service error",
        errorClassification: { kind: "reason", reason: "server_error" },
      });
      expect(cron.getJob(job.id)?.state.lastErrorReason).toBe("server_error");
      await runJob(job, 1, {
        status: "ok",
        deliveryAttempted: true,
        delivered: false,
        deliveryError: "Primary target rejected the message",
      });
      expect(cron.getJob(job.id)?.state.lastErrorReason).toBeUndefined();
      expect(alertCallArg(sendCronFailureAlert).text).toBe(
        "Automation “Completed report” finished, but OpenClaw couldn’t deliver the result.\nCheck automation history for details.",
      );
    }));

  it.each(["ambiguous", "key", "missing-account"] as const)(
    "qualifies only the latest access failure in a streak (%s)",
    (latest) =>
      withAlerts(async ({ cron, addJob, runJob, sendCronFailureAlert }) => {
        const job = await addJob("Access report", {
          delivery: { mode: "none" },
          failureAlert: { ...telegramRoute, after: 2 },
        });
        const typed = {
          ambiguous: { kind: "none" },
          key: { kind: "api-key-rejected" },
          "missing-account": { kind: "no-usable-account" },
        } as const;
        await runJob(job, 0, {
          status: "error",
          error: "Synthetic model access failure",
          errorClassification: { kind: "reason", reason: "auth_permanent" },
          terminalAuthRecovery: latest === "ambiguous" ? typed.key : typed.ambiguous,
        });
        await runJob(job, 1, {
          status: "error",
          error: "Synthetic model access failure",
          errorClassification: { kind: "reason", reason: "auth_permanent" },
          terminalAuthRecovery: typed[latest],
        });
        expect(cron.getJob(job.id)?.state).toMatchObject({
          lastErrorReason: "auth_permanent",
          consecutiveErrors: 2,
        });
        const recovery =
          latest === "key"
            ? ["Check or replace the provider’s API key under Models in the OpenClaw app."]
            : latest === "missing-account"
              ? [
                  "Check or add a provider account under Models in the OpenClaw app.",
                  "This automation is still scheduled.",
                ]
              : [];
        expect(alertCallArg(sendCronFailureAlert).payload.text).toBe(
          [
            'Automation "Access report" failed 2 times in a row',
            "Latest run: OpenClaw didn’t have the access this automation needed.",
            "Check automation history for details.",
            ...recovery,
          ].join("\n"),
        );
      }),
  );

  it.each(["announce", "webhook"] as const)(
    "reports the current cause without counting unrelated failures as a streak on %s",
    (mode) =>
      withAlerts(async ({ cron, addJob, runJob, sendCronFailureAlert }) => {
        const route =
          mode === "announce"
            ? { channel: "matrix", to: "!automation:example.invalid" }
            : { to: "https://example.invalid/alerts" };
        const job = await addJob("Mixed report", {
          delivery: { mode: "none" },
          failureAlert: { ...route, mode, after: 2 },
        });
        await runJob(job, 0, {
          status: "error",
          error: "Synthetic billing failure",
          errorClassification: { kind: "reason", reason: "billing" },
        });
        expect(cron.getJob(job.id)?.state.lastErrorReason).toBe("billing");
        const error = "Synthetic model lookup failure";
        await runJob(job, 1, {
          status: "error",
          error,
          errorClassification: { kind: "reason", reason: "model_not_found" },
        });
        const alert = expectAlertFields(sendCronFailureAlert, { ...route, mode });
        expect(cron.getJob(job.id)?.state.consecutiveErrors).toBe(2);
        expect(alert.text).toBe(
          [
            'Automation "Mixed report" failed',
            ...(mode === "webhook"
              ? ["Cause: model_not_found", `Last error: ${error}`]
              : [
                  "OpenClaw couldn’t use this automation’s model.",
                  "In Automations, check this automation’s model and choose an available one.",
                ]),
          ].join("\n"),
        );
      }),
  );

  it.each([
    [true, "This run sent a message to Telegram."],
    [undefined, "OpenClaw couldn't confirm whether a message reached Telegram."],
    [false, "No message from this run reached Telegram."],
  ] as const)("sends one bounded alert for delivered=%s", (delivered, line) =>
    withAlerts(async ({ addJob, runJob, sendCronFailureAlert }) => {
      const job = await addJob("Weekly report", {
        failureAlert: { channel: "discord", to: "alerts" },
      });
      const { channel, to } = telegramRoute;
      await runJob(job, 1, {
        status: "error",
        delivered,
        delivery: {
          delivered,
          resolved: { ok: true, channel, to },
          receipts: delivered
            ? ["1", "2", "3", "4"].map((messageId) => ({ channel, to, messageId }))
            : [],
        },
      });
      expect(alertCallArg(sendCronFailureAlert).text).toBe(
        `Automation "Weekly report" failed\nCheck automation history for details.\n${line}`,
      );
    }),
  );

  it("gives only the sign-in step when a changed Gateway secret stops a run from starting", () =>
    withAlerts(async ({ addJob, runJob, sendCronFailureAlert }) => {
      const job = await addJob("Weekly report", {
        delivery: { mode: "announce", ...telegramRoute },
        failureAlert: { channel: "discord", to: "alerts" },
      });
      await runJob(job, 1, {
        status: "error",
        error: operatorRefusalText("automation-gateway-secret-changed", "run this automation"),
        errorClassification: { kind: "permanent" },
        executionStarted: false,
      });
      expect(alertCallArg(sendCronFailureAlert).text).toBe(
        [
          'Automation "Weekly report" failed',
          "Cause: automation-gateway-secret-changed",
          "OpenClaw's sign-in token or password changed, which stops automations approved before then. Its owner needs to sign in with the new one, then turn this automation on again.",
        ].join("\n"),
      );
    }));

  it("alerts once for blocked local-provider runs and recovers without repair or backoff", () =>
    withAlerts(
      async ({
        cron,
        sendCronFailureAlert,
        runCronFailureRepair,
        runIsolatedAgentJob,
        addJob,
        runJob,
      }) => {
        const error = "Local provider unavailable at http://127.0.0.1:11434 (private diagnostic)";
        const blocked = skipped(error);
        runIsolatedAgentJob.mockResolvedValue(blocked);
        const job = await addJob("local report", { owner: { sessionKey: "agent:main:owner" } });
        for (let count = 1; count <= 3; count++) {
          vi.setSystemTime(cron.getJob(job.id)!.state.nextRunAtMs!);
          await expect(cron.run(job.id, "due")).resolves.toEqual({ ok: true, ran: true });
          expect(sendCronFailureAlert).toHaveBeenCalledTimes(1);
          expect(cron.getJob(job.id)).toMatchObject({
            enabled: true,
            state: {
              lastRunStatus: "skipped",
              lastError: error,
              consecutiveErrors: 0,
              consecutiveSkipped: count,
              nextRunAtMs: Date.now() + 60_000,
            },
          });
        }
        const alert = alertCallArg(sendCronFailureAlert);
        expect(alert.text).toContain("local model provider is unreachable");
        expect(alert.text).toContain("Start the provider or check its configured endpoint");
        expect(alert.text).toContain("will check again on a later scheduled run");
        expect(alert.text).not.toContain("private diagnostic");
        expect(runCronFailureRepair).not.toHaveBeenCalled();

        vi.setSystemTime(Date.now() + 3_600_000);
        await cron.run(job.id, "due");
        expect(sendCronFailureAlert).toHaveBeenCalledOnce();
        await runJob(job, 2, {
          ...blocked,
          error: "Local provider unavailable at http://127.0.0.1:1234",
        });
        await runJob(job, 2, { status: "ok", delivered: true });
        expect(cron.getJob(job.id)?.state.failureAlertIncident).toBeUndefined();
        expect(cron.getJob(job.id)?.state.lastFailureAlertAtMs).toBeUndefined();

        runIsolatedAgentJob.mockResolvedValue(blocked);
        for (const mode of ["due", "force"] as const) {
          const atMs = Date.now() + 60_000;
          const oneShot = await addJob(`one-shot ${mode}`, {
            schedule: { kind: "at", at: new Date(atMs).toISOString() },
            failureAlert: { after: 1 },
          });
          if (mode === "due") {
            vi.setSystemTime(atMs);
          }
          await expect(cron.run(oneShot.id, mode)).resolves.toEqual({ ok: true, ran: true });
          const saved = cron.getJob(oneShot.id);
          expect(saved?.enabled).toBe(mode === "force");
          expect(saved?.state.nextRunAtMs).toBe(mode === "force" ? atMs : undefined);
          const guidance = alertCallArg(sendCronFailureAlert).text;
          if (mode === "due") {
            expect(guidance).toContain("use Run Now or reschedule");
            expect(guidance).not.toContain("will check again on a later scheduled run");
          } else {
            expect(guidance).toContain("will check again on a later scheduled run");
          }
        }

        await cron.update(job.id, { enabled: false, failureAlert: { after: 1 } });
        await cron.run(job.id, "force");
        expect(cron.getJob(job.id)?.enabled).toBe(false);
        expect(cron.getJob(job.id)?.state.nextRunAtMs).toBeUndefined();
        expect(alertCallArg(sendCronFailureAlert).text).toContain("use Run Now or reschedule");
        expect(runCronFailureRepair).not.toHaveBeenCalled();
      },
      { failureAlert: undefined },
    ));

  it.each(["job opt-out", "global opt-out", "ordinary skip"] as const)(
    "keeps %s silent with the default skipped-alert policy",
    (scenario) =>
      withAlerts(
        async ({ cron, runCronFailureRepair, addJob, runJob }) => {
          const job = await addJob(
            "silent skip",
            scenario === "job opt-out" ? { failureAlert: false } : {},
          );
          await cron.run(job.id, "force");
          await runJob(job, 0);
          expect(runCronFailureRepair).not.toHaveBeenCalled();
        },
        {
          failureAlert: scenario === "global opt-out" ? { enabled: false } : undefined,
          runResult: skipped(
            "unavailable",
            scenario === "ordinary skip" ? "cron-preflight" : "model-preflight",
          ),
        },
      ),
  );

  it.each([
    {
      name: "encoded topic",
      delivery: { to: "-100123:topic:42" },
      failureAlert: { to: "-100123", threadId: 42 },
      alerts: 0,
    },
    {
      name: "General topic with an inline address",
      delivery: { to: "-100123" },
      failureAlert: { to: "-100123:topic:1" },
      alerts: 0,
    },
    {
      name: "General topic with a separate thread",
      delivery: { to: "-100123" },
      failureAlert: { to: "-100123", threadId: 1 },
      alerts: 0,
    },
    {
      name: "General overriding an inline topic",
      delivery: { to: "-100123:topic:42", threadId: 1 },
      failureAlert: { to: "-100123", accountId: "bot" },
      alerts: 0,
    },
    {
      name: "Direct Messages overriding separate forum threads",
      delivery: { to: "-100123:direct-topic:77", threadId: 42 },
      failureAlert: { to: "-100123:direct-topic:77", threadId: 1, accountId: "bot" },
      alerts: 0,
    },
    {
      name: "a distinct private topic 1",
      delivery: { to: "123" },
      failureAlert: { to: "123:topic:1", accountId: "bot" },
      alerts: 1,
    },
    {
      name: "a distinct Direct Messages topic 1",
      delivery: { to: "-100123" },
      failureAlert: { to: "-100123:direct-topic:1", accountId: "bot" },
      alerts: 1,
    },
    {
      name: "the resolved default account",
      delivery: { to: "-100123", accountId: undefined },
      failureAlert: { to: "-100123:topic:1", accountId: "default" },
      resolved: { ok: true, channel: "telegram", to: "-100123" },
      alerts: 0,
    },
    {
      name: "a different resolved account",
      delivery: { to: "-100123", accountId: undefined },
      failureAlert: { to: "-100123:topic:1", accountId: "default" },
      resolved: { ok: true, channel: "telegram", to: "-100123", accountId: "work" },
      alerts: 1,
    },
    {
      name: "matching last-channel selectors",
      delivery: { channel: "last", to: "-100123" },
      failureAlert: { channel: "last", to: "-100123", accountId: "bot" },
      resolved: { ok: true, channel: "telegram", to: "-100123", accountId: "bot" },
      alerts: 0,
    },
  ])("routes delivery-failure alerts for $name", ({ delivery, failureAlert, alerts, resolved }) =>
    withAlerts(async ({ cron, addJob, runJob }) => {
      const job = await addJob("Topic report", {
        delivery: { ...createTelegramDelivery(), accountId: "bot", ...delivery },
        failureAlert: { channel: "telegram", ...failureAlert },
      });
      await runJob(job, alerts, {
        status: "ok",
        delivered: false,
        deliveryError: "topic closed",
        ...(resolved
          ? {
              delivery: {
                intended: { channel: "telegram", to: delivery.to },
                resolved,
              },
            }
          : {}),
      });
      const state = cron.getJob(job.id)?.state;
      expect(state?.lastDeliveryStatus).toBe("not-delivered");
      expect(state?.lastFailureAlertAtMs).toEqual(alerts === 0 ? undefined : expect.any(Number));
    }),
  );

  it("groups delivery failures with the job cooldown without an after gate", () =>
    withAlerts(
      async ({ cron, addJob, runJob }) => {
        const job = await addJob("delivery cooldown", {
          delivery: {
            ...createTelegramDelivery(),
            failureDestination: { mode: "webhook", to: "https://alerts.example.test/cron" },
          },
          failureAlert: { after: 8, cooldownMs: 120_000 },
        });
        const firstAt = Date.now();
        await runJob(job, 1);

        vi.setSystemTime(firstAt + 120_000 - 1);
        await runJob(job, 1);
        expect(cron.getJob(job.id)?.state).toMatchObject({
          lastRunStatus: "ok",
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: "primary rejected",
          consecutiveErrors: 0,
          lastFailureAlertAtMs: firstAt,
          lastFailureNotificationDeliveryStatus: "not-requested",
        });

        vi.setSystemTime(firstAt + 120_000);
        await runJob(job, 1);

        await runJob(job, 2, {
          status: "ok",
          delivered: false,
          deliveryError: "primary target no longer exists",
        });
        expect(cron.getJob(job.id)?.state.lastFailureAlertAtMs).toBe(Date.now());
      },
      {
        failureAlert: { cooldownMs: 60_000 },
        runResult: { status: "ok", delivered: false, deliveryError: "primary rejected" },
      },
    ));

  it.each([
    [
      "stored",
      "I did not search your sessions. Other people can read this conversation, and your other sessions may be private to you. Ask me again in a Draft session, which only you can read.",
    ],
    ["current", operatorRefusalText("creator-read-shared-audience", "search your sessions")],
  ])(
    "shows refusal guidance without classifying a %s refusal as a provider failure",
    (_form, error) =>
      withAlerts(async ({ cron, addJob, sendCronFailureAlert, runCronFailureRepair, runJob }) => {
        const job = await addJob("Private report", {
          delivery: { mode: "none" },
          failureAlert: telegramRoute,
        });
        await runJob(job, 1, {
          status: "error",
          error,
          errorClassification: { kind: "reason", reason: "timeout" },
        });
        const state = cron.getJob(job.id)?.state;
        expect(state).toMatchObject({ lastRunStatus: "error", lastError: error });
        expect(state?.lastErrorReason).toBeUndefined();
        const alert = expectAlertFields(sendCronFailureAlert, {
          ...telegramRoute,
          mode: "announce",
        });
        expect(alert.text).toBe(
          [
            'Automation "Private report" failed',
            "Cause: creator-read-shared-audience",
            "Other people can read this conversation, and your other sessions may be private to you. Ask again in a Draft session, which only you can read.",
          ].join("\n"),
        );
        expect(runCronFailureRepair).not.toHaveBeenCalled();
      }),
  );

  it("gives the owner a Models settings step for a sign-in failure without a chat action", () =>
    withAlerts(async ({ addJob, enqueueSessionEvent, runCronFailureRepair, runJob }) => {
      const sessionKey = "agent:main:owner";
      const job = await addJob("Private report", {
        delivery: { mode: "none" },
        owner: { sessionKey },
      });
      await runJob(job, 0, {
        status: "error",
        error: "Synthetic sign-in failure",
        errorClassification: { kind: "reason", reason: "auth" },
      });
      expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
        [
          'Automation "Private report" failed',
          "OpenClaw couldn’t sign in to the model provider.",
          "Check the provider account under Models in the OpenClaw app.",
          "OpenClaw will check again on a later scheduled run.",
        ].join("\n"),
        expect.objectContaining({ sessionKey, skipRepairAfterPost: true }),
      );
      expect(runCronFailureRepair).not.toHaveBeenCalled();
    }));

  it("keeps fallback session events on the failing job owner", () =>
    withAlerts(
      async ({ cron, enqueueSessionEvent, requestHeartbeat, addJob }) => {
        const sessionKey = "agent:work:cron:failure-alert";
        const job = await addJob("work-owned failure", {
          delivery: undefined,
          agentId: "work",
          sessionKey,
          wakeMode: "now",
        });

        await cron.run(job.id, "force");

        expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('Automation "work-owned failure" failed'),
          {
            agentId: "work",
            sessionKey,
            contextKey: `cron:${job.id}:failure-alert`,
            jobId: job.id,
          },
        );
        expect(requestHeartbeat).not.toHaveBeenCalled();
      },
      { useFallback: true },
    ));

  it("keeps the fallback after a rejected implicit alert in its isolated job's owner session", () =>
    withAlerts(async ({ cron, enqueueSessionEvent, sendCronFailureAlert, addJob }) => {
      const sessionKey = "agent:work:conversation:creator";
      const job = await addJob("watcher", {
        sessionTarget: "isolated",
        agentId: "work",
        owner: { agentId: "work", sessionKey },
        delivery: { mode: "none" },
        failureAlert: { channel: "last" },
      });
      await cron.run(job.id, "force");
      await alertCallArg(sendCronFailureAlert).onDeliverySettled({
        delivered: false,
        status: "not-delivered",
        error: "recipient unavailable",
      });
      expect(cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe(
        "not-delivered",
      );
      expect(enqueueSessionEvent).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          agentId: "work",
          sessionKey,
          deliver: false,
          requireExactSessionKey: true,
          deliveryContext: { channel: "webchat" },
          contextKey: `cron:${job.id}:failure-alert`,
        }),
      );
    }));

  it("groups an incident, alerts on a changed cause, and recovers silently", () =>
    withAlerts(
      async ({ cron, sendCronFailureAlert, runIsolatedAgentJob, addJob, runJob }) => {
        const job = await addJob("daily report");

        await runJob(job, 0);

        await runJob(job, 1);
        const firstAlert = expectAlertFields(sendCronFailureAlert, telegramRoute);
        expect(firstAlert.job.id).toBe(job.id);
        expectAlertTextContaining(
          sendCronFailureAlert,
          'Automation "daily report" failed 2 times in a row',
        );

        await runJob(job, 1, timeoutFailure);

        runIsolatedAgentJob.mockResolvedValue({ status: "error", error: "wrong model id" });
        vi.setSystemTime(Date.now() + 60_000);
        await runJob(job, 1);

        await runJob(job, 2, timeoutFailure);
        expectAlertTextContaining(
          sendCronFailureAlert,
          "The run was interrupted before it finished.",
        );

        await runJob(job, 2, { status: "ok" });

        await runJob(job, 2, { status: "ok", delivered: true });
        expect(cron.getJob(job.id)?.state.failureAlertIncident).toBeUndefined();
        expect(cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");

        await runJob(job, 2, timeoutFailure);
        await runJob(job, 3);
      },
      {
        failureAlert: { enabled: true, after: 2, cooldownMs: 60_000 },
        runResult: { status: "error", error: "wrong model id" },
      },
    ));

  it("fences delayed alerts across recovery and failure in the same clock tick", () =>
    withAlerts(
      async ({ cron, sendCronFailureAlert, runIsolatedAgentJob, addJob }) => {
        const job = await addJob("same-tick incident");
        await cron.run(job.id, "force");
        runIsolatedAgentJob.mockResolvedValueOnce({ status: "ok", delivered: true });
        await cron.run(job.id, "force");
        await cron.run(job.id, "force");
        expect(sendCronFailureAlert).toHaveBeenCalledTimes(2);

        const first = sendCronFailureAlert.mock.calls[0]![0];
        const current = sendCronFailureAlert.mock.calls[1]![0];
        expect(first.runAtMs).toBe(current.runAtMs);
        await first.onDeliverySettled({ delivered: true, status: "delivered" });
        expect(cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe("unknown");

        await current.onDeliverySettled({ delivered: true, status: "delivered" });
        expect(cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe("delivered");
      },
      {
        failureAlert: { after: 1, cooldownMs: 0 },
      },
    ));

  it.each([false, true])("routes skipped alerts with an owned destination=%s", (owned) => {
    const name = owned ? "skipped job with a failure destination" : "updated skipped alert job";
    return withAlerts(
      async ({ cron, sendCronFailureAlert, addJob, runJob }) => {
        const route = { channel: "telegram", to: "12345" };
        const job = await addJob(
          name,
          owned
            ? {
                delivery: { mode: "none", failureDestination: { channel: "slack", to: "#alerts" } },
              }
            : { delivery: undefined, failureAlert: { after: 1, ...route } },
        );
        if (!owned) {
          const updated = await cron.update(job.id, { failureAlert: { includeSkipped: true } });
          expect(updated?.failureAlert).toMatchObject({ after: 1, ...route, includeSkipped: true });
        }
        await runJob(job, 1);
        expectAlertFields(
          sendCronFailureAlert,
          owned ? { mode: "announce", channel: "slack", to: "#alerts" } : route,
        );
        expectAlertTextContaining(sendCronFailureAlert, `Automation "${name}" skipped`);
      },
      {
        ...(owned
          ? {
              failureAlert: {
                enabled: true,
                after: 1,
                includeSkipped: true,
                mode: "announce",
                channel: "telegram",
                to: "telegram:19098680",
              },
            }
          : {}),
        runResult: { status: "skipped", error: "requests-in-flight" },
      },
    );
  });

  it("suppresses a matching primary webhook without falling back to the global alert", () => {
    const primary = { mode: "webhook", to: "https://example.test/report" } as const;
    const failureAlert = { mode: "webhook", to: "https://example.test/alerts" } as const;
    return withAlerts(
      async ({ addJob, runJob, sendCronFailureAlert }) => {
        const matching = await addJob("matching", {
          delivery: { ...primary, failureDestination: primary },
        });
        await runJob(matching, 0);

        const inherited = await addJob("inherited", { delivery: primary });
        await runJob(inherited, 1);
        expectAlertFields(sendCronFailureAlert, failureAlert);
      },
      { failureAlert },
    );
  });

  it("threads failure alert mode/accountId and skips best-effort jobs", () =>
    withAlerts(
      async ({ sendCronFailureAlert, addJob, runJob }) => {
        const delivery = { ...createTelegramDelivery(), bestEffort: true };
        const normalJob = await addJob("normal alert job");
        const bestEffortJob = await addJob("best effort alert job", { delivery });
        const explicitBestEffortJob = await addJob("explicit best effort alert job", {
          delivery,
          failureAlert: { after: 1, ...telegramRoute },
        });

        await runJob(normalJob, 1);
        expectAlertFields(sendCronFailureAlert, {
          mode: "webhook",
          accountId: "global-account",
          to: "https://alerts.example.test/cron",
        });

        await runJob(bestEffortJob, 1);

        await runJob(explicitBestEffortJob, 2);
        expectAlertFields(sendCronFailureAlert, {
          mode: "announce",
          ...telegramRoute,
        });
      },
      {
        failureAlert: {
          enabled: true,
          after: 1,
          mode: "webhook",
          accountId: "global-account",
          to: "https://alerts.example.test/cron",
        },
      },
    ));

  it.each([false, true])(
    "adds provider login recovery to OpenAI OAuth refresh failures (one-shot=%s)",
    (oneShot) =>
      withAlerts(
        async ({ cron, sendCronFailureAlert, addJob }) => {
          const job = await addJob(
            "Sunday Magic Drop (Tax Payers)",
            oneShot
              ? {
                  schedule: { kind: "at", at: new Date(Date.now()).toISOString() },
                }
              : {},
          );

          await cron.run(job.id, "force");

          const alert = alertCallArg(sendCronFailureAlert);
          expect(alert.text).toContain("OpenClaw didn’t have the access this automation needed.");
          expect(alert.text).toContain("Send /login openai");
          if (oneShot) {
            expect(cron.getJob(job.id)?.enabled).toBe(false);
          }
          const signIn = {
            label: "Sign in",
            action: { type: "command", command: "/login openai" },
          };
          expect(alert.presentation).toEqual({
            blocks: [{ type: "buttons", buttons: [signIn] }],
          });
        },
        { runResult: oauthRefreshFailure },
      ),
  );

  it.each(["trigger", "payload"] as const)(
    "asks the creator to renew access before a %s script can start",
    (source) =>
      withAlerts(async ({ sendCronFailureAlert, runCronFailureRepair, addJob, runJob }) => {
        const job = await addJob("scheduled report", {
          owner: { sessionKey: "agent:main:owner" },
          failureAlert: { after: 2, cooldownMs: 60_000 },
        });
        await runJob(job, 0, {
          status: "error",
          error: privateError,
          ...cronScriptFailureMetadata(source, "creator_channel_missing"),
        });
        await runJob(job, 1);
        await runJob(job, 1);
        const text = alertCallArg(sendCronFailureAlert).text;
        expect(text).toContain("original chat");
        expect(text).toContain('toolsAllowMode: "exact"');
        expect(text).toContain("recreate it from the intended account");
        expect(text).not.toContain("one-time");
        expect(text).not.toContain(privateError);
        expect(text).not.toContain("couldn't confirm whether");
        expect(runCronFailureRepair).not.toHaveBeenCalled();
      }),
  );

  it.each(["not-delivered", "unknown", "delivered"] as const)(
    "keeps creator recovery private when alert delivery is %s",
    (status) =>
      withAlerts(async ({ sendCronFailureAlert, enqueueSessionEvent, addJob, runJob }) => {
        const sessionKey = "agent:main:owner";
        const job = await addJob("scheduled report", {
          agentId: "main",
          sessionTarget: "isolated",
          owner: { agentId: "main", sessionKey },
          failureAlert: { after: 1, ...telegramRoute },
        });
        await runJob(job, 1, {
          status: "error",
          error: privateError,
          ...cronScriptFailureMetadata("payload", "creator_channel_missing"),
        });
        const alert = alertCallArg(sendCronFailureAlert);
        await runJob(job, 1);
        await alert.onDeliverySettled({
          status,
          delivered: status === "unknown" ? undefined : status === "delivered",
        });
        if (status === "not-delivered") {
          await runJob(job, 2);
          await alertCallArg(sendCronFailureAlert).onDeliverySettled({ status, delivered: false });
          expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
            alert.text,
            expect.objectContaining({ sessionKey, deliver: false, plainOnly: true }),
          );
        } else {
          await runJob(job, 1);
          expect(enqueueSessionEvent).not.toHaveBeenCalled();
        }
      }),
  );

  it("keeps failure webhook diagnostics out of the creator’s fallback notice", () =>
    withAlerts(async ({ sendCronFailureAlert, enqueueSessionEvent, addJob, runJob }) => {
      const job = await addJob("webhook report", {
        agentId: "main",
        owner: { agentId: "main", sessionKey: "agent:main:owner" },
        failureAlert: { mode: "webhook", to: "https://alerts.example.test/cron" },
      });
      await runJob(job, 1, {
        status: "error",
        error: privateError,
        ...cronScriptFailureMetadata("payload", "creator_channel_missing"),
      });
      const alert = alertCallArg(sendCronFailureAlert);
      expect(alert.text).toContain(privateError);
      await alert.onDeliverySettled({ status: "not-delivered", delivered: false });
      expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("original chat"),
        expect.objectContaining({
          sessionKey: "agent:main:owner",
          deliver: false,
          plainOnly: true,
        }),
      );
      expect(enqueueSessionEvent.mock.calls[0]?.[0]).not.toContain(privateError);
    }));

  it("explains how to restart a one-time job after restoring the creator channel", () =>
    withAlerts(async ({ cron, sendCronFailureAlert, addJob, runJob }) => {
      const job = await addJob("one reminder", {
        schedule: { kind: "at", at: new Date(Date.now()).toISOString() },
      });
      await runJob(job, 1, {
        status: "error",
        error: privateError,
        ...cronScriptFailureMetadata("payload", "creator_channel_missing"),
      });
      expect(cron.getJob(job.id)?.enabled).toBe(false);
      expect(alertCallArg(sendCronFailureAlert).text).toContain(
        "This one-time run has ended. After restoring access, use Run Now or reschedule",
      );
    }));

  it.each([
    ["arbitrary permanent error", undefined, "Check automation history for details."],
    ["command exit", { kind: "command-exit", exitCode: 23 }, "Cause: command exited with code 23"],
    [
      "script failure",
      { kind: "script-failure", source: "payload", code: "tool_budget_exceeded" },
      "Cause: automation script exceeded its tool budget",
    ],
    [
      "plugin reload failure",
      { kind: "script-failure", source: "payload", code: "plugin_reload_failed" },
      "Cause: tools could not be refreshed after a plugin reload.\n" +
        "The automation script did not run. Automatic setup recovery failed.\n" +
        "Check automation history and plugin status, then retry the automation.",
    ],
  ] satisfies Array<[string, CronFailureNotificationDetail | undefined, string]>)(
    "renders safe %s detail in threshold alerts",
    (_name, detail, expected) =>
      withAlerts(
        async ({ sendCronFailureAlert, addJob, runJob }) => {
          const job = await addJob("closed detail alert");

          await runJob(job, 1);
          expect(alertCallArg(sendCronFailureAlert).text).toBe(
            `Automation "closed detail alert" failed\n${expected}\nOpenClaw couldn't confirm whether a message was delivered.`,
          );
        },
        {
          runResult: {
            status: "error",
            error: privateError,
            errorClassification: { kind: "permanent" },
            failureNotificationDetail: detail,
          },
        },
      ),
  );
});
