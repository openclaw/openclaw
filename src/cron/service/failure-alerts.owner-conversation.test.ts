import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { sendGatewayCronFailureAlert } from "../../gateway/server-cron-notifications.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
} from "../../plugins/runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { createCliDeps } from "../isolated-agent.delivery.test-helpers.js";
import { installCompletionChannel } from "../isolated-agent/current-session-completion.test-fixtures.js";
import { CronService } from "../service.js";
import { createNoopLogger } from "../service.test-harness.js";
import { loadCronStore } from "../store.js";
import { cronNotificationJob } from "./notification-intents.js";

const sessionKey = "agent:main:dashboard:owner";
afterEach(() => {
  vi.useRealTimers();
});

async function recordSession(storePath: string, key: string, sessionId: string, to?: string) {
  await replaceSessionEntry(
    { agentId: "main", sessionKey: key, storePath },
    {
      sessionId,
      updatedAt: 1,
      ...(to && {
        delivery: normalizeSessionDeliveryState({ context: { channel: "telegram", to } }),
      }),
    },
  );
}

async function withOwnerConversation(
  run: (owner: {
    storePath: string;
    cfg: { session: { store: string } };
    transcript: () => Promise<string>;
  }) => Promise<void>,
) {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "openclaw-cron-owner-alert-" },
    async (state) => {
      const sessionStore = path.join(state.root, "agents", "main", "sessions", "sessions.json");
      const scope = { agentId: "main", sessionKey, storePath: sessionStore };
      await recordSession(sessionStore, sessionKey, "owner-session");
      try {
        await run({
          storePath: state.path("cron", "jobs.json"),
          cfg: { session: { store: sessionStore } },
          transcript: async () =>
            JSON.stringify(await loadTranscriptEvents({ ...scope, sessionId: "owner-session" })),
        });
      } finally {
        await closeOpenClawAgentDatabasesAsync(state.root);
      }
    },
  );
}

it.each([
  { sessionTarget: "current", mode: "announce" },
  { sessionTarget: "isolated", mode: "none" },
  { sessionTarget: `session:${sessionKey}`, mode: "announce" },
  { sessionTarget: `session:${sessionKey}`, mode: "none" },
] as const)(
  "records a failed trigger in its bound conversation ($sessionTarget, $mode)",
  async ({ sessionTarget, mode }) => {
    await withOwnerConversation(async ({ storePath, cfg, transcript }) => {
      let delivery: Promise<void> | undefined;
      const cron = new CronService({
        scheduler: createTestGatewayScheduler(),
        nowMs: () => Date.now(),
        storePath,
        cronEnabled: true,
        log: createNoopLogger(),
        cronConfig: { triggers: { enabled: true } },
        enqueueSystemEvent: vi.fn(),
        enqueueSessionEvent: vi.fn(),
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
        evaluateCronTrigger: async () => ({
          kind: "error",
          code: "internal_error",
          error: "Error: GitHub search failed",
        }),
        sendCronFailureAlert: (params) => {
          delivery = sendGatewayCronFailureAlert({
            ...params,
            deps: {} as never,
            logger: createNoopLogger(),
            resolveCronAgent: () => ({
              agentId: "main",
              cfg: {
                ...cfg,
                channels: { telegram: { enabled: true }, discord: { enabled: true } },
              },
            }),
          });
          return delivery;
        },
      });
      try {
        await cron.start();
        const job = await cron.add(
          {
            name: "watcher",
            enabled: true,
            schedule: { kind: "cron", expr: "0 */6 * * *", staggerMs: 0 },
            trigger: { script: "json({ fire: false })" },
            sessionTarget,
            ...(sessionTarget === "current" && { sessionKey }),
            owner: { agentId: "main", sessionKey },
            agentId: "main",
            wakeMode: "now",
            payload: { kind: "agentTurn", message: "check" },
            delivery: { mode },
          },
          sessionTarget.startsWith("session:")
            ? { sourceConversation: { sessionKey, sessionId: "owner-session" } }
            : undefined,
        );
        vi.setSystemTime(job.state.nextRunAtMs!);
        await cron.run(job.id, "due");
        await vi.waitFor(() => expect(delivery).toBeDefined(), { timeout: 5_000 });
        await delivery;

        const stored = (await loadCronStore(storePath)).jobs.find(({ id }) => id === job.id);
        expect(stored?.state).toMatchObject({
          lastFailureNotificationDelivered: true,
          lastFailureNotificationDeliveryStatus: "delivered",
        });
        expect(await transcript()).toContain('Automation \\"watcher\\" failed');
      } finally {
        cron.stop();
      }
    });
  },
);

type FailureAlert = Parameters<typeof sendGatewayCronFailureAlert>[0];
const otherKey = "agent:main:dashboard:another";
const notDelivered = expect.objectContaining({ status: "not-delivered" });

function sendAlert(
  cfg: OpenClawConfig,
  job: Pick<FailureAlert["job"], "sessionTarget" | "sessionKey" | "owner" | "sourceConversation">,
  route?: Pick<FailureAlert, "channel" | "to" | "inheritSessionThread">,
) {
  const onDeliverySettled = vi.fn<FailureAlert["onDeliverySettled"]>(async () => {});
  const sent = sendGatewayCronFailureAlert({
    job: cronNotificationJob({ ...makeCronJob({ id: "watcher", agentId: "main" }), ...job }),
    routing: {},
    payload: { text: "Automation failed" },
    channel: "last",
    mode: "announce",
    ...route,
    onDeliverySettled,
    deps: createCliDeps(),
    logger: createNoopLogger(),
    resolveCronAgent: () => ({ agentId: "main", cfg }),
  });
  return { sent, onDeliverySettled };
}

it.each(["no source", "different owner", "unqualified source"])(
  "keeps a routeless named alert owed without a verified conversation (%s)",
  async (binding) => {
    await withOwnerConversation(async ({ cfg, transcript }) => {
      const key = binding === "unqualified source" ? "global" : sessionKey;
      if (key === "global") {
        await recordSession(cfg.session.store, key, "global-session");
      }
      const { sent, onDeliverySettled } = sendAlert(cfg, {
        sessionTarget: `session:${key}`,
        owner:
          binding === "different owner" ? { agentId: "main", sessionKey: otherKey } : undefined,
        sourceConversation:
          key === "global" ? { sessionKey: key, sessionId: "global-session" } : undefined,
      });
      await expect(sent).rejects.toThrow();
      expect(onDeliverySettled).toHaveBeenCalledWith(notDelivered);
      expect(await transcript()).not.toContain("Automation failed");
    });
  },
);

it("delivers a routeless named-session alert to its creating conversation", async () => {
  await withOwnerConversation(async ({ cfg, transcript }) => {
    await recordSession(cfg.session.store, otherKey, "named-session");
    const { sent, onDeliverySettled } = sendAlert(
      { ...cfg, channels: { telegram: { enabled: true } } },
      {
        sessionTarget: `session:${otherKey}`,
        owner: { agentId: "main", sessionKey },
        sourceConversation: { sessionKey, sessionId: "owner-session" },
      },
    );
    await sent;
    expect(onDeliverySettled).toHaveBeenCalledWith({ delivered: true, status: "delivered" });
    expect(await transcript()).toContain("Automation failed");
  });
});

it("does not append a local notice after the alert deadline expires during the write", async () => {
  await withOwnerConversation(async ({ cfg, transcript }) => {
    const writer = await import("../../config/sessions/transcript.runtime.js");
    const append = writer.appendAssistantMessageToSessionTranscript;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    using pending = vi
      .spyOn(writer, "appendAssistantMessageToSessionTranscript")
      .mockImplementationOnce(async (params) => {
        entered.resolve();
        await release.promise;
        try {
          return await append(params);
        } finally {
          finished.resolve();
        }
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onDeliverySettled = vi.fn<FailureAlert["onDeliverySettled"]>(async () => {});
    const result = sendGatewayCronFailureAlert({
      job: {
        ...cronNotificationJob(
          makeCronJob({ id: "notice-deadline", agentId: "main", sessionTarget: "isolated" }),
        ),
        noticeSessionKey: sessionKey,
      },
      routing: {},
      payload: { text: "Late owner notice" },
      channel: "last",
      mode: "announce",
      onDeliverySettled,
      deps: createCliDeps(),
      logger: createNoopLogger(),
      resolveCronAgent: () => ({ agentId: "main", cfg }),
    }).catch((error: unknown) => error);
    try {
      await Promise.race([entered.promise, result]);
      expect(pending).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await result).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
      release.resolve();
    }
    await finished.promise;
    expect(await transcript()).not.toContain("Late owner notice");
    expect(onDeliverySettled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "unknown" }),
    );
  });
});

it.each([
  "send off",
  "unavailable channel",
  "bound account",
  "rejected",
  "retryable",
  "no acknowledgment",
  "uncertain",
] as const)("settles a bound session notice with its approved route: %s", async (scenario) => {
  await withOwnerConversation(async ({ cfg, transcript }) => {
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: cfg.session.store },
      {
        sessionId: "owner-session",
        updatedAt: 2,
        sendPolicy: scenario === "send off" ? "deny" : undefined,
        delivery: normalizeSessionDeliveryState({
          context: {
            channel: scenario === "unavailable channel" ? "no-such-channel" : "telegram",
            to: "12345",
          },
        }),
      },
    );
    const registry = captureActivePluginRegistrySnapshot();
    try {
      const sendText = vi.fn(async () => {
        if (scenario === "rejected" || scenario === "retryable") {
          throw new PlatformMessageNotDispatchedError("recipient unavailable", {
            cause: new Error("refused"),
            retryable: scenario === "retryable",
          });
        }
        if (scenario === "uncertain") {
          throw Object.assign(new Error("response lost"), { code: "ECONNRESET" });
        }
        return { channel: "telegram", messageId: scenario === "no acknowledgment" ? "" : "ack" };
      });
      installCompletionChannel("telegram", { deliveryMode: "direct", sendText });
      const onDeliverySettled = vi.fn<FailureAlert["onDeliverySettled"]>(async () => {});
      const sent = sendGatewayCronFailureAlert({
        job: {
          ...cronNotificationJob(
            makeCronJob({
              id: "watcher",
              agentId: "main",
              sessionTarget: "isolated",
              delivery: { mode: "none" },
            }),
          ),
          noticeSessionKey: sessionKey,
        },
        routing: {},
        payload: { text: "Sign in again. Check what changed." },
        channel: "last",
        mode: "announce",
        onDeliverySettled,
        deps: createCliDeps(),
        logger: createNoopLogger(),
        resolveCronAgent: () => ({
          agentId: "main",
          cfg: {
            ...cfg,
            bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "bound-bot" } }],
          },
        }),
      });
      if (scenario === "rejected" || scenario === "retryable" || scenario === "uncertain") {
        await expect(sent).rejects.toThrow();
        expect(onDeliverySettled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            status: scenario === "uncertain" ? "unknown" : "not-delivered",
          }),
        );
        if (scenario === "retryable") {
          await expect(sent).rejects.toMatchObject({ queueCustody: "released" });
          const { loadPendingDeliveries } =
            await import("../../infra/outbound/delivery-queue.test-helpers.js");
          expect(await loadPendingDeliveries()).toEqual([]);
        }
        return;
      }
      await sent;
      if (scenario === "no acknowledgment") {
        expect(await transcript()).toContain("Sign in again. Check what changed.");
        expect(sendText).toHaveBeenCalledOnce();
        expect(onDeliverySettled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: "unknown" }),
        );
        return;
      }
      if (scenario === "bound account") {
        expect(sendText).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ to: "12345", accountId: "bound-bot" }),
        );
      } else {
        expect(sendText).not.toHaveBeenCalled();
      }
      expect(await transcript()).toContain("Sign in again. Check what changed.");
      expect(onDeliverySettled).toHaveBeenCalledExactlyOnceWith({
        status: "delivered",
        delivered: true,
      });
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

it.each(["sent", "refused"] as const)(
  "settles the isolated failure alert from its owner's native send (%s)",
  async (outcome) => {
    await withOwnerConversation(async ({ cfg, transcript }) => {
      await recordSession(cfg.session.store, sessionKey, "owner-session", "12345");
      const registry = captureActivePluginRegistrySnapshot();
      try {
        const sendText = vi.fn(async () => {
          if (outcome === "refused") {
            throw new PlatformMessageNotDispatchedError("recipient unavailable", {
              cause: new Error("test refusal"),
              retryable: false,
            });
          }
          return { channel: "telegram", messageId: "alert-receipt" };
        });
        installCompletionChannel("telegram", { deliveryMode: "direct", sendText });
        const { sent, onDeliverySettled } = sendAlert(cfg, {
          sessionTarget: "isolated",
          owner: { agentId: "main", sessionKey },
        });
        if (outcome === "refused") {
          await expect(sent).rejects.toThrow();
          expect(onDeliverySettled).toHaveBeenCalledWith(notDelivered);
          expect(await transcript()).not.toContain("Automation failed");
        } else {
          await sent;
          expect(onDeliverySettled).toHaveBeenCalledWith({ delivered: true, status: "delivered" });
        }
        expect(sendText).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            to: "12345",
            text: expect.stringContaining("Automation failed"),
          }),
        );
      } finally {
        restoreActivePluginRegistrySnapshot(registry);
      }
    });
  },
);

it("keeps a missing captured conversation owed without using the owner's transcript", async () => {
  await withOwnerConversation(async ({ cfg, transcript }) => {
    const { sent, onDeliverySettled } = sendAlert(cfg, {
      sessionTarget: "isolated",
      owner: { agentId: "main", sessionKey },
      sourceConversation: { sessionKey: otherKey, sessionId: "removed" },
    });
    await expect(sent).rejects.toThrow("Creating conversation unavailable");
    expect(onDeliverySettled).toHaveBeenCalledWith(notDelivered);
    expect(await transcript()).not.toContain("Automation failed");
  });
});

it("inherits the named recipient for an explicit channel even if the source conversation differs", async () => {
  await withOwnerConversation(async ({ cfg }) => {
    await recordSession(cfg.session.store, sessionKey, "owner-session", "12345");
    await recordSession(cfg.session.store, otherKey, "named-session", "67890");
    const registry = captureActivePluginRegistrySnapshot();
    try {
      const sendText = vi.fn(async () => ({ channel: "telegram", messageId: "alert-receipt" }));
      installCompletionChannel("telegram", { deliveryMode: "direct", sendText });
      const { sent } = sendAlert(
        cfg,
        {
          sessionTarget: `session:${otherKey}`,
          sourceConversation: { sessionKey, sessionId: "owner-session" },
        },
        { channel: "telegram" },
      );
      await sent;
      expect(sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: "67890" }));
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

it.each([
  "captured",
  "owner thread",
  "wrong parent peer",
  "shared owner",
  "matching parent",
  "channel DM topic",
  "own topic",
] as const)(
  "keeps the %s alert with its recorded conversation after its main alias changes",
  async (binding) => {
    await withOwnerConversation(async ({ cfg }) => {
      const config: OpenClawConfig = { session: { ...cfg.session, scope: "global" } };
      const store = { agentId: "main", storePath: cfg.session.store };
      const groupTopic = binding === "channel DM topic";
      const parentKey = groupTopic ? "agent:main:telegram:group:-100123" : "agent:main:main";
      const thread = binding !== "captured" && binding !== "shared owner";
      const captured = {
        sessionKey: groupTopic
          ? `${parentKey}:direct-topic:99`
          : thread
            ? `${parentKey}:thread:12345:99`
            : parentKey,
        sessionId: "captured-session",
      };
      if (thread) {
        const parentTarget = groupTopic
          ? "telegram:group:-100123"
          : binding === "wrong parent peer"
            ? "67890"
            : binding === "matching parent"
              ? "12345"
              : undefined;
        await recordSession(store.storePath, parentKey, "parent-session", parentTarget);
      }
      await recordSession(
        store.storePath,
        captured.sessionKey,
        captured.sessionId,
        binding === "own topic" || binding === "shared owner" ? "12345" : undefined,
      );
      await recordSession(store.storePath, "global", "global-session", "12345");
      const registry = captureActivePluginRegistrySnapshot();
      try {
        const sendText = vi.fn(async () => ({ channel: "telegram", messageId: "alert-receipt" }));
        const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>(
          {
            pluginId: "telegram",
            artifactBasename: "api.ts",
          },
        );
        installCompletionChannel(
          "telegram",
          { deliveryMode: "direct", sendText },
          {
            resolveSessionConversation: telegramPlugin.messaging?.resolveSessionConversation,
            resolveSessionTarget: telegramPlugin.messaging?.resolveSessionTarget,
            resolveOutboundSessionRoute: telegramPlugin.messaging?.resolveOutboundSessionRoute,
            inferTargetChatType: telegramPlugin.messaging?.inferTargetChatType,
          },
        );
        const { sent, onDeliverySettled } = sendAlert(
          config,
          binding === "captured"
            ? { sessionTarget: "current", sourceConversation: captured }
            : {
                sessionTarget: "isolated",
                owner: { agentId: "main", sessionKey: captured.sessionKey },
              },
          { channel: "last", inheritSessionThread: false },
        );
        if (binding === "wrong parent peer" || binding === "shared owner") {
          await expect(sent).rejects.toThrow(
            binding === "shared owner"
              ? "shared agent-main session"
              : "does not identify the alert conversation",
          );
          expect(sendText).not.toHaveBeenCalled();
          expect(onDeliverySettled).toHaveBeenCalledWith(notDelivered);
          return;
        }
        await sent;
        expect(onDeliverySettled).toHaveBeenCalledWith({ delivered: true, status: "delivered" });
        if (binding === "matching parent" || binding === "own topic" || groupTopic) {
          expect(sendText).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              to: groupTopic ? "-100123:direct-topic:99" : "12345:topic:99",
              threadId: 99,
            }),
          );
        } else {
          expect(sendText).not.toHaveBeenCalled();
          expect(JSON.stringify(await loadTranscriptEvents({ ...store, ...captured }))).toContain(
            "Automation failed",
          );
        }
        expect(
          JSON.stringify(
            await loadTranscriptEvents({
              ...store,
              sessionKey: "global",
              sessionId: "global-session",
            }),
          ),
        ).not.toContain("Automation failed");
      } finally {
        restoreActivePluginRegistrySnapshot(registry);
      }
    });
  },
);

it("keeps an explicit failure recipient owed when no channel can be selected", async () => {
  await withOwnerConversation(async ({ cfg, transcript }) => {
    const { sent, onDeliverySettled } = sendAlert(
      cfg,
      { sessionTarget: "current", sessionKey, owner: { agentId: "main", sessionKey } },
      { channel: "last", to: "12345" },
    );
    await expect(sent).rejects.toThrow("Channel is required");
    expect(onDeliverySettled).toHaveBeenCalledWith(notDelivered);
    expect(await transcript()).not.toContain("Automation");
  });
});

it.each(["same", "changed", "missing", "unverified", "uncertain", "one-shot", "stalled"] as const)(
  "posts one local warning and recovers only the original owner transport (%s)",
  async (scenario) => {
    await withOwnerConversation(async ({ cfg, storePath, transcript }) => {
      await recordSession(cfg.session.store, sessionKey, "owner-session", "12345");
      const registry = captureActivePluginRegistrySnapshot();
      const sendText = vi.fn(async () => ({ channel: "telegram", messageId: "ack" }));
      const stalled = Promise.withResolvers<void>();
      if (scenario === "stalled") {
        sendText.mockImplementationOnce(async () => {
          await stalled.promise;
          return { channel: "telegram", messageId: "late" };
        });
      } else {
        sendText.mockRejectedValueOnce(
          scenario === "uncertain"
            ? Object.assign(new Error("response lost"), { code: "ECONNRESET" })
            : new PlatformMessageNotDispatchedError("recipient unavailable", {
                cause: new Error("refused"),
                retryable: false,
              }),
        );
      }
      const runIsolatedAgentJob = vi.fn(async () => ({
        status: "error" as const,
        error: "Request failed",
        errorClassification: { kind: "reason" as const, reason: "overloaded" as const },
        hadPotentialSideEffects: true,
      }));
      const runCronFailureRepair = vi.fn();
      const enqueueSessionEvent = vi.fn();
      let delivery: Promise<void> | undefined;
      const cron = new CronService({
        scheduler: createTestGatewayScheduler(),
        nowMs: Date.now,
        storePath,
        cronEnabled: true,
        log: createNoopLogger(),
        enqueueSystemEvent: vi.fn(),
        enqueueSessionEvent,
        runIsolatedAgentJob,
        runCronFailureRepair,
        sendCronFailureAlert: (params) => {
          delivery = sendGatewayCronFailureAlert({
            ...params,
            deps: createCliDeps(),
            onDeliverySettled:
              scenario === "unverified"
                ? ({ status, delivered }) => params.onDeliverySettled({ status, delivered })
                : params.onDeliverySettled,
            logger: createNoopLogger(),
            resolveCronAgent: () => ({ agentId: "main", cfg }),
          });
          return delivery;
        },
      });
      try {
        installCompletionChannel("telegram", { deliveryMode: "direct", sendText });
        await cron.start();
        const once = scenario === "one-shot" || scenario === "stalled";
        const job = await cron.add({
          name: "watcher",
          enabled: true,
          deleteAfterRun: false,
          schedule: once
            ? { kind: "at", at: new Date(Date.now() + 60000).toISOString() }
            : { kind: "every", everyMs: 3600000 },
          sessionTarget: "isolated",
          owner: { agentId: "main", sessionKey },
          agentId: "main",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "check" },
          delivery: { mode: "none" },
          failureAlert: { after: 1 },
        });
        const run = async () => {
          expect(await cron.run(job.id, "force")).toMatchObject({ ran: true });
          await delivery?.catch(() => {});
          return (await loadCronStore(storePath)).jobs[0]!.state;
        };
        const first = await run();
        expect(first.lastFailureNotificationDeliveryStatus).toBe(
          scenario === "uncertain" || scenario === "stalled" ? "unknown" : "not-delivered",
        );
        expect(sendText).toHaveBeenCalledOnce();
        if (
          scenario !== "unverified" &&
          first.lastFailureNotificationDeliveryStatus === "not-delivered"
        ) {
          expect(first.failureAlertIncident?.noticeDestinationHash).toMatch(/^[a-f0-9]{64}$/);
        }
        if (!once) {
          if (scenario === "changed" || scenario === "missing") {
            await recordSession(
              cfg.session.store,
              sessionKey,
              "owner-session",
              scenario === "changed" ? "67890" : undefined,
            );
          }
          const second = await run();
          expect(sendText).toHaveBeenCalledTimes(scenario === "same" ? 2 : 1);
          expect(second.lastFailureNotificationDeliveryStatus).toBe(
            scenario === "same"
              ? "delivered"
              : scenario === "uncertain"
                ? "not-requested"
                : "not-delivered",
          );
        }
        expect((await transcript()).match(/Cause: overloaded/g)).toHaveLength(1);
        expect(runIsolatedAgentJob).toHaveBeenCalledTimes(once ? 1 : 2);
        expect(runCronFailureRepair).not.toHaveBeenCalled();
        expect(enqueueSessionEvent).not.toHaveBeenCalled();
      } finally {
        stalled.resolve();
        cron.stop();
        restoreActivePluginRegistrySnapshot(registry);
      }
    });
  },
  30_000,
);
