import { StatementSync } from "node:sqlite";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
} from "../auto-reply/reply/session-event-contract.js";
import type * as SessionHandoff from "../auto-reply/reply/session-event-handoff.js";
import { withTestChannelRegistry } from "../channels/message-access/host-ingress.test-support.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { prepareAutomationSystemEvents } from "../infra/system-events.js";
import { writeConfigMachineStateAsync } from "../state/config-machine-state-async.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { clearCronJobActive, markCronJobActive } from "./active-jobs.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { resolveCronSourceDeliveryPlan } from "./isolated-agent/source-delivery-plan.js";
import { resolveCronRunAdmissionSource } from "./run-authority.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { createCronServiceWithStateForTest } from "./service.test-harness.js";
import { createCronAgentWatchdog } from "./service/agent-watchdog.js";
import { createCronCompletionDeliveryFence } from "./service/delivery-attempt-fence.js";
import { cronJobMessageActionAuthorityInputsEqual } from "./service/jobs-tool-policy.js";
import { runCronSessionTurn } from "./session-run.js";
import * as cronStore from "./store.js";
import { claimCronRunReceiptForTest } from "./store/run-receipt-store.test-support.js";

const fixture = vi.hoisted(() => ({
  config: {},
  capture: vi.fn<typeof SessionHandoff.captureSessionEventTargetForHost>(),
  enqueue: vi.fn<typeof SessionHandoff.enqueueSessionEventForHost>(),
  delivery:
    vi.fn<typeof import("./isolated-agent/run-delivery-trace.js").resolveCronDeliveryContext>(),
  readScratch: vi.fn<typeof import("./scratch-read.js").readCronScratchSnapshot>(),
}));

// mock-isolation: Fixed session receipts exercise the Cron owner without invoking a model.
vi.mock("../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: fixture.capture,
  enqueueSessionEventForHost: fixture.enqueue,
}));
// mock-isolation: The fixture supplies current configuration independently of process state.
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  getRuntimeConfig: () => fixture.config,
}));
// mock-isolation: The fixed route avoids loading external channel runtimes; retain trace logic.
vi.mock("./isolated-agent/run-delivery-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./isolated-agent/run-delivery-trace.js")>()),
  resolveCronDeliveryContext: fixture.delivery,
}));
// mock-isolation: These receipt/prompt contracts use a job with no saved scratch.
vi.mock("./scratch-read.js", () => ({ readCronScratchSnapshot: fixture.readScratch }));

beforeEach(() => {
  vi.resetAllMocks();
  fixture.capture.mockResolvedValue({
    ...target,
    generation: "target-generation",
  });
  const deliveryPlan = { mode: "none" as const, source: "delivery" as const, requested: false };
  const resolvedDelivery = {
    ok: false as const,
    mode: "implicit" as const,
    error: new Error("delivery is disabled"),
  };
  fixture.delivery.mockResolvedValue({
    deliveryPlan,
    deliveryRequested: false,
    resolvedDelivery,
    sourceDelivery: resolveCronSourceDeliveryPlan({ deliveryPlan, resolvedDelivery }),
    deliverySystemPrompt: undefined,
    messageToolFormatPrompt: undefined,
  });
});

afterEach(() => vi.useRealTimers());

const target = {
  sessionId: "target-session",
  sessionKey: "agent:main:scheduled",
  lifecycleRevision: "target-revision",
};
const receipt = (
  settled: Promise<SessionEventOutcome>,
  accepted = Promise.resolve({ ok: true as const }),
) => ({ id: "event", cancel: () => false, accepted, settled });

function captureSession(
  accepted?: Promise<{ ok: true }>,
  onEnqueue?: (options: SessionEventOptions) => void,
) {
  const terminal = createDeferred<SessionEventOutcome>();
  const enqueued = createDeferred<SessionEventOptions>();
  fixture.enqueue.mockImplementation((_text, options) => {
    onEnqueue?.(options);
    enqueued.resolve(options);
    return receipt(terminal.promise, accepted);
  });
  return { terminal, enqueued };
}

function input(): Parameters<typeof runCronSessionTurn>[0] {
  return {
    occurrence: TEST_SCHEDULED_OCCURRENCE,
    cfg: fixture.config,
    agentId: "main",
    sessionKey: target.sessionKey,
    admissionSource: "requester-schedule",
    deliveryAttemptFence: null,
    text: "Check the report.",
    job: {
      ...makeCronJob({
        sessionTarget: "session:agent:main:scheduled",
        delivery: { mode: "none" },
      }),
    },
    prepare: vi.fn(async () => {}),
    assertCurrent: vi.fn(() => {}),
  };
}

async function prepareLivePrompt(
  params: Parameters<typeof runCronSessionTurn>[0],
  beforePrepare?: () => void,
) {
  const { terminal, enqueued } = captureSession();
  const run = runCronSessionTurn(params);
  try {
    const options = await awaitGateBeforeSettlement(
      enqueued.promise,
      run,
      "settled before enqueue",
    );
    beforePrepare?.();
    return await options.scheduledAutomation?.preparePrompt?.(params.cfg);
  } finally {
    terminal.resolve({ status: "completed", executionStarted: true, delivered: false });
    await run;
  }
}

describe("scheduled session prompts", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-20T16:00:00Z"));
    fixture.enqueue.mockReturnValue(
      receipt(Promise.resolve({ status: "completed", executionStarted: true, delivered: false })),
    );
  });

  const threadId = "123456789012345678";
  const sameThread = { threadId };
  const baseRoute = { channel: "discord", accountId: "work", to: `channel:${threadId}` };
  it.each([
    ["retained thread", sameThread, sameThread, true],
    ["omitted redundant thread", sameThread, {}, true],
    ["added redundant thread", {}, sameThread, true],
    ["sibling thread", sameThread, { threadId: "234567890123456789" }, false],
    ["parent vs child", {}, { threadId: "234567890123456789" }, false],
    ["changed recipient", sameThread, { to: "channel:222" }, false],
    ["changed account", sameThread, { accountId: "other" }, false],
    ["default account left out", { accountId: "default" }, { accountId: undefined }, true],
    ["default account spelled out", { accountId: undefined }, { accountId: "default" }, true],
    ["named account left out", {}, { accountId: undefined }, false],
    ["changed channel", sameThread, { channel: "other" }, false],
    [
      "DM with matching id",
      { ...sameThread, to: `user:${threadId}` },
      { to: `user:${threadId}` },
      false,
    ],
    [
      "channel without an equivalence rule",
      { ...sameThread, channel: "other" },
      { channel: "other" },
      false,
    ],
    ["delivery disabled", sameThread, { requested: false }, false],
  ] as const)(
    "rechecks queued announcement delivery: %s",
    async (_label, admitted, current, allowed) => {
      const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
        pluginId: "discord",
        artifactBasename: "api.ts",
      });
      function context({
        requested = true,
        ...route
      }: Partial<Omit<typeof baseRoute, "accountId">> & {
        accountId?: string | undefined;
        threadId?: string;
        requested?: boolean;
      }) {
        const deliveryPlan = { source: "delivery", mode: "announce", requested } as const;
        const resolvedDelivery = { ok: true, mode: "explicit", ...baseRoute, ...route } as const;
        return {
          deliveryPlan,
          resolvedDelivery,
          deliveryRequested: requested,
          sourceDelivery: resolveCronSourceDeliveryPlan({ deliveryPlan, resolvedDelivery }),
          deliverySystemPrompt: undefined,
          messageToolFormatPrompt: undefined,
        };
      }
      await withTestChannelRegistry(discordPlugin, async () => {
        fixture.delivery
          .mockResolvedValueOnce(context(admitted))
          .mockResolvedValueOnce(context(current));
        const { terminal, enqueued } = captureSession();
        const run = runCronSessionTurn(input());
        try {
          const options = await awaitGateBeforeSettlement(
            enqueued.promise,
            run,
            "settled before enqueue",
          );
          const check = options.scheduledAutomation?.beforeDeliver;
          assert(check);
          if (allowed) {
            await expect(check()).resolves.toBeUndefined();
          } else {
            await expect(check()).rejects.toThrow("policy or route changed");
          }
        } finally {
          terminal.resolve({ status: "completed", executionStarted: true, delivered: false });
          await run;
        }
      });
    },
  );

  const person = { kind: "profile", profileId: "gateway-owner" } as const;
  const sender = {
    version: 1,
    channel: "telegram",
    accountId: "default",
    senderId: "789",
  } as const;
  it.each([
    ["an earlier release without a saved person", {}, undefined],
    [
      "an earlier release that saved a sign-in only for its stream",
      {
        accessSource: { kind: "gateway", watcher: "owner" },
        sessionTarget: "session:agent:main:scheduled",
        payload: { kind: "agentTurn", message: "Check the report." },
      },
      undefined,
    ],
    ["an earlier release with a saved sign-in", { accessSource: { kind: "gateway" } }, person],
    ["this release", { accessSource: { kind: "gateway", unsigned: true } }, person],
    [
      "a saved sender",
      {
        toolsAllowProvenance: {
          version: 1,
          source: "authenticated-requester",
          channelRequester: sender,
        },
      },
      { kind: "channel", requester: sender, profileId: "gateway-owner" },
    ],
  ] as const)(
    "starts an automation from %s as the person it was saved for",
    async (_label, saved, expected) => {
      const params = input();
      Object.assign(params.job, {
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Check the report." },
        ownerProfileId: "gateway-owner",
        ...saved,
      });
      params.admissionSource = resolveCronRunAdmissionSource(params.job);
      if (params.job.sessionTarget === "main") {
        params.sessionKey = "agent:main:main";
      }
      await runCronSessionTurn(params);
      expect(fixture.capture).toHaveBeenCalledOnce();
      expect(fixture.capture.mock.calls[0]?.[2]?.scheduledRequester).toEqual(expected);
    },
  );

  it.each(["narrow", "clear"] as const)(
    "preserves committed edit-grant %s through the shared-session chat delivery wrapper",
    async (change) => {
      await withOpenClawTestState(
        { label: "shared-session-edit-revocation" },
        async (testState) => {
          const storePath = testState.statePath("cron", "jobs.json");
          const first = {
            channel: "telegram",
            accountId: "default",
            target: "-1001:topic:1",
            messageId: "42",
          };
          const second = {
            channel: "telegram",
            accountId: "default",
            target: "-1002:topic:1",
            messageId: "73",
          };
          const owner = {
            agentId: "main",
            sessionKey: "agent:main:telegram:direct:1234",
            accountId: "default",
          };
          const job = makeCronJob({
            agentId: "main",
            owner,
            sessionTarget: "session:agent:main:scheduled",
            payload: {
              kind: "agentTurn",
              message: "edit original messages",
              toolsAllow: ["message"],
            },
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey: owner.sessionKey,
              ownerAccountId: owner.accountId,
            },
            messageEditTargets: [first, second],
            delivery: { mode: "announce", ...baseRoute },
          });
          expect(
            cronJobMessageActionAuthorityInputsEqual(job, { ...job, messageEditTargets: [first] }),
          ).toBe(false);
          await cronStore.saveCronStore(storePath, { version: 1, jobs: [job] });
          const handle = claimCronRunReceiptForTest(storePath, job, Date.now());
          const { cron, state } = createCronServiceWithStateForTest(
            cronTestDeps({ storePath, cronEnabled: false }),
          );
          await cron.readJob(job.id);
          const marker = markCronJobActive(job.id);
          const originalFence = createCronCompletionDeliveryFence({
            state,
            job,
            handle,
            activeJobMarker: marker,
            signal: new AbortController().signal,
          });
          const deliveryPlan = { source: "delivery", mode: "announce", requested: true } as const;
          const resolvedDelivery = { ok: true, mode: "explicit", ...baseRoute } as const;
          fixture.delivery.mockResolvedValue({
            deliveryPlan,
            resolvedDelivery,
            deliveryRequested: true,
            sourceDelivery: resolveCronSourceDeliveryPlan({ deliveryPlan, resolvedDelivery }),
            deliverySystemPrompt: undefined,
            messageToolFormatPrompt: undefined,
          });
          const { terminal, enqueued } = captureSession();
          const run = runCronSessionTurn({ ...input(), job, deliveryAttemptFence: originalFence });
          try {
            const options = await awaitGateBeforeSettlement(
              enqueued.promise,
              run,
              "settled before enqueue",
            );
            const wrapped = options.scheduledAutomation?.deliveryAttemptFence;
            assert(wrapped?.standingGrantAuthority);
            expect(wrapped.standingGrantAuthority).toBe(originalFence.standingGrantAuthority);
            expect(wrapped.standingGrantAuthority.assertCurrent).not.toThrow();
            await cron.update(job.id, { messageEditTargets: change === "narrow" ? [first] : null });
            expect(marker?.messageSourceAuthorityRevoked).toBe(true);
            expect(originalFence.assertCurrent).not.toThrow();
            const providerWrite = vi.fn();
            expect(() => {
              wrapped.standingGrantAuthority!.assertCurrent();
              providerWrite();
            }).toThrow("cron message source authority revoked");
            expect(providerWrite).not.toHaveBeenCalled();
          } finally {
            terminal.resolve({ status: "completed", executionStarted: true, delivered: false });
            await run;
            clearCronJobActive(job.id, marker);
            cron.stop();
          }
        },
      );
    },
  );

  it("does not bind a later send to the preview config when the route is unchanged", async () => {
    const deliveryPlan = { source: "delivery", mode: "announce", requested: true } as const;
    const resolvedDelivery = { ok: true, mode: "explicit", ...baseRoute } as const;
    fixture.delivery.mockResolvedValue({
      deliveryPlan,
      resolvedDelivery,
      deliveryRequested: true,
      sourceDelivery: resolveCronSourceDeliveryPlan({ deliveryPlan, resolvedDelivery }),
      deliverySystemPrompt: undefined,
      messageToolFormatPrompt: undefined,
    });
    const { terminal, enqueued } = captureSession();
    const beforeAttempt = vi.fn(async () => {});
    const original = fixture.config;
    const run = runCronSessionTurn({
      ...input(),
      deliveryAttemptFence: { beforeAttempt, assertCurrent: () => {} },
    });
    try {
      const options = await awaitGateBeforeSettlement(
        enqueued.promise,
        run,
        "settled before enqueue",
      );
      const fence = options.scheduledAutomation?.deliveryAttemptFence;
      assert(fence?.prepare);
      await fence.prepare();
      expect(beforeAttempt).not.toHaveBeenCalled();
      fixture.config = { ...original };
      fence.assertCurrent();
      await fence.beforeAttempt();
      expect(beforeAttempt).toHaveBeenCalledOnce();
      fixture.config = { ...original };
      expect(() => fence.assertCurrent()).toThrow("policy changed before send");
    } finally {
      fixture.config = original;
      terminal.resolve({ status: "completed", executionStarted: true, delivered: false });
      await run;
    }
  });

  it("resolves store off-thread before submitting localized job context", async () => {
    await withOpenClawTestState({ label: "cron-session-store-path" }, async (state) => {
      const storePath = state.statePath("cron", "jobs.json");
      await writeConfigMachineStateAsync("cron.store", storePath, { env: state.env });
      const observation = observeSqliteReadSql(StatementSync.prototype);
      try {
        const params = input();
        params.cfg = { agents: { defaults: { userTimezone: "America/Los_Angeles" } } };
        const text = await prepareLivePrompt(params, () => {
          vi.setSystemTime(new Date("2026-10-20T16:10:00Z"));
        });
        expect(text).toContain("[cron:job-1 test] Check the report.");
        expect(text).toMatch(/Current time: .*9:00.*\(America\/Los_Angeles\)/);
        expect(text).toContain("Reference UTC: 2026-10-20 16:00 UTC");
        expect(observation.queries.filter((sql) => sql.includes('"config_machine_state"'))).toEqual(
          [],
        );
        expect(fixture.readScratch.mock.calls[0]?.[0]).toBe(storePath);
        fixture.readScratch.mockClear();
        const prepared = input();
        prepared.cfg = params.cfg;
        prepared.sessionPreparation = {
          agentId: prepared.agentId,
          sessionKey: prepared.sessionKey,
          notices: await prepareAutomationSystemEvents(
            prepared.sessionKey,
            prepared.job,
            prepared.job.state.runningAtMs,
          ),
          scratch: {
            currentRevision: 1,
            scratch: { content: "Prepared proof scratch", revision: 1, updatedAtMs: 1 },
          },
        };
        expect(await prepareLivePrompt(prepared)).toContain("Prepared proof scratch");
        expect(fixture.readScratch).not.toHaveBeenCalled();
      } finally {
        observation.restore();
      }
    });
  });

  it("uses the admitted cron partition without resolving changed configuration again", async () => {
    await withOpenClawTestState({ label: "cron-admitted-partition" }, async (state) => {
      const admitted = state.statePath("cron", "admitted.json");
      const changed = state.statePath("cron", "changed.json");
      await writeConfigMachineStateAsync("cron.store", changed, { env: state.env });
      const select = vi.spyOn(cronStore, "resolveCronJobsStorePathFromConfigAsync");
      try {
        const params = input();
        params.cronStorePath = admitted;
        fixture.readScratch.mockImplementation(async (storePath) => ({
          jobId: params.job.id,
          state: {
            currentRevision: 1,
            scratch: {
              content:
                storePath === admitted ? "Admitted partition scratch" : "Changed partition scratch",
              revision: 1,
              updatedAtMs: 1,
            },
          },
        }));
        const prompt = await prepareLivePrompt(params);
        expect(prompt).toContain("Admitted partition scratch");
        expect(prompt).not.toContain("Changed partition scratch");
        expect(select).not.toHaveBeenCalled();
      } finally {
        select.mockRestore();
      }
    });
  });

  it.each([
    { mode: "announce", chatType: "group", messageToolAvailable: true },
    { mode: "announce", chatType: "group", messageToolAvailable: false },
    { mode: "announce", chatType: "direct", messageToolAvailable: false },
    { mode: "none", chatType: "group", messageToolAvailable: true },
    { mode: "none", chatType: "group", messageToolAvailable: false },
  ] as const)(
    "finalizes $mode delivery guidance for $chatType with message tool available=$messageToolAvailable",
    async ({ mode, chatType, messageToolAvailable }) => {
      const deliveryPlan = {
        source: "delivery" as const,
        mode,
        requested: mode === "announce",
      };
      const sessionKey = `agent:main:telegram:${chatType}:scheduled-chat`;
      const resolvedDelivery = {
        ok: true as const,
        mode: "explicit" as const,
        channel: "telegram",
        to: "scheduled-chat",
        accountId: "scheduled-account",
        threadId: "42",
        sessionRoute: {
          sessionKey,
          baseSessionKey: sessionKey,
          peer: { kind: chatType, id: "scheduled-chat" },
          chatType,
          from: "telegram:scheduled-chat",
          to: "scheduled-chat",
        },
      };
      fixture.delivery.mockResolvedValue({
        deliveryPlan,
        deliveryRequested: deliveryPlan.requested,
        resolvedDelivery,
        sourceDelivery: resolveCronSourceDeliveryPlan({ deliveryPlan, resolvedDelivery }),
        deliverySystemPrompt:
          mode === "announce" ? "Routed formatting already supplied" : undefined,
        messageToolFormatPrompt: mode === "none" ? "Message-only channel formatting" : undefined,
      });
      const params = input();
      params.job.delivery = { mode, channel: "telegram", to: "scheduled-chat" };
      await runCronSessionTurn(params);
      const options = fixture.enqueue.mock.calls[0]?.[1];
      const candidatePrompt = "Instructions after candidate preparation";
      const prompt =
        options?.scheduledAutomation?.finalizePromptForResolvedTools?.({
          prompt: candidatePrompt,
          messageToolAvailable,
        }) ?? candidatePrompt;
      expect(prompt).toContain(candidatePrompt);
      expect(prompt).not.toContain("Routed formatting already supplied");
      if (mode === "announce") {
        expect(prompt).toContain("delivered automatically");
        expect(prompt.includes("Keep registered project names private")).toBe(chatType === "group");
        if (messageToolAvailable) {
          expect(prompt).toContain("with an explicit target");
          expect(prompt).toContain('"target":"scheduled-chat"');
          expect(prompt).toContain('"accountId":"scheduled-account"');
          expect(prompt).toContain('"threadId":"42"');
        } else {
          expect(prompt).not.toContain("Use the message tool");
          expect(prompt).not.toContain("Message delivery destination metadata");
        }
      } else {
        expect(prompt).toBe(
          `${candidatePrompt}\n\nYour final reply appears in this conversation. No separate notification is sent.${messageToolAvailable ? "\n\nMessage-only channel formatting" : ""}`,
        );
      }
    },
  );

  it.each([
    ["hook:gmail:message", "Email"],
    ["agent:main:hook:gmail:message", "Email"],
    ["agent:main:hook:custom:message", "Webhook"],
  ])(
    "wraps legacy external content sent to %s without an explicit source marker",
    async (sessionKey, source) => {
      const params = input();
      params.sessionKey = sessionKey;
      params.job.sessionTarget = `session:${sessionKey}`;
      const text = await prepareLivePrompt(params);
      expect(text).toContain(`Source: ${source}`);
      expect(text).toMatch(
        /<<<EXTERNAL_UNTRUSTED_CONTENT id="[^"]+">>>[\s\S]*Check the report\.[\s\S]*<<<END_EXTERNAL_UNTRUSTED_CONTENT id="[^"]+">>>[\s\S]*This is an unattended scheduled run/,
      );
      expect(text).not.toContain("the job's instructions win");
      expect(text).not.toContain("If this job is no longer needed");
    },
  );

  it("honors the existing Gmail unsafe-content opt-in without granting trusted job guidance", async () => {
    const params = input();
    params.sessionKey = "agent:main:hook:gmail:message";
    params.job.sessionTarget = `session:${params.sessionKey}`;
    params.cfg = { hooks: { gmail: { allowUnsafeExternalContent: true } } };
    const text = await prepareLivePrompt(params);
    expect(text).toContain("[cron:job-1 test] Check the report.");
    expect(text).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
    expect(text).not.toContain("the job's instructions win");
  });
});

describe("scheduled session execution custody", () => {
  it.each([
    {
      reason: "failed",
      errorReason: "server_error",
      expected: { kind: "reason", reason: "server_error" },
    },
    {
      reason: "failed",
      errorReason: "auth_permanent",
      expected: { kind: "reason", reason: "auth_permanent" },
    },
    { reason: "cancelled", errorReason: "server_error", expected: { kind: "aborted" } },
    { reason: "superseded", errorReason: "server_error", expected: { kind: "aborted" } },
    {
      reason: "hard_timeout",
      errorReason: "server_error",
      expected: { kind: "reason", reason: "timeout" },
    },
  ] as const)(
    "preserves $reason precedence over provider $errorReason",
    async ({ reason, errorReason, expected }) => {
      fixture.enqueue.mockReturnValue(
        receipt(
          Promise.resolve({
            status: "failed",
            executionStarted: true,
            delivered: false,
            error: "The AI service is having trouble.",
            errorReason,
            terminalOutcome: { reason, status: "error" },
          }),
        ),
      );
      await expect(runCronSessionTurn(input())).resolves.toMatchObject({
        status: "error",
        errorClassification: expected,
      });
    },
  );

  it("times out adopted preparation without spending the setup budget in the queue", async () => {
    vi.useFakeTimers();
    const { terminal, enqueued } = captureSession(undefined, (options) => {
      options.scheduledAutomation?.onLaneWait?.({ waiting: true });
    });
    const triggerTimeout = vi.fn();
    const watchdog = createCronAgentWatchdog({
      deferUntilRunner: true,
      jobTimeoutMs: 180_001,
      triggerTimeout,
    });
    watchdog.start();
    const run = runCronSessionTurn({
      ...input(),
      onLaneWait: (info) => {
        if (info?.waiting === false) {
          watchdog.noteLaneAdmitted();
        } else {
          watchdog.noteLaneWait();
        }
      },
      onExecutionStarted: watchdog.noteRunnerStarted,
    });
    try {
      const options = await awaitGateBeforeSettlement(
        enqueued.promise,
        run,
        "settled before enqueue",
      );
      await vi.advanceTimersByTimeAsync(120_000);
      expect(triggerTimeout).not.toHaveBeenCalled();
      options.scheduledAutomation?.onLaneWait?.({ waiting: false });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(triggerTimeout).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(triggerTimeout).toHaveBeenCalledExactlyOnceWith(
        "cron: agent setup timed out before runner start — check this automation's run history for a later attempt before retrying.",
      );
    } finally {
      terminal.resolve({ status: "cancelled", executionStarted: false, delivered: false });
      await run;
      watchdog.dispose();
    }
  });

  it("reports the accepted turn once the controller settles", async () => {
    const accepted = createDeferred<{ ok: true }>();
    const { terminal, enqueued } = captureSession(accepted.promise);
    const onExecutionStarted = vi.fn();
    const run = runCronSessionTurn({ ...input(), onExecutionStarted });
    const options = await awaitGateBeforeSettlement(
      enqueued.promise,
      run,
      "settled before enqueue",
    );
    accepted.resolve({ ok: true });
    await accepted.promise;
    expect(options.scheduledAutomation?.admissionSource).toBe("requester-schedule");
    options.scheduledAutomation?.onExecutionStarted?.({
      runId: "scheduled-run",
      sessionId: "target-session",
      sessionKey: "agent:main:scheduled",
    });
    terminal.resolve({
      status: "completed",
      executionStarted: true,
      delivered: false,
      summary: "Report checked.",
      nextCheckMs: 120_000,
    });
    await expect(run).resolves.toMatchObject({
      status: "ok",
      summary: "Report checked.",
      sessionId: "target-session",
      sessionKey: "agent:main:scheduled",
      nextCheck: { delayMs: 120_000 },
    });
    expect(onExecutionStarted).toHaveBeenCalledOnce();
  });

  it.each([
    { reported: true, delivered: true, state: undefined },
    { reported: false, delivered: undefined, state: { status: "unknown", error: "no receipt" } },
  ])(
    "keeps the job report's delivery apart from an unconfirmed answer (reported: $reported)",
    async ({ reported, delivered, state }) => {
      fixture.enqueue.mockReturnValue(
        receipt(
          Promise.resolve({
            status: "completed",
            executionStarted: true,
            delivered: true,
            deliveryAmbiguous: true,
            deliveryError: "no receipt",
            sourceDeliveryOutcome: {
              visibleDeliveries: [],
              verifiedMessageToolDelivery: reported,
              satisfiesSourceDelivery: reported,
              unverifiedMessageToolDelivery: false,
            },
          }),
        ),
      );
      const run = await runCronSessionTurn(input());
      expect(run.delivered).toBe(delivered);
      if (state) {
        expect(run.deliveryState).toMatchObject(state);
      } else {
        expect(run.deliveryState).toBeUndefined();
      }
    },
  );

  it.each(["failed", "cancelled"] as const)("records controller %s as error", async (status) => {
    fixture.enqueue.mockReturnValue(
      receipt(Promise.resolve({ status, executionStarted: false, delivered: false })),
    );
    await expect(runCronSessionTurn(input())).resolves.toMatchObject({ status: "error" });
  });
});
