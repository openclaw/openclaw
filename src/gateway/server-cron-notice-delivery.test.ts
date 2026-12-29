import "../test-utils/prepare-compiled-subprocesses.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { drainFormattedSystemEvents } from "../auto-reply/reply/session-system-events.js";
import * as messageRuntime from "../channels/message/runtime.js";
import { getRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as deliveryInfo from "../config/sessions/delivery-info.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import * as sessionReads from "../config/sessions/session-entry-read-runtime.js";
import * as transcript from "../config/sessions/transcript.runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as conversationResult from "../cron/conversation-result.js";
import { readCronRunHistoryPageForTests } from "../cron/run-history.test-support.js";
import { MissingCronCreatorChannelError } from "../cron/scheduled-tool-policy.js";
import type { CronServiceDeps } from "../cron/service/state.js";
import { cronStoreKey } from "../cron/store/key.js";
import * as fetchGuard from "../infra/net/fetch-guard.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../infra/outbound/deliver-types.js";
import { drainSystemEvents, peekSystemEvents } from "../infra/system-events.js";
import { readVisibleSessionTranscriptMessageEntries } from "../plugin-sdk/session-transcript-runtime.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  getActiveGatewayRootWorkCount,
  waitForGatewayRootWorkIdle,
} from "../process/gateway-work-admission.js";
import * as sessionNotice from "../sessions/session-notice.js";
import { projectTranscriptForModel } from "../shared/transcript-model-context.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";
import * as cronJobTurnTarget from "./cron-job-turn-target.js";
import { operatorRefusalText } from "./operator-refusal.js";
import {
  dispatchGatewayCronFinishedNotifications,
  sendGatewayCronFailureAlert,
} from "./server-cron-notifications.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import {
  createCronFixture,
  installRequesterCronAuthorityTestHooks,
  SESSION,
  SESSION_ID,
} from "./server-methods/requester-cron-authority.test-support.js";
import * as sessionStore from "./session-utils-store-worker.js";

await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);
installRequesterCronAuthorityTestHooks();

const NOTICE = '⚠️ Automation "Health check" was auto-disabled: proof notice.';

async function readProjectedMessages(sessionKey: string) {
  const generation = await sessionNotice.captureSessionGeneration({
    config: getRuntimeConfigSnapshot()!,
    agentId: "main",
    sessionKey,
  });
  const entries = await readVisibleSessionTranscriptMessageEntries({
    agentId: "main",
    sessionKey,
    sessionId: generation?.sessionId ?? SESSION_ID,
    ...(generation ? { storePath: generation.storePath } : {}),
  });
  return projectChatDisplayMessages(entries.map((entry) => entry.message));
}

async function contextWithNextQuestion() {
  const owner = expectDefined(
    await sessionNotice.captureSessionGeneration({
      config: getRuntimeConfigSnapshot()!,
      agentId: "main",
      sessionKey: SESSION,
    }),
    "owner session",
  );
  const next = await SessionManager.openAsync(owner);
  const question = makeUserMessage("What is on the calendar?", Date.now());
  await next.appendMessageAsync(question);
  return { messages: next.buildSessionContext().messages, question };
}

async function expectOnlyNextQuestion() {
  const { messages, question } = await contextWithNextQuestion();
  expect(messages).toEqual([question]);
}

async function expectQuotedRenewalWithNextQuestion() {
  const { messages, question } = await contextWithNextQuestion();
  expect(projectTranscriptForModel(messages.slice(0, -1))).toEqual([]);
  expect(projectTranscriptForModel(messages)).toEqual([
    expect.objectContaining({
      role: "user",
      synthetic: true,
      content: [
        expect.objectContaining({
          type: "text",
          text: expect.stringMatching(/it grants no permission[\s\S]*toolsAllowMode/),
        }),
      ],
    }),
    question,
  ]);
}

async function shownNoticeRoles(
  sessionKey: string = SESSION,
  noticeTail = "was auto-disabled: proof notice.",
): Promise<unknown[]> {
  return (await readProjectedMessages(sessionKey))
    .filter((message) => JSON.stringify(message).includes(noticeTail))
    .map((message) => message.role);
}

async function createNoticeFixture(deps?: Parameters<typeof createCronFixture>[2]) {
  const config = {
    agents: { entries: { main: { model: "openai/gpt-4.1" } } },
    plugins: { enabled: false },
  } as OpenClawConfig;
  setRuntimeConfigSnapshot(config);
  const { context, read } = createCronFixture(undefined, config, {
    ...deps,
    onEvent(evt, details) {
      if (evt.action === "finished") {
        deps?.onEvent?.(evt, details);
        dispatchGatewayCronFinishedNotifications({
          evt,
          job: evt.job,
          ...details,
          resolveCronAgent: () => ({ agentId: "main", cfg: config }),
          logger: { warn: vi.fn() },
        });
      }
    },
  });
  const job = await context.cron.add({
    name: "Health check",
    enabled: true,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload: { kind: "agentTurn", message: "Check the dashboard." },
    delivery: { mode: "none" },
    owner: { agentId: "main", sessionKey: SESSION },
  });
  const resolver = createGatewayCronTargetResolver(process.env, { warn: vi.fn() }, () => context);
  const enqueueNotice = (text = NOTICE) =>
    resolver.enqueueSessionEvent(text, { agentId: "main", sessionKey: SESSION, jobId: job.id });
  return { context, job, enqueueNotice, resolver, read };
}

it("posts a scheduled job's sign-in notice to its owner without starting another model turn", async () => {
  const enqueue = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
  const { context, job, resolver } = await createNoticeFixture({
    runIsolatedAgentJob: async () => ({
      status: "error",
      error: "Sign in again.",
      errorClassification: { kind: "reason", reason: "auth" },
    }),
    enqueueSessionEvent: enqueue,
  });
  enqueue.mockImplementation(resolver.enqueueSessionEvent);
  using handoff = vi
    .spyOn(sessionEventHandoff, "enqueueSessionEventForHost")
    .mockImplementation(() => {
      throw new Error("Sign-in notice started another model turn");
    });
  expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
  expect(context.cron.getJob(job.id)?.state).toMatchObject({
    lastRunStatus: "error",
    lastErrorReason: "auth",
  });
  await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
  await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
  const text = [
    'Automation "Health check" failed',
    "OpenClaw couldn’t sign in to the model provider.",
    "Check the provider account under Models in the OpenClaw app.",
    "OpenClaw will check again on a later scheduled run.",
  ].join("\n");
  expect(enqueue).toHaveBeenCalledWith(
    text,
    expect.objectContaining({
      agentId: "main",
      sessionKey: SESSION,
      jobId: job.id,
      skipRepairAfterPost: true,
    }),
  );
  expect(await readProjectedMessages(SESSION)).toMatchObject([
    { role: "assistant", content: [{ type: "text", text }] },
  ]);
  expect(handoff).not.toHaveBeenCalled();
});

it.each(["failed", "no exact session"] as const)(
  "keeps a possible-write notice visible without a model turn when direct posting has %s",
  async (outcome) => {
    const { job, resolver } = await createNoticeFixture();
    const sessionKey = outcome === "no exact session" ? "agent:main:missing-notice" : SESSION;
    const targetResolver =
      outcome === "no exact session"
        ? createGatewayCronTargetResolver(process.env, { warn: vi.fn() })
        : resolver;
    using post = vi
      .spyOn(sessionNotice, "postSessionNotice")
      .mockResolvedValue(
        outcome === "failed"
          ? { status: "failed", stage: "transcript", error: "synthetic post failure" }
          : { status: "skipped", reason: "session-changed" },
      );
    using handoff = vi
      .spyOn(sessionEventHandoff, "enqueueSessionEventForHost")
      .mockImplementation(() => {
        throw new Error("Plain possible-write notice started a model turn");
      });
    const text = "This run may have made changes, so it was not retried. Check what changed.";
    try {
      expect(
        await targetResolver.enqueueSessionEvent(text, {
          agentId: "main",
          sessionKey,
          jobId: job.id,
          noticeMode: "post-or-queue",
        }),
      ).toEqual({ ok: true });
      expect(peekSystemEvents(sessionKey)).toContain(text);
      expect(handoff).not.toHaveBeenCalled();
      expect(post).toHaveBeenCalledTimes(outcome === "no exact session" ? 0 : 1);
    } finally {
      drainSystemEvents(sessionKey);
    }
  },
);

it("reports an unavailable owner conversation without queuing instructions for a future turn", async () => {
  const { job } = await createNoticeFixture();
  const sessionKey = "agent:main:missing-owner-notice";
  const resolver = createGatewayCronTargetResolver(process.env, { warn: vi.fn() });
  using post = vi.spyOn(sessionNotice, "postSessionNotice");
  try {
    expect(
      await resolver.enqueueSessionEvent("Renew from the original account.", {
        agentId: "main",
        sessionKey,
        jobId: job.id,
        requireExactSessionKey: true,
        noticeMode: "owner-post",
      }),
    ).toEqual({
      ok: false,
      error: "The notice writer could not post to the original conversation.",
    });
    expect(post).not.toHaveBeenCalled();
    expect(peekSystemEvents(sessionKey)).toEqual([]);
  } finally {
    drainSystemEvents(sessionKey);
  }
});

it.each(["unavailable", "not delivered"] as const)(
  "queues the generated possible-write warning without a model turn when alert transport is %s",
  async (transport) => {
    const enqueue = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
    const { context, job, resolver } = await createNoticeFixture({
      runIsolatedAgentJob: async () => ({
        status: "error",
        error: "Cron job aborted by operator.",
        errorClassification: { kind: "aborted" },
        hadPotentialSideEffects: true,
      }),
      enqueueSessionEvent: enqueue,
      ...(transport === "not delivered"
        ? {
            sendCronFailureAlert: async ({ onDeliverySettled }) => {
              await onDeliverySettled({ delivered: false, status: "not-delivered" });
            },
          }
        : {}),
    });
    enqueue.mockImplementation(resolver.enqueueSessionEvent);
    using post = vi.spyOn(sessionNotice, "postSessionNotice").mockResolvedValue({
      status: "failed",
      stage: "transcript",
      error: "synthetic post failure",
    });
    using handoff = vi
      .spyOn(sessionEventHandoff, "enqueueSessionEventForHost")
      .mockImplementation(() => {
        throw new Error("Possible-write alert started a model turn");
      });
    try {
      expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
      await vi.waitFor(() =>
        expect(peekSystemEvents(SESSION).join("\n")).toContain("may have made changes"),
      );
      expect(enqueue).toHaveBeenCalledOnce();
      await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
      expect(post).toHaveBeenCalledOnce();
      expect(handoff).not.toHaveBeenCalled();
    } finally {
      drainSystemEvents(SESSION);
    }
  },
);

it.each([
  { route: "owner", failedPost: false },
  { route: "owner", failedPost: true },
  { route: "owner with Gateway", failedPost: true },
  { route: "channel", failedPost: false },
  { route: "channel", failedPost: true },
  { route: "webhook", failedPost: false },
  { route: "webhook", failedPost: true },
  { route: "unavailable", failedPost: false },
  { route: "unavailable", failedPost: true },
  { route: "last", failedPost: false },
  { route: "disabled", failedPost: false },
  { route: "below threshold after write", failedPost: false },
  { route: "disabled with Gateway", failedPost: false },
  { route: "below threshold", failedPost: false },
  { route: "below threshold with Gateway", failedPost: false },
] as const)(
  "posts one channel renewal notice with $route alerts (post failed = $failedPost)",
  async ({ route, failedPost }) => {
    const webhookUrl = "https://example.invalid/cron";
    const dashboard = "agent:main:dashboard:report";
    replaceSessionEntrySync(
      { sessionKey: dashboard },
      { sessionId: "dashboard-session", updatedAt: 1 },
    );
    const requiresGatewayAuthorization = route.endsWith("with Gateway");
    const afterWrite = route === "below threshold after write";
    const detail = { kind: "missing-creator-channel", requiresGatewayAuthorization } as const;
    const error = requiresGatewayAuthorization
      ? operatorRefusalText("automation-channel-and-gateway", "run this automation")
      : new MissingCronCreatorChannelError("scheduled").message;
    const logger = { warn: vi.fn() };
    const resolveCronAgent = () => ({ agentId: "main", cfg: getRuntimeConfigSnapshot()! });
    const finished = vi.fn<NonNullable<CronServiceDeps["onEvent"]>>();
    using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockResolvedValue({
      response: new Response(null, { status: 400 }),
      finalUrl: webhookUrl,
      release: async () => {},
    });
    const enqueue = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
    const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async (params) => {
      if (params.mode === "webhook" || route === "last") {
        return sendGatewayCronFailureAlert({ ...params, deps: {}, resolveCronAgent, logger });
      }
      await params.onDeliverySettled({
        delivered: false,
        status: "not-delivered",
        error: "channel unavailable",
      });
    });
    const blocked = async () =>
      ({
        status: "error",
        executionStarted: false,
        error,
        errorClassification: detail,
        failureNotificationDetail: detail,
      }) as const;
    const { context, job, resolver } = await createNoticeFixture({
      evaluateCronTrigger: async ({ onPotentialSideEffects }) => {
        onPotentialSideEffects?.();
        return { kind: "evaluated", fire: true };
      },
      runIsolatedAgentJob: blocked,
      runSessionEvent: blocked,
      enqueueSessionEvent: enqueue,
      sendCronFailureAlert: route === "unavailable" ? undefined : send,
      onEvent: finished,
    });
    const belowThreshold = route.startsWith("below threshold");
    const failureAlert = {
      owner: { after: 1 },
      "owner with Gateway": { after: 1 },
      channel: { after: 1, channel: "whatsapp", to: "owner" },
      webhook: { after: 1, mode: "webhook", to: webhookUrl },
      unavailable: { after: 1, channel: "whatsapp", to: "owner" },
      last: { after: 1, channel: "last" },
      disabled: false,
      "below threshold after write": { after: 2 },
      "disabled with Gateway": false,
      "below threshold": { after: 2 },
      "below threshold with Gateway": { after: 2 },
    } as const;
    await context.cron.update(job.id, {
      ...(route === "webhook" ? { sessionTarget: `session:${dashboard}` as const } : {}),
      ...(!belowThreshold
        ? { schedule: { kind: "at" as const, at: new Date().toISOString() } }
        : {}),
      ...(afterWrite ? { trigger: { script: "return { fire: true };" } } : {}),
      failureAlert: failureAlert[route],
    });
    enqueue.mockImplementation(resolver.enqueueSessionEvent);
    using post = vi.spyOn(sessionNotice, "postSessionNotice");
    if (failedPost) {
      post.mockResolvedValue({
        status: "failed",
        stage: "transcript",
        error: "synthetic post failure",
      });
    }
    using handoff = vi
      .spyOn(sessionEventHandoff, "enqueueSessionEventForHost")
      .mockImplementation(() => {
        throw new Error("Renewing a creator channel requires its owner");
      });
    try {
      expect(await context.cron.run(job.id, belowThreshold ? "force" : "due")).toEqual({
        ok: true,
        ran: true,
      });
      expect(finished).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ jobId: job.id, status: "error" }),
        expect.objectContaining({
          runNotStarted: true,
          failureNotificationDetail: detail,
        }),
      );
      const oneTimeStep = requiresGatewayAuthorization
        ? "Leave the original disabled and choose a future time for the replacement one-time automation."
        : "After saving, enable this one-time automation again for one fresh attempt. To run it later, choose a future time before enabling it.";
      const checkHistory = () => {
        const { entries } = readCronRunHistoryPageForTests({
          storeKey: cronStoreKey(context.cronStorePath),
          jobId: job.id,
        });
        expect(entries).toHaveLength(1);
        expect(entries[0]?.error).toBe(error);
        expect(entries[0]?.summary).toBe(belowThreshold ? undefined : oneTimeStep);
        expect(context.cron.getJob(job.id)?.state.lastError).toBe(error);
      };
      const suppressed = belowThreshold || failureAlert[route] === false;
      if (route === "last") {
        expect(send).toHaveBeenCalledOnce();
        await expect(send.mock.results[0]?.value).resolves.toBeUndefined();
        await waitForGatewayRootWorkIdle({});
        expect(enqueue).not.toHaveBeenCalled();
        expect(context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe(
          "delivered",
        );
        expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
        checkHistory();
        await expectOnlyNextQuestion();
        return;
      }
      if (suppressed) {
        await waitForGatewayRootWorkIdle({});
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        expect(send).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        const text = [
          afterWrite
            ? 'Automation "Health check" failed\nThe trigger ran. This run may have made changes. Check Automation history to see what happened before taking further action.'
            : 'Automation "Health check" did not start.',
          ...(requiresGatewayAuthorization
            ? [
                'This automation has no recorded creator channel. Chat access alone can\'t renew its original Gateway authorization. To run under the channel account, pause the original on the Automations page. Then recreate it in the original chat with the same tools and toolsAllowMode set to "exact".',
              ]
            : [
                "The creator's channel is missing.",
                'In the creator\'s conversation, ask the agent to save the same tool list from the original account. Set toolsAllowMode to "exact" to exclude default tools.',
              ]),
          ...(belowThreshold ? [] : [oneTimeStep]),
        ].join("\n");
        expect(await readProjectedMessages(SESSION)).toMatchObject([
          { role: "assistant", content: [{ type: "text", text }] },
        ]);
        expect(handoff).not.toHaveBeenCalled();
        expect(peekSystemEvents(SESSION)).toEqual([]);
        checkHistory();
        await expectOnlyNextQuestion();
        return;
      }
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      expect(send).toHaveBeenCalledTimes(route === "channel" || route === "webhook" ? 1 : 0);
      expect(enqueue.mock.calls[0]?.[1]).toMatchObject({
        agentId: "main",
        sessionKey: SESSION,
        noticeMode: "owner-post",
        requireExactSessionKey: true,
      });
      if (route === "webhook" || route === "channel") {
        expect(enqueue.mock.calls[0]?.[1]?.deliver).toBe(false);
      }
      if (route === "channel") {
        expect(send.mock.calls[0]?.[0]).toMatchObject({ channel: "whatsapp", to: "owner" });
      }
      if (route === "webhook") {
        expect(webhook).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[0].payload.text).toContain("Last error: ");
        expect(send.mock.calls[0]?.[0].payload.text).not.toContain("choose a future time");
      }
      const result = await enqueue.mock.results[0]?.value;
      await waitForGatewayRootWorkIdle({});
      await vi.waitFor(() => {
        const state = context.cron.getJob(job.id)?.state;
        expect(state?.lastFailureNotificationDeliveryStatus).toBe(
          failedPost ? "unknown" : "delivered",
        );
        if (route === "webhook" || route === "channel") {
          expect(state?.lastFailureNotificationDeliveryError).toContain(
            route === "webhook" ? "HTTP 400" : "channel unavailable",
          );
        }
      });
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(post).toHaveBeenCalledOnce();
      expect(handoff).not.toHaveBeenCalled();
      const text = enqueue.mock.calls[0]?.[0];
      expect(text).toContain(
        requiresGatewayAuthorization
          ? 'toolsAllowMode set to "exact"'
          : 'toolsAllowMode to "exact"',
      );
      expect(text).toContain(oneTimeStep);
      expect(
        await drainFormattedSystemEvents({
          cfg: getRuntimeConfigSnapshot()!,
          agentId: "main",
          sessionKey: SESSION,
          isMainSession: true,
          isNewSession: false,
        }),
      ).toBeUndefined();
      expect(result).toEqual(
        failedPost
          ? {
              ok: false,
              error: "The notice writer could not post to the original conversation.",
              deliveryUnknown: true,
            }
          : { ok: true },
      );
      checkHistory();
      expect(peekSystemEvents(SESSION)).toEqual([]);
      expect(peekSystemEvents(dashboard)).toEqual([]);
      expect(await readProjectedMessages(dashboard)).toEqual([]);
      expect(await readProjectedMessages(SESSION)).toMatchObject(
        failedPost ? [] : [{ role: "assistant", content: [{ type: "text", text }] }],
      );
    } finally {
      drainSystemEvents(SESSION);
      drainSystemEvents(dashboard);
    }
  },
);

function blockedRenewalRun() {
  const detail = { kind: "missing-creator-channel", requiresGatewayAuthorization: false } as const;
  return {
    status: "error",
    executionStarted: false,
    error: new MissingCronCreatorChannelError("scheduled").message,
    errorClassification: detail,
    failureNotificationDetail: detail,
  } as const;
}

it.each(["inherited report", "rejected webhook", "rejected chat"])(
  "keeps renewal private after a trigger write: %s",
  async (route) => {
    const url = "https://example.invalid/alert";
    using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockResolvedValue({
      response: new Response(null, { status: 400 }),
      finalUrl: url,
      release: async () => {},
    });
    const { context, job, enqueue, send } = await createRenewalAlertFixture(undefined, {
      evaluateCronTrigger: async ({ onPotentialSideEffects }) => {
        onPotentialSideEffects?.();
        return { kind: "evaluated", fire: true };
      },
    });
    const rejected = route === "rejected webhook";
    if (route === "rejected chat") {
      send.mockImplementation(({ onDeliverySettled }) =>
        onDeliverySettled({
          delivered: false,
          status: "not-delivered",
          error: "channel unavailable",
        }),
      );
    } else if (!rejected) {
      send.mockResolvedValue(undefined);
    }
    await context.cron.update(job.id, {
      trigger: { script: "return {fire:true};" },
      delivery: { mode: "announce", channel: "telegram", to: "report" },
      failureAlert:
        route === "rejected chat"
          ? { after: 1, mode: "announce", channel: "telegram", to: "alert" }
          : rejected
            ? { after: 1, mode: "webhook", to: url }
            : { after: 1 },
    });
    await context.cron.run(job.id, "force");
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
    await waitForGatewayRootWorkIdle({});
    expect(send).toHaveBeenCalledTimes(route === "inherited report" ? 0 : 1);
    expect(webhook).toHaveBeenCalledTimes(rejected ? 1 : 0);
    expect(enqueue.mock.calls[0]?.[0]).not.toMatch(/run it again/i);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /may have made changes.*Check Automation history.*\nThe creator's channel is missing/u,
      ),
      expect.objectContaining({ sessionKey: SESSION, noticeMode: "owner-post" }),
    );
  },
);

async function createRenewalAlertFixture(
  cronConfig?: CronServiceDeps["cronConfig"],
  overrides?: Pick<
    Partial<CronServiceDeps>,
    "nowMs" | "evaluateCronTrigger" | "runIsolatedAgentJob"
  >,
) {
  const enqueue = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
  const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>((params) =>
    sendGatewayCronFailureAlert({
      ...params,
      deps: {},
      logger: { warn: vi.fn() },
      resolveCronAgent: () => ({ agentId: "main", cfg: getRuntimeConfigSnapshot()! }),
    }),
  );
  const { context, job, resolver, read } = await createNoticeFixture({
    cronConfig,
    ...overrides,
    runIsolatedAgentJob: overrides?.runIsolatedAgentJob ?? (async () => blockedRenewalRun()),
    enqueueSessionEvent: enqueue,
    sendCronFailureAlert: send,
  });
  enqueue.mockImplementation(resolver.enqueueSessionEvent);
  return { context, job, resolver, enqueue, send, read };
}

async function createConditionalRenewalFixture(
  route: boolean | "owner" | "webhook" | "last" = false,
) {
  let now = Date.now();
  type Step = "failed" | "agent" | "condition" | "quiet" | "success";
  let step: Step = "failed";
  const trigger = vi.fn<NonNullable<CronServiceDeps["evaluateCronTrigger"]>>(async () => {
    if (step === "condition") {
      const { error, errorClassification } = blockedRenewalRun();
      return { kind: "error", code: "internal_error", error, errorClassification };
    }
    return { kind: "evaluated", fire: step !== "quiet" };
  });
  const runAgent = vi.fn<NonNullable<CronServiceDeps["runIsolatedAgentJob"]>>(async () => {
    if (step === "agent") {
      return blockedRenewalRun();
    }
    return step === "success" ? { status: "ok" } : { status: "error", error: "report failed" };
  });
  const { context, job, read, send, enqueue } = await createRenewalAlertFixture(undefined, {
    nowMs: () => now,
    evaluateCronTrigger: trigger,
    runIsolatedAgentJob: runAgent,
  });
  if (route === true) {
    send.mockImplementation(async (params) => {
      await params.onDeliverySettled({ delivered: true, status: "delivered" });
    });
  }
  await context.cron.update(job.id, {
    trigger: { script: "return { fire: true };" },
    failureAlert:
      route === false
        ? false
        : route === "last"
          ? { after: 1, channel: "last" }
          : route === "owner"
            ? { after: 1 }
            : { after: 1, mode: "webhook", to: "https://example.invalid/alert" },
  });
  const fire = async (next: Step, advance = 60_000) => {
    step = next;
    now += advance;
    expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
  };
  const readState = async () =>
    expectDefined((await read()).find((item) => item.id === job.id)?.state, "stored job");
  const run = async (next: Step, count: number, advance?: number) => {
    const postIndex = enqueue.mock.calls.length;
    await fire(next, advance);
    await waitForGatewayRootWorkIdle({});
    if (typeof route === "string") {
      const post = enqueue.mock.results[postIndex];
      if (post) {
        await expect(post.value).resolves.toEqual({ ok: true });
      }
      await vi.waitFor(() =>
        expect(context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).not.toBe(
          "unknown",
        ),
      );
    }
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toHaveLength(count);
    const state = await readState();
    if (step !== "success") {
      expect(state.failureAlertIncident?.scope).toBe("run");
    }
    return state;
  };
  return {
    run,
    fire,
    readState,
    context,
    job,
    enqueue,
    runAgent,
    trigger,
    send,
    disableAlerts: () => context.cron.update(job.id, { failureAlert: false }),
    nowMs: () => now,
  };
}

it.each([
  ["condition", "quiet", false],
  ["condition", "quiet", true],
  ["condition", "fired", false],
  ["agent", "quiet", false],
] as const)(
  "scopes the %s renewal after the condition recovers (%s, prior alert = %s)",
  async (owner, recovery, priorAlert) => {
    const { run, runAgent, trigger, send, disableAlerts, nowMs } =
      await createConditionalRenewalFixture(priorAlert);
    const failed = await run("failed", 0);
    if (priorAlert) {
      expect(failed.lastFailureAlertAtMs).toBe(nowMs());
      await disableAlerts();
    }
    expect(runAgent).toHaveBeenCalledOnce();
    const blocked = await run(owner, 1, priorAlert ? 3_660_000 : 60_000);
    const scope = owner === "condition" ? "trigger" : "run";
    const first = blocked.failureAlertIncident?.renewalOutcomes?.[scope];
    expect(first?.id).toBeTruthy();
    expect((await run(owner, 1)).failureAlertIncident?.renewalOutcomes?.[scope]).toEqual(first);
    const after = await run(recovery === "quiet" ? "quiet" : "failed", 1);
    expect(after.failureAlertIncident?.renewalOutcomes?.[scope]).toEqual(
      owner === "condition" ? undefined : first,
    );
    expect(after.lastFailureAlertAtMs).toBe(failed.lastFailureAlertAtMs);
    expect(after.lastFailureNotificationId).toBe(failed.lastFailureNotificationId);
    expect(runAgent).toHaveBeenCalledTimes(owner === "agent" ? 3 : recovery === "quiet" ? 1 : 2);
    const count = owner === "condition" ? 2 : 1;
    await run(owner, count);
    await run(owner, count);
    expect(trigger).toHaveBeenCalledTimes(6);
    expect(send).toHaveBeenCalledTimes(priorAlert ? 1 : 0);
    await expectOnlyNextQuestion();
  },
);

it.each(["quiet", "fired", "missed"] as const)(
  "keeps interleaved renewal reminders independent when the condition is %s",
  async (recovery) => {
    const { run, send } = await createConditionalRenewalFixture();
    const hour = 3_600_000;
    using lookup = vi.spyOn(sessionStore, "loadGatewaySessionEntryReadOnlyInWorker");
    const agent = (await run("agent", 1)).failureAlertIncident?.renewalOutcomes?.run;
    expect(agent?.id).toBeTruthy();
    await run("condition", 1, hour - 1);
    if (recovery === "missed") {
      lookup.mockRejectedValueOnce(new Error("condition owner lookup failed"));
    }
    const initial = (await run("condition", recovery === "missed" ? 1 : 2, 1)).failureAlertIncident
      ?.renewalOutcomes;
    expect(initial?.run).toEqual(agent);
    expect(Boolean(initial?.trigger)).toBe(recovery !== "missed");
    const both = (await run("condition", 2, hour)).failureAlertIncident?.renewalOutcomes;
    expect(both?.run).toEqual(agent);
    expect(both?.trigger?.id).toBeTruthy();
    if (recovery === "quiet") {
      expect((await run("quiet", 2, 1)).failureAlertIncident?.renewalOutcomes).toEqual({
        run: agent,
      });
    }
    expect((await run("agent", 2, hour)).failureAlertIncident?.renewalOutcomes).toEqual({
      run: agent,
    });
    const reopened = (await run("condition", 3, 1)).failureAlertIncident?.renewalOutcomes;
    expect(reopened?.trigger?.id).toBeTruthy();
    expect(reopened?.trigger?.id).not.toBe(both?.trigger?.id);
    expect((await run("agent", 3, 20 * hour)).failureAlertIncident?.renewalOutcomes?.run).toEqual(
      agent,
    );
    const nextDay = (await run("agent", 4, hour)).failureAlertIncident?.renewalOutcomes?.run;
    expect(nextDay?.id).toBeTruthy();
    expect(nextDay?.id).not.toBe(agent?.id);
    expect((await run("success", 4)).failureAlertIncident).toBeUndefined();
    await run("agent", 5);
    expect(send).not.toHaveBeenCalled();
    await expectOnlyNextQuestion();
  },
);

it.each(["webhook", "last", "owner", "delivered webhook"] as const)(
  "keeps routed renewal notices separate from the %s receipt across scopes",
  async (route) => {
    const external = route === "webhook" || route === "delivered webhook";
    const firstDelivered = route === "delivered webhook";
    let attempts = 0;
    using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockImplementation(async () => ({
      response: new Response(null, { status: ++attempts === 1 && firstDelivered ? 204 : 400 }),
      finalUrl: "https://example.invalid/alert",
      release: async () => {},
    }));
    const { run, send, enqueue } = await createConditionalRenewalFixture(
      external ? "webhook" : route,
    );
    const hour = 3_600_000;
    const agent = await run("agent", firstDelivered ? 0 : 1);
    const condition = await run("condition", firstDelivered ? 1 : 2, hour);
    const again = await run("agent", 2, hour);
    expect(webhook).toHaveBeenCalledTimes(external ? 3 : 0);
    expect(send).toHaveBeenCalledTimes(route === "owner" ? 0 : 3);
    expect(enqueue).toHaveBeenCalledTimes(route === "last" ? 0 : 2);
    if (external) {
      expect(again.lastFailureNotificationId).not.toBe(condition.lastFailureNotificationId);
      expect(again.lastFailureNotificationDeliveryStatus).toBe(
        firstDelivered ? "delivered" : "not-delivered",
      );
      expect(again.lastFailureNotificationDeliveryError).toContain("HTTP 400");
    } else if (route === "last") {
      expect(agent.lastFailureNotificationDeliveryStatus).toBe("delivered");
      expect(condition.lastFailureNotificationDeliveryStatus).toBe("delivered");
      expect(again.lastFailureNotificationDeliveryStatus).toBe("not-requested");
    }
    expect(Boolean(agent.failureAlertIncident?.renewalOutcomes?.run)).toBe(!firstDelivered);
    expect(condition.failureAlertIncident?.renewalOutcomes?.trigger?.id).toBeTruthy();
    const current = again.failureAlertIncident?.renewalOutcomes;
    expect(current?.trigger).toBeUndefined();
    expect(current?.run?.id).toBeTruthy();
    if (!firstDelivered) {
      expect(current?.run).toEqual(agent.failureAlertIncident?.renewalOutcomes?.run);
    }
    await run("agent", 2, 60_000);
    const { messages, question } = await contextWithNextQuestion();
    expect(messages.at(-1)).toEqual(question);
    expect(projectTranscriptForModel(messages.slice(0, -1))).toEqual([]);
  },
);

it.each(["agent", "condition"] as const)(
  "settles the pending routed renewal webhook only while its %s failure is active",
  async (pending) => {
    const release = Promise.withResolvers<void>();
    using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockImplementation(async () => {
      await release.promise;
      return {
        response: new Response(null, { status: 400 }),
        finalUrl: "https://example.invalid/alert",
        release: async () => {},
      };
    });
    const { fire, readState, send, enqueue, context, job } =
      await createConditionalRenewalFixture("webhook");
    const active = pending === "agent";
    if (!active) {
      await context.cron.update(job.id, { failureAlert: false });
      await fire("agent");
      await waitForGatewayRootWorkIdle({});
      await context.cron.update(job.id, {
        failureAlert: { after: 1, mode: "webhook", to: "https://example.invalid/alert" },
      });
    }
    try {
      await fire(pending, 3_600_000);
      await vi.waitFor(() => expect(webhook).toHaveBeenCalledOnce());
      const first = await readState();
      expect(first.lastFailureNotificationDeliveryStatus).toBe("unknown");
      await fire("condition");
      const next = await readState();
      expect(next.lastFailureNotificationId).toBe(first.lastFailureNotificationId);
      expect(next.lastFailureAlertAtMs).toBe(first.lastFailureAlertAtMs);
      expect(next.lastFailureNotificationDeliveryStatus).toBe("unknown");
      const { entries } = readCronRunHistoryPageForTests({
        storeKey: cronStoreKey(context.cronStorePath),
        jobId: job.id,
      });
      const suppressed = expectDefined(
        entries.find((entry) => entry.runAtMs === next.lastRunAtMs),
        "suppressed condition",
      );
      expect(suppressed.failureNotificationDelivery).toBeUndefined();
      await fire("quiet");
      expect((await readState()).lastFailureNotificationDeliveryStatus).toBe(
        active ? "unknown" : "not-requested",
      );
    } finally {
      release.resolve();
      await expect(send.mock.results[0]?.value).rejects.toThrow("HTTP 400");
      await waitForGatewayRootWorkIdle({});
    }
    expect(send).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledTimes(active ? 1 : 0);
    if (active) {
      await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
      await vi.waitFor(() =>
        expect(context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe(
          "delivered",
        ),
      );
    }
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
    const settled = await readState();
    expect(settled.lastFailureNotificationDeliveryStatus).toBe(
      active ? "delivered" : "not-requested",
    );
    if (active) {
      expect(settled.lastFailureNotificationDeliveryError).toContain("HTTP 400");
    }
    const { messages, question } = await contextWithNextQuestion();
    expect(messages.at(-1)).toEqual(question);
    expect(projectTranscriptForModel(messages.slice(0, -1))).toEqual([]);
  },
);

it("reopens the private renewal reminder after a day or a successful run", async () => {
  let now = Date.now();
  let blocked = true;
  const { context, job } = await createNoticeFixture({
    nowMs: () => now,
    runIsolatedAgentJob: async () => (blocked ? blockedRenewalRun() : { status: "ok" }),
  });
  await context.cron.update(job.id, { failureAlert: false });
  const run = async (advance: number, count: number) => {
    now += advance;
    expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
    await waitForGatewayRootWorkIdle({});
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toHaveLength(count);
    expect(context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe(
      "not-requested",
    );
  };
  const hour = 60 * 60_000;
  await run(1, 1);
  await run(23 * hour, 1);
  await run(hour, 2);
  blocked = false;
  await run(1, 2);
  blocked = true;
  await run(1, 3);
});

it.each([
  { route: "disabled", attempts: [0, 0, 0, 0] },
  { route: "below threshold", attempts: [0, 0, 0, 0] },
  { route: "webhook", attempts: [0, 0, 1, 1] },
  { route: "rejected webhook", attempts: [0, 0, 1, 2] },
] as const)(
  "keeps one private renewal notice across consecutive failures with $route alerts",
  async ({ route, attempts }) => {
    const url = "https://example.invalid/threshold";
    const routed = route === "webhook" || route === "rejected webhook";
    const rejected = route === "rejected webhook";
    using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockResolvedValue({
      response: new Response(null, { status: rejected ? 400 : 204 }),
      finalUrl: url,
      release: async () => {},
    });
    const { context, job, enqueue, send } = await createRenewalAlertFixture();
    await context.cron.update(job.id, {
      failureAlert:
        route === "disabled"
          ? false
          : { after: 3, ...(routed ? { mode: "webhook" as const, to: url } : {}) },
    });
    for (const [index, expected] of attempts.entries()) {
      expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
      await waitForGatewayRootWorkIdle({});
      if (expected > (attempts[index - 1] ?? 0)) {
        const receipt = send.mock.results.at(-1)?.value;
        if (rejected) {
          await expect(receipt).rejects.toThrow("HTTP 400");
        } else {
          await expect(receipt).resolves.toBeUndefined();
        }
      }
      expect(send).toHaveBeenCalledTimes(expected);
      expect(webhook).toHaveBeenCalledTimes(expected);
      expect(enqueue).not.toHaveBeenCalled();
      expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
      expect(context.cron.getJob(job.id)?.state.consecutiveErrors).toBe(index + 1);
    }
    const { entries } = readCronRunHistoryPageForTests({
      storeKey: cronStoreKey(context.cronStorePath),
      jobId: job.id,
    });
    expect(entries).toHaveLength(4);
    expect(entries.filter((entry) => entry.failureNotificationDelivery)).toHaveLength(attempts[3]);
    await expectOnlyNextQuestion();
  },
);

it.each([204, 400, "lost response"] as const)(
  "uses the inherited webhook for a blocked one-time job (%s)",
  async (outcome) => {
    const url = "https://example.invalid/inherited";
    using webhook = vi
      .spyOn(fetchGuard, "fetchWithSsrFGuard")
      .mockImplementation(async (request) => {
        request.beforeRequest?.();
        if (outcome === "lost response") {
          throw new Error(outcome);
        }
        request.onResponse?.(outcome);
        return {
          response: new Response(null, { status: outcome }),
          finalUrl: url,
          release: async () => {},
        };
      });
    const { context, job, enqueue, send } = await createRenewalAlertFixture({
      failureAlert: { enabled: true, after: 3, mode: "webhook", to: url },
    });
    await context.cron.update(job.id, { schedule: { kind: "at", at: new Date().toISOString() } });
    expect(await context.cron.run(job.id, "due")).toEqual({ ok: true, ran: true });
    await waitForGatewayRootWorkIdle({});
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({ mode: "webhook", to: url });
    const receipt = send.mock.results[0]?.value;
    if (outcome === 204) {
      await expect(receipt).resolves.toBeUndefined();
    } else {
      await expect(receipt).rejects.toThrow(outcome === 400 ? "HTTP 400" : outcome);
    }
    expect(webhook).toHaveBeenCalledOnce();
    const refused = outcome === 400;
    expect(enqueue).toHaveBeenCalledTimes(refused ? 1 : 0);
    if (refused) {
      expect(enqueue.mock.calls[0]?.[1]).toMatchObject({
        sessionKey: SESSION,
        requireExactSessionKey: true,
        noticeMode: "owner-post",
        deliver: false,
      });
      await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
    }
    await vi.waitFor(() =>
      expect(context.cron.getJob(job.id)?.state).toMatchObject({
        oneShotEnded: true,
        lastFailureNotificationDeliveryStatus:
          outcome === "lost response" ? "unknown" : "delivered",
        ...(refused
          ? { lastFailureNotificationDeliveryError: expect.stringContaining("HTTP 400") }
          : {}),
      }),
    );
    expect(await shownNoticeRoles(SESSION, "one-time automation")).toEqual(
      refused ? ["assistant"] : [],
    );
  },
);

function interruptRenewalCommit(
  failure: "read failed" | "refused" | "lost acknowledgement",
  error: string,
  onAttempt?: () => void,
) {
  const commit = conversationResult.commitCronConversationResult;
  const persist = sessionAccessor.persistSessionTranscriptTurn;
  return vi
    .spyOn(conversationResult, "commitCronConversationResult")
    .mockImplementationOnce(async (params) => {
      using read = vi.spyOn(sessionReads, "withSessionEntryReadOnlyInWorker");
      using write = vi.spyOn(sessionAccessor, "persistSessionTranscriptTurn");
      if (failure === "read failed") {
        read.mockRejectedValueOnce(new Error(error));
      } else {
        write.mockImplementationOnce(async (...args) => {
          onAttempt?.();
          if (failure === "refused") {
            return { messages: [], rejectedReason: "session-rebound", sessionEntry: undefined };
          }
          await persist(...args);
          throw new Error(error);
        });
      }
      return await commit(params);
    });
}

it.each([
  ["disabled", "lookup"],
  ["below threshold", "refused"],
  ["rejected webhook", "lookup"],
  ["disabled", "lost acknowledgement"],
  ["rejected webhook", "lost acknowledgement"],
] as const)("settles a private renewal post with %s alerts (%s)", async (route, first) => {
  const url = "https://example.invalid/threshold";
  const routed = route === "rejected webhook";
  const uncertain = first === "lost acknowledgement";
  using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockImplementation(async () => ({
    response: new Response(null, { status: 400 }),
    finalUrl: url,
    release: async () => {},
  }));
  const { context, job, enqueue, send } = await createRenewalAlertFixture();
  await context.cron.update(job.id, {
    failureAlert:
      route === "disabled" ? false : routed ? { after: 2, mode: "webhook", to: url } : { after: 4 },
  });
  using lookup = vi.spyOn(sessionStore, "loadGatewaySessionEntryReadOnlyInWorker");
  if (first === "lookup") {
    lookup.mockRejectedValueOnce(new Error("owner lookup failed"));
  }
  using conversation =
    first === "lookup"
      ? undefined
      : interruptRenewalCommit(first, "lost acknowledgement after commit");
  const run = async () => {
    expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
    await waitForGatewayRootWorkIdle({});
  };
  await run();
  expect(lookup).toHaveBeenCalledOnce();
  if (first === "lookup") {
    await expect(lookup.mock.results[0]?.value).rejects.toThrow("owner lookup failed");
  } else if (first === "refused") {
    await expect(conversation?.mock.results[0]?.value).resolves.toMatchObject({
      ok: false,
      reason: "session-rebound",
    });
  } else {
    await expect(conversation?.mock.results[0]?.value).rejects.toThrow(
      "lost acknowledgement after commit",
    );
  }
  expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(uncertain ? ["assistant"] : []);
  expect(context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe(
    "not-requested",
  );
  expect(send).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  await run();
  if (routed) {
    await expect(send.mock.results[0]?.value).rejects.toThrow("HTTP 400");
    if (!uncertain) {
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
    }
    await vi.waitFor(() =>
      expect(context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe(
        uncertain ? "not-delivered" : "delivered",
      ),
    );
  }
  expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
  await run();
  if (routed && uncertain) {
    await expect(send.mock.results[1]?.value).rejects.toThrow("HTTP 400");
  }
  expect(webhook).toHaveBeenCalledTimes(routed ? (uncertain ? 2 : 1) : 0);
  expect(enqueue).toHaveBeenCalledTimes(routed && !uncertain ? 1 : 0);
  expect(lookup).toHaveBeenCalledTimes(routed || uncertain ? 1 : 2);
  expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
  if (routed && !uncertain) {
    await expectQuotedRenewalWithNextQuestion();
  } else {
    await expectOnlyNextQuestion();
  }
});

it.each([
  ["webhook", "before"],
  ["webhook", "after"],
  ["last", "before"],
  ["last", "after"],
] as const)(
  "rechecks a pending reminder for %s when lookup fails %s settlement",
  async (route, timing) => {
    const { context, job, enqueue, send } = await createRenewalAlertFixture();
    const external = route === "webhook";
    const url = "https://example.invalid/threshold";
    await context.cron.update(job.id, {
      failureAlert: external
        ? { after: 2, mode: "webhook", to: url }
        : { after: 2, channel: "last" },
    });
    const pending = Promise.withResolvers<never>();
    const release = Promise.withResolvers<void>();
    using lookup = vi
      .spyOn(sessionStore, "loadGatewaySessionEntryReadOnlyInWorker")
      .mockImplementationOnce(() => pending.promise);
    using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockImplementation(async () => {
      await release.promise;
      return {
        response: new Response(null, { status: 400 }),
        finalUrl: url,
        release: async () => {},
      };
    });
    if (!external) {
      const deliver = expectDefined(send.getMockImplementation(), "Gateway alert transport");
      send.mockImplementationOnce(async (params) => {
        await release.promise;
        await deliver(params);
      });
    }
    const state = () => expectDefined(context.cron.getJob(job.id), "current job").state;
    const run = async () => {
      expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
    };
    await run();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    try {
      const prior = state().failureAlertIncident?.renewalOutcomes?.run;
      expect(prior?.id).toBeTruthy();
      await run();
      await vi.waitFor(() => expect(external ? webhook : send).toHaveBeenCalledOnce());
      expect(state().lastFailureNotificationDeliveryStatus).toBe("unknown");
      expect(state().failureAlertIncident?.renewalOutcomes?.run).toEqual(prior);
      if (timing === "before") {
        pending.reject(new Error("owner lookup failed"));
        await vi.waitFor(() =>
          expect(state().failureAlertIncident?.renewalOutcomes?.run).toBeUndefined(),
        );
      }
      release.resolve();
      const alert = send.mock.results[0]?.value;
      if (external) {
        await expect(alert).rejects.toThrow("HTTP 400");
      } else {
        await expect(alert).resolves.toBeUndefined();
      }
      if (timing === "after") {
        expect(state().failureAlertIncident?.renewalOutcomes?.run).toEqual(prior);
        expect(state().lastFailureNotificationDeliveryStatus).toBe(
          external ? "not-delivered" : "not-requested",
        );
        if (external) {
          expect(state().lastFailureNotificationDeliveryError).toContain("HTTP 400");
        } else {
          expect(state().lastFailureAlertAtMs).toBeUndefined();
        }
      }
    } finally {
      pending.reject(new Error("owner lookup failed"));
      release.resolve();
      await waitForGatewayRootWorkIdle({});
    }
    if (timing === "after") {
      expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual([]);
      expect(state().failureAlertIncident?.renewalOutcomes?.run).toBeUndefined();
      await run();
      await waitForGatewayRootWorkIdle({});
    }
    expect(enqueue).toHaveBeenCalledTimes(external ? 1 : 0);
    if (external) {
      await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
    }
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
    await vi.waitFor(() => expect(state().lastFailureNotificationDeliveryStatus).toBe("delivered"));
    expect(state().failureAlertIncident?.renewalOutcomes?.run?.id).toBe(
      state().lastFailureNotificationId,
    );
    await run();
    await waitForGatewayRootWorkIdle({});
    expect(send).toHaveBeenCalledTimes(timing === "after" ? 2 : 1);
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
  },
);

it.each([false, true])(
  "settles a late private renewal post only for its own incident (recovered = %s)",
  async (recover) => {
    let blocked = true;
    const { context, job } = await createNoticeFixture({
      runIsolatedAgentJob: async () => (blocked ? blockedRenewalRun() : { status: "ok" }),
    });
    await context.cron.update(job.id, { failureAlert: false });
    const pending = Promise.withResolvers<never>();
    using commit = vi.spyOn(conversationResult, "commitCronConversationResult");
    using lookup = vi
      .spyOn(sessionStore, "loadGatewaySessionEntryReadOnlyInWorker")
      .mockImplementationOnce(() => pending.promise);
    const run = async () => {
      expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
    };
    try {
      await run();
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      blocked = !recover;
      await run();
      if (recover) {
        blocked = true;
        await run();
        await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
        await expect(commit.mock.results[0]?.value).resolves.toMatchObject({ ok: true });
        expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
      } else {
        expect(lookup).toHaveBeenCalledOnce();
      }
    } finally {
      pending.reject(new Error("owner lookup failed late"));
      await waitForGatewayRootWorkIdle({});
    }
    await run();
    await waitForGatewayRootWorkIdle({});
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
    await expectOnlyNextQuestion();
  },
);

it.each([
  ["read failed", "conversation lookup failed"],
  ["refused", "session-rebound"],
  ["lost acknowledgement", "lost acknowledgement after commit"],
] as const)(
  "settles a last-route renewal after a conversation failure (%s)",
  async (failure, error) => {
    const { context, job, enqueue, send } = await createRenewalAlertFixture();
    await context.cron.update(job.id, { failureAlert: { after: 1, channel: "last" } });
    const uncertain = failure === "lost acknowledgement";
    const attempted = vi.fn();
    using conversation = interruptRenewalCommit(failure, error, attempted);
    const run = async () => {
      expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
      await waitForGatewayRootWorkIdle({});
    };
    await run();
    expect(send).toHaveBeenCalledOnce();
    await expect(send.mock.results[0]?.value).rejects.toThrow(error);
    expect(attempted).toHaveBeenCalledTimes(failure === "read failed" ? 0 : 1);
    await Promise.all(enqueue.mock.results.map((result) => result.value));
    if (!uncertain) {
      expect(enqueue).toHaveBeenCalledOnce();
      expect(enqueue.mock.calls[0]?.[1]).toMatchObject({
        sessionKey: SESSION,
        requireExactSessionKey: true,
        noticeMode: "owner-post",
        deliver: false,
      });
    }
    const expectedPosts = uncertain ? 0 : 1;
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
    expect(enqueue).toHaveBeenCalledTimes(expectedPosts);
    await vi.waitFor(() =>
      expect(context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus).toBe(
        uncertain ? "unknown" : "delivered",
      ),
    );
    await run();
    expect(conversation).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledTimes(expectedPosts);
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
  },
);

it.each([
  "origin unavailable",
  "job target unavailable",
  "host target unavailable",
  "target invalidated",
  "final session read failed",
  "rejected",
  "uncertain",
  "not dispatched",
  "partial",
  "retained",
  "sent before rebound",
  "suppressed before rebound",
  "identityless before rebound",
  "prior receipt before rebound",
  "permanently refused",
  "permanently refused before rebound",
] as const)("settles owner renewal notices when the first post is %s", async (first) => {
  const enqueue = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
  const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>();
  const origin = vi.fn<NonNullable<CronServiceDeps["resolveOriginDeliveryContext"]>>();
  const { context, job, resolver } = await createNoticeFixture({
    resolveOriginDeliveryContext: origin,
    runIsolatedAgentJob: async () => blockedRenewalRun(),
    enqueueSessionEvent: enqueue,
    sendCronFailureAlert: send,
  });
  await context.cron.update(job.id, { failureAlert: { after: 1 } });
  const targetResolver =
    first === "host target unavailable"
      ? createGatewayCronTargetResolver(process.env, { warn: vi.fn() })
      : resolver;
  enqueue.mockImplementation(targetResolver.enqueueSessionEvent);
  const write = sessionNotice.postSessionNotice;
  const orderedRead = vi.fn();
  using post = vi.spyOn(sessionNotice, "postSessionNotice");
  using route = vi.spyOn(deliveryInfo, "extractDeliveryInfo");
  const sendBatch = messageRuntime.sendDurableMessageBatchCore;
  using batch = vi.spyOn(messageRuntime, "sendDurableMessageBatchCore");
  const rebound = first.endsWith("before rebound");
  const sendText = vi.fn(async () => ({
    channel: "telegram",
    messageId:
      first === "sent before rebound" || first === "prior receipt before rebound" ? "sent" : "",
    ...(first === "suppressed before rebound" ? { outcome: "not_sent" as const } : {}),
  }));
  const permanent = first.startsWith("permanently refused");
  if (permanent) {
    sendText.mockRejectedValue(
      new PlatformMessageNotDispatchedError("channel refused", {
        cause: undefined,
        retryable: false,
      }),
    );
  }
  using capture = vi.spyOn(cronJobTurnTarget, "captureCronJobTurnTarget");
  const append = transcript.appendAssistantMessageToSessionTranscript;
  using receipt = vi.spyOn(transcript, "appendAssistantMessageToSessionTranscript");
  using hostCapture = vi.spyOn(sessionEventHandoff, "captureSessionEventTargetForHost");
  const beforePost =
    first === "origin unavailable" ||
    first === "job target unavailable" ||
    first === "host target unavailable" ||
    first === "target invalidated";
  if (first === "origin unavailable") {
    origin.mockRejectedValueOnce(new Error("origin read failed"));
  } else if (first === "job target unavailable") {
    capture.mockRejectedValueOnce(new Error("session read failed"));
  } else if (first === "host target unavailable") {
    hostCapture.mockRejectedValueOnce(new Error("session read failed"));
  } else if (first === "target invalidated") {
    const target = await cronJobTurnTarget.captureCronJobTurnTarget({
      job,
      agentId: "main",
      sessionKey: SESSION,
      context,
      purpose: "notice",
    });
    target.assertCurrent = () => {
      throw new Error("target invalidated");
    };
    capture.mockResolvedValueOnce(target);
  } else if (first === "final session read failed") {
    post.mockImplementationOnce(async (params) => {
      using read = vi.spyOn(sessionReads, "withSessionEntriesFromStoresInWorker");
      read.mockImplementationOnce(async (_inputs, _consume, options) => {
        orderedRead(options?.ordered);
        throw new Error("session read failed after target capture");
      });
      return await write(params);
    });
  } else if (first === "rejected") {
    post.mockResolvedValueOnce({ status: "skipped", reason: "session-changed" });
  } else {
    route.mockResolvedValue({
      deliveryContext: { channel: "telegram", to: "123" },
      threadId: undefined,
    });
    if (rebound) {
      receipt.mockImplementationOnce((params) =>
        append({ ...params, expectedSessionId: "replaced" }),
      );
    }
    if (rebound || permanent) {
      batch.mockImplementationOnce(async (...args) => {
        const previous = captureActivePluginRegistrySnapshot();
        using _ = { [Symbol.dispose]: () => rollbackStagedPluginRegistry(previous) };
        const plugin = createOutboundTestPlugin({
          id: "telegram",
          outbound: { deliveryMode: "direct", sendText },
        });
        stageActivePluginRegistry(
          createTestRegistry([{ pluginId: "telegram", plugin, source: "test" }]),
          null,
          "default",
        );
        if (first === "prior receipt before rebound") {
          await expect(sendBatch(...args)).resolves.toMatchObject({ status: "sent" });
        }
        return await sendBatch(...args);
      });
    } else {
      const refusal = new PlatformMessageNotDispatchedError("not dispatched", {
        cause: new Error("channel not ready"),
      });
      const held = new OutboundDeliveryError("queued", { cause: refusal });
      held.queueCustody = "held";
      batch.mockResolvedValue(
        first === "partial"
          ? {
              status: "partial_failed",
              error: refusal,
              sentBeforeError: true,
              results: [],
              receipt: { platformMessageIds: ["sent"], parts: [], sentAt: 0 },
            }
          : {
              status: "failed",
              error:
                first === "retained"
                  ? held
                  : first === "uncertain"
                    ? new Error("lost response")
                    : refusal,
            },
      );
    }
  }
  const run = async () => {
    expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
    await waitForGatewayRootWorkIdle({});
  };
  const status = () => context.cron.getJob(job.id)?.state.lastFailureNotificationDeliveryStatus;
  await run();
  if (first === "origin unavailable") {
    await vi.waitFor(() => expect(origin).toHaveBeenCalledOnce());
    expect(enqueue).not.toHaveBeenCalled();
  } else {
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
    const outcome = await enqueue.mock.results[0]?.value;
    if (permanent) {
      await expect(batch.mock.results[0]?.value).resolves.toMatchObject({
        status: "failed",
        error: { queueCustody: "released", cause: { retryable: false } },
      });
      expect(sendText).toHaveBeenCalledOnce();
      if (!rebound) {
        await expect(post.mock.results[0]?.value).resolves.toEqual({
          status: "posted",
          delivered: false,
        });
        expect(outcome).toMatchObject({ ok: true });
        await vi.waitFor(() => expect(status()).toBe("delivered"));
        await run();
        expect(post).toHaveBeenCalledOnce();
        expect(batch).toHaveBeenCalledOnce();
        expect(sendText).toHaveBeenCalledOnce();
        expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
        await expectQuotedRenewalWithNextQuestion();
        return;
      }
    }
    expect(outcome).toMatchObject({ ok: false });
  }
  const readFailed = first === "final session read failed";
  expect(batch).toHaveBeenCalledTimes(beforePost || readFailed || first === "rejected" ? 0 : 1);
  if (readFailed) {
    expect(orderedRead).toHaveBeenCalledWith(true);
  }
  if (beforePost || readFailed) {
    expect(post).toHaveBeenCalledTimes(readFailed ? 1 : 0);
    expect(await readProjectedMessages(SESSION)).toEqual([]);
  }
  route.mockRestore();
  if (rebound && !permanent) {
    await expect(batch.mock.results[0]?.value).resolves.toMatchObject(
      first === "sent before rebound"
        ? { status: "sent" }
        : {
            status: "suppressed",
            reason:
              first === "suppressed before rebound"
                ? "adapter_returned_no_send"
                : first === "identityless before rebound"
                  ? "adapter_returned_no_identity"
                  : "no_visible_result",
          },
    );
    expect(sendText).toHaveBeenCalledOnce();
  }
  if (rebound) {
    expect(receipt).toHaveBeenCalledOnce();
    await expect(receipt.mock.results[0]?.value).resolves.toMatchObject({
      ok: false,
      code: "session-rebound",
    });
  }
  if (
    first === "uncertain" ||
    first === "partial" ||
    first === "retained" ||
    (rebound && !permanent && first !== "suppressed before rebound")
  ) {
    await expect(enqueue.mock.results[0]?.value).resolves.toMatchObject({
      deliveryUnknown: true,
    });
    expect(status()).toBe("unknown");
    const before = await readProjectedMessages(SESSION);
    await run();
    expect(await readProjectedMessages(SESSION)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
    expect(batch).toHaveBeenCalledOnce();
    return;
  }
  await vi.waitFor(() => expect(status()).toBe("not-delivered"));
  const attempts = first === "origin unavailable" ? 1 : 2;
  await run();
  await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(attempts));
  await expect(enqueue.mock.results.at(-1)?.value).resolves.toEqual({ ok: true });
  await vi.waitFor(() => expect(status()).toBe("delivered"));
  await run();
  expect(send).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(beforePost ? 1 : 2);
  expect(enqueue).toHaveBeenCalledTimes(attempts);
  expect(await readProjectedMessages(SESSION)).toMatchObject([{ role: "assistant" }]);
});

it.each([
  ["delivered", "committed"],
  ["unknown", "lost acknowledgement"],
  ["not-delivered", "lookup failed"],
  ["not-delivered", "session changed before commit"],
  ["not-delivered", "session changed at commit"],
] as const)(
  "settles a rejected recurring webhook from the %s owner post (%s)",
  async (outcome, first) => {
    const url = "https://example.invalid/renewal";
    using webhook = vi.spyOn(fetchGuard, "fetchWithSsrFGuard").mockImplementation(async () => ({
      response: new Response(null, { status: 400 }),
      finalUrl: url,
      release: async () => {},
    }));
    const { context, job, resolver, enqueue } = await createRenewalAlertFixture();
    await context.cron.update(job.id, { failureAlert: { after: 1, mode: "webhook", to: url } });
    const gate = Promise.withResolvers<void>();
    enqueue.mockImplementation(async (text, opts) => {
      await gate.promise;
      const pending = resolver.enqueueSessionEvent(text, opts);
      if (!pending) {
        throw new Error("Expected an owner post receipt");
      }
      return pending;
    });
    using post = vi.spyOn(sessionNotice, "postSessionNotice");
    const append = transcript.appendAssistantMessageToSessionTranscript;
    using receipt = vi.spyOn(transcript, "appendAssistantMessageToSessionTranscript");
    if (outcome === "unknown") {
      receipt.mockImplementationOnce(async (params) => {
        await append(params);
        throw new Error("lost acknowledgement after commit");
      });
    }
    if (outcome === "not-delivered") {
      const persist = sessionAccessor.persistSessionTranscriptTurn;
      receipt.mockImplementationOnce(async (params) => {
        if (first === "lookup failed") {
          using read = vi.spyOn(sessionReads, "withSessionEntryReadOnlyInWorker");
          read.mockRejectedValueOnce(new Error("notice transcript lookup failed"));
          return await append(params);
        }
        if (first === "session changed before commit") {
          return append({ ...params, expectedSessionId: "replaced" });
        }
        using write = vi.spyOn(sessionAccessor, "persistSessionTranscriptTurn");
        write.mockImplementationOnce((scope, options) =>
          persist(scope, { ...options, expectedSessionId: "replaced" }),
        );
        return await append(params);
      });
    }
    const state = () => context.cron.getJob(job.id)!.state;
    const run = async () => {
      expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
    };
    try {
      await run();
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      expect(state().lastFailureNotificationDeliveryStatus).toBe("unknown");
      expect(state().lastFailureNotificationDeliveryError).toContain("HTTP 400");
      const { lastRunAtMs, lastFailureNotificationId } = state();
      expect(lastFailureNotificationId).toBeDefined();
      await run();
      expect(state().lastRunAtMs).toBeGreaterThan(expectDefined(lastRunAtMs, "first occurrence"));
      expect(state().lastFailureNotificationId).toBe(lastFailureNotificationId);
      const { entries } = readCronRunHistoryPageForTests({
        storeKey: cronStoreKey(context.cronStorePath),
        jobId: job.id,
      });
      expect(entries).toHaveLength(2);
      const suppressed = expectDefined(
        entries.find((entry) => entry.runAtMs === state().lastRunAtMs),
        "second occurrence",
      );
      expect(suppressed.failureNotificationDelivery).toBeUndefined();
      expect(state().lastFailureNotificationDeliveryStatus).toBe("unknown");
      expect(state().lastFailureNotificationDeliveryError).toContain("HTTP 400");
      expect(webhook).toHaveBeenCalledOnce();
      expect(enqueue).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await enqueue.mock.results[0]?.value;
      await waitForGatewayRootWorkIdle({});
    }
    if (outcome === "not-delivered") {
      const refusal = receipt.mock.results[0]?.value;
      if (first === "lookup failed") {
        await expect(refusal).rejects.toThrow("notice transcript lookup failed");
      } else {
        await expect(refusal).resolves.toMatchObject({ ok: false, code: "session-rebound" });
      }
      expect(await readProjectedMessages(SESSION)).toEqual([]);
    }
    await vi.waitFor(() => expect(state().lastFailureNotificationDeliveryStatus).toBe(outcome));
    expect(state().lastFailureNotificationDeliveryError).toContain("HTTP 400");
    const id = state().lastFailureNotificationId;
    await run();
    await waitForGatewayRootWorkIdle({});
    const retry = outcome === "not-delivered";
    const attempts = retry ? 2 : 1;
    if (retry) {
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(attempts));
      await expect(enqueue.mock.results.at(-1)?.value).resolves.toEqual({ ok: true });
      await vi.waitFor(() =>
        expect(state().lastFailureNotificationDeliveryStatus).toBe("delivered"),
      );
    }
    expect(webhook).toHaveBeenCalledTimes(attempts);
    expect(enqueue).toHaveBeenCalledTimes(attempts);
    expect(post).toHaveBeenCalledTimes(attempts);
    expect(state().lastFailureNotificationId === id).toBe(!retry);
    expect(enqueue.mock.calls.at(-1)?.[1]).toMatchObject({
      sessionKey: SESSION,
      requireExactSessionKey: true,
      noticeMode: "owner-post",
      deliver: false,
    });
    if (retry) {
      expect(state().lastFailureNotificationDeliveryError).toContain("HTTP 400");
      await run();
      await waitForGatewayRootWorkIdle({});
      expect(webhook).toHaveBeenCalledTimes(attempts);
      expect(enqueue).toHaveBeenCalledTimes(attempts);
    }
    if (outcome === "unknown") {
      expect(state().lastFailureNotificationDeliveryStatus).toBe("unknown");
      expect(state().lastFailureNotificationDeliveryError).toContain("HTTP 400");
    } else {
      expect(state().lastFailureNotificationDeliveryStatus).toBe("not-requested");
      expect(state().lastFailureNotificationDeliveryError).toBeUndefined();
    }
    expect(receipt).toHaveBeenCalledTimes(attempts);
    expect(await shownNoticeRoles(SESSION, "toolsAllowMode")).toEqual(["assistant"]);
  },
);

it("preserves the sign-in repair handoff when direct posting fails", async () => {
  const enqueue = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
  const { context, job, resolver } = await createNoticeFixture({
    runIsolatedAgentJob: async () => ({
      status: "error",
      error: "Sign in again.",
      errorClassification: { kind: "reason", reason: "auth" },
    }),
    enqueueSessionEvent: enqueue,
  });
  enqueue.mockImplementation(resolver.enqueueSessionEvent);
  using post = vi
    .spyOn(sessionNotice, "postSessionNotice")
    .mockResolvedValue({ status: "failed", stage: "transcript", error: "synthetic post failure" });
  using handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost").mockReturnValue({
    id: "sign-in-fallback",
    cancel: () => false,
    accepted: Promise.resolve({ ok: true }),
    settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
  });
  try {
    expect(await context.cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
    await expect(enqueue.mock.results[0]?.value).resolves.toEqual({ ok: true });
    expect(post).toHaveBeenCalledOnce();
    expect(peekSystemEvents(SESSION)).toEqual([]);
  } finally {
    drainSystemEvents(SESSION);
  }
});

it("shows a cron system notice once when the owner conversation's model cannot run", async () => {
  const { enqueueNotice } = await createNoticeFixture();
  const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  try {
    await enqueueNotice();
    const receipt = expectDefined(handoff.mock.results[0]?.value, "notice receipt");
    const settled = await receipt.settled;
    expect(settled.status).not.toBe("completed");
    expect(await shownNoticeRoles()).toEqual(["assistant"]);
    expect(peekSystemEvents(SESSION)).toEqual([NOTICE]);
  } finally {
    handoff.mockRestore();
  }
});

it.each(["session replaced", "job removed"] as const)(
  "does not show a notice when its captured target is stale: %s",
  async (change) => {
    const { context, job, enqueueNotice } = await createNoticeFixture();
    const target = await cronJobTurnTarget.captureCronJobTurnTarget({
      job,
      agentId: "main",
      sessionKey: SESSION,
      context,
      purpose: "notice",
    });
    const capture = vi
      .spyOn(cronJobTurnTarget, "captureCronJobTurnTarget")
      .mockResolvedValue(target);
    try {
      if (change === "session replaced") {
        replaceSessionEntrySync(
          { sessionKey: SESSION },
          { sessionId: "replacement-session", lifecycleRevision: "replacement", updatedAt: 2 },
        );
      } else {
        await context.cron.remove(job.id);
      }
      const notice = `Cron stale-target proof: ${change}.`;
      const outcome = await enqueueNotice(notice);
      expect(await shownNoticeRoles(SESSION, notice)).toEqual([]);
      expect(outcome).toMatchObject({ ok: false });
      expect(peekSystemEvents(SESSION)).not.toContain(notice);
    } finally {
      capture.mockRestore();
    }
  },
);

it("declines the private notice and repair turn when the recorded conversation now resolves elsewhere", async () => {
  setRuntimeConfigSnapshot({ session: { scope: "global" } });
  const sessionKey = "agent:main:main";
  for (const key of [sessionKey, "global"]) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      { sessionId: key === sessionKey ? "recorded" : "rebound", updatedAt: 1 },
    );
  }
  const resolver = createGatewayCronTargetResolver(process.env, { warn: vi.fn() });
  const handoff = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
  try {
    expect(
      await resolver.enqueueSessionEvent(NOTICE, {
        jobId: "watcher",
        agentId: "main",
        sessionKey,
        deliver: false,
        requireExactSessionKey: true,
      }),
    ).toMatchObject({ ok: false });
    expect(await shownNoticeRoles(sessionKey)).toEqual([]);
    expect(await shownNoticeRoles("global")).toEqual([]);
    expect(handoff).not.toHaveBeenCalled();
  } finally {
    handoff.mockRestore();
  }
});
