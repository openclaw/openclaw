import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  dispatchGatewayCronFinishedNotifications,
  sendGatewayCronFailureAlert,
} from "../../gateway/server-cron-notifications.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { telegramMessagingForTest } from "../../infra/outbound/targets.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
} from "../../plugins/runtime.js";
import { getActiveGatewayRootWorkCount } from "../../process/gateway-work-admission.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveCronReportDestination } from "../delivery-preview.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { createCliDeps } from "../isolated-agent.delivery.test-helpers.js";
import { installCompletionChannel } from "../isolated-agent/current-session-completion.test-fixtures.js";
import { cronTestDeps, cronTestInput } from "../service.fixture-builders.test-support.js";
import { CronService } from "../service.js";
import { createNoopLogger } from "../service.test-harness.js";
import { loadCronStore } from "../store.js";
import { cronNotificationJob } from "./notification-intents.js";
import type { CronServiceDeps } from "./state.js";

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

it.each<{
  name: string;
  keyed: boolean;
  to: string;
  blocked: boolean;
  blockFirst?: boolean;
  muted?: boolean;
  configuredRecipient?: boolean;
  selector?: { channel?: string; accountId?: string; to?: string };
}>([
  { name: "keyed DM", keyed: true, to: "222222222", blocked: true },
  {
    name: "muted report with saved DM",
    keyed: false,
    muted: true,
    selector: {},
    to: "222222222",
    blocked: true,
  },
  {
    name: "muted report with last-channel DM",
    keyed: false,
    muted: true,
    selector: { channel: "last" },
    to: "222222222",
    blocked: true,
  },
  {
    name: "muted report with configured failure DM",
    keyed: false,
    muted: true,
    configuredRecipient: true,
    selector: { channel: "telegram" },
    to: "222222222",
    blocked: true,
  },
  {
    name: "muted report with explicit DM",
    keyed: false,
    muted: true,
    selector: { channel: "telegram", to: "222222222" },
    to: "222222222",
    blocked: true,
  },
  {
    name: "muted report with saved group",
    keyed: false,
    muted: true,
    selector: { channel: "last" },
    to: "-100123",
    blocked: false,
  },
  {
    name: "DM blocked before the switch",
    keyed: true,
    to: "222222222",
    blocked: true,
    blockFirst: true,
  },
  {
    name: "DM inherited by channel",
    keyed: false,
    to: "222222222",
    blocked: true,
    selector: { channel: "telegram" },
  },
  {
    name: "DM inherited by account",
    keyed: false,
    to: "222222222",
    blocked: true,
    selector: { accountId: "default" },
  },
  { name: "DM after redirecting the report", keyed: false, to: "222222222", blocked: true },
  { name: "group after redirecting the report", keyed: false, to: "-100123", blocked: false },
])(
  "checks the current DM policy for a failure chat: $name",
  async ({ keyed, to, blocked, blockFirst, muted, configuredRecipient, selector }) => {
    await withOwnerConversation(async ({ storePath, cfg }) => {
      const fromConversation = muted && !configuredRecipient && !selector?.to;
      if (fromConversation) {
        await recordSession(cfg.session.store, sessionKey, "owner-session", to);
      }
      const registry = captureActivePluginRegistrySnapshot();
      const sendText = vi.fn(async () => ({ channel: "telegram", messageId: "alert-receipt" }));
      const enqueueSessionEvent = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
      const webhook = { mode: "webhook", to: "https://example.test/failure" } as const;
      const config = {
        ...cfg,
        channels: { telegram: { enabled: true } },
        cron: {
          delivery: muted ? undefined : { channel: "telegram", to },
          failureAlert: {
            ...(selector ? {} : webhook),
            ...(configuredRecipient ? { channel: "telegram", to } : {}),
            after: 1,
            cooldownMs: 0,
          },
        },
      };
      const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>((params) =>
        sendGatewayCronFailureAlert({
          ...params,
          deps: createCliDeps(),
          logger: createNoopLogger(),
          resolveCronAgent: () => ({ agentId: "main", cfg: config }),
        }),
      );
      let failure = 0;
      const open = () =>
        new CronService(
          cronTestDeps({
            storePath,
            cronEnabled: false,
            cronConfig: config.cron,
            enqueueSessionEvent,
            resolveReportDestination: (job, plan) =>
              resolveCronReportDestination({ cfg: config, defaultAgentId: "main", job, plan }),
            sendCronFailureAlert: send,
            runIsolatedAgentJob: async () => ({
              status: "error",
              error: "Synthetic failure " + ++failure,
            }),
          }),
        );
      let cron = open();
      try {
        installCompletionChannel(
          "telegram",
          { deliveryMode: "direct", sendText },
          telegramMessagingForTest,
        );
        await cron.start();
        const report = {
          mode: "announce" as const,
          ...(blockFirst ? { directPolicy: "block" as const } : {}),
        };
        const input = cronTestInput({
          agentId: "main",
          ...(keyed ? { declarationKey: "saved-chat" } : {}),
          delivery: { ...report, mode: muted ? "none" : "announce", failureDestination: webhook },
        });
        const job = await cron.add(
          input,
          muted ? { sourceConversation: { sessionKey, sessionId: "owner-session" } } : undefined,
        );
        const failureDestination = { mode: "announce", ...selector } as const;
        if (keyed) {
          await cron.add({ ...input, delivery: { ...report, failureDestination } });
        } else {
          await cron.update(job.id, { delivery: { failureDestination } });
          if (!selector) {
            await cron.update(job.id, { delivery: { channel: "telegram", to: "-100456" } });
          }
        }
        if (!blockFirst) {
          await cron.update(job.id, { delivery: { directPolicy: "block" } });
        }
        cron.stop();
        cron = open();
        await cron.start();
        const saved = (await cron.readJob(job.id))?.delivery;
        expect(saved?.directPolicy).toBe("block");
        if (selector) {
          expect(saved?.failureDestination).toMatchObject(failureDestination);
          expect(saved?.failureDestination?.to).toBe(selector.to);
        } else {
          expect(saved?.failureDestination).toMatchObject({
            channel: "telegram",
            to,
            accountId: "default",
          });
        }
        await cron.run(job.id, "force");
        expect(send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ directPolicy: "block", to: fromConversation ? undefined : to }),
        );
        const pending = send.mock.results[0]?.value;
        if (blocked) {
          await expect(pending).rejects.toThrow("blocked by delivery.directPolicy");
          expect(sendText).not.toHaveBeenCalled();
          expect(enqueueSessionEvent).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ deliver: false }),
          );
        } else {
          await pending;
        }
        expect((await loadCronStore(storePath)).jobs[0]?.state).toMatchObject({
          lastFailureNotificationDelivered: !blocked,
          lastFailureNotificationDeliveryStatus: blocked ? "not-delivered" : "delivered",
        });
        if (blocked) {
          await cron.update(job.id, { delivery: { directPolicy: null } });
          await cron.run(job.id, "force");
          await send.mock.results[1]?.value;
        }
        expect(sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to }));
      } finally {
        cron.stop();
        restoreActivePluginRegistrySnapshot(registry);
      }
    });
  },
);

const telegramOwner = "account:telegram:default:222222222";
it.each([
  { name: "current owner", owner: telegramOwner, allowed: "333333333", recipient: "222222222" },
  { name: "missing owner", reason: "auth_permanent", error: "no-route" },
  { name: "blocked DM", owner: telegramOwner, directPolicy: "block", error: "dm-blocked" },
  {
    name: "owner on another channel",
    owner: "account:discord:default:111111111",
    allowed: "333333333",
    error: "No listed Gateway owner",
  },
  { name: "channel allowlist only", allowed: "333333333", recipient: "333333333" },
] as const)(
  "keeps owner sign-in notices out of the creating group: $name",
  async ({
    reason = "auth" as const,
    directPolicy = "allow" as const,
    owner,
    allowed,
    recipient,
    error,
  }) => {
    await withOwnerConversation(async ({ storePath, cfg }) => {
      const group = "agent:main:telegram:group:-100123";
      await recordSession(cfg.session.store, group, "creator-group", "-100123");
      const registry = captureActivePluginRegistrySnapshot();
      const sendText = vi.fn(async () => ({ channel: "telegram", messageId: "owner-receipt" }));
      const enqueueSessionEvent = vi.fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>();
      const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>((params) =>
        sendGatewayCronFailureAlert({
          ...params,
          deps: createCliDeps(),
          logger: createNoopLogger(),
          resolveCronAgent: () => ({
            agentId: "main",
            cfg: {
              ...cfg,
              channels: { telegram: { enabled: true, allowFrom: allowed ? [allowed] : [] } },
              commands: { ownerAllowFrom: owner ? [owner] : [] },
            },
          }),
        }),
      );
      const cron = new CronService(
        cronTestDeps({
          storePath,
          cronEnabled: false,
          cronConfig: { failureAlert: { mode: "webhook", channel: "slack" } },
          enqueueSessionEvent,
          sendCronFailureAlert: send,
          runIsolatedAgentJob: async () => ({
            status: "error",
            error: "Synthetic sign-in failure",
            errorClassification: { kind: "reason", reason },
          }),
        }),
      );
      try {
        const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>(
          { pluginId: "telegram", artifactBasename: "api.ts" },
        );
        installCompletionChannel(
          "telegram",
          { deliveryMode: "direct", sendText },
          {
            targetPrefixes: ["telegram"],
            inferTargetChatType: telegramPlugin.messaging?.inferTargetChatType,
          },
          { resolveAllowFrom: ({ cfg: config }) => config.channels?.telegram?.allowFrom ?? [] },
        );
        await cron.start();
        const job = await cron.add(
          cronTestInput({
            agentId: "main",
            owner: { agentId: "main", sessionKey: group },
            sessionKey: group,
            delivery: {
              mode: "announce",
              target: "owner",
              channel: "telegram",
              directPolicy,
              failureDestination: { mode: "webhook", to: "https://example.test/old" },
            },
          }),
        );
        const edited = await cron.update(job.id, {
          delivery: { failureDestination: { mode: "announce" } },
        });
        expect(edited.delivery?.failureDestination).toStrictEqual({
          mode: "announce",
          channel: undefined,
        });
        await cron.run(job.id, "force");
        expect(send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ target: "owner", directPolicy, to: undefined }),
        );
        const delivery = send.mock.results[0]?.value;
        const delivered = recipient !== undefined;
        if (delivered) {
          await delivery;
          expect(sendText).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ to: recipient }),
          );
        } else {
          await expect(delivery).rejects.toThrow(error);
          expect(sendText).not.toHaveBeenCalled();
        }
        expect(enqueueSessionEvent).not.toHaveBeenCalled();
        expect((await loadCronStore(storePath)).jobs[0]?.state).toMatchObject({
          lastFailureNotificationDelivered: delivered,
          lastFailureNotificationDeliveryStatus: delivered ? "delivered" : "not-delivered",
        });
      } finally {
        cron.stop();
        restoreActivePluginRegistrySnapshot(registry);
      }
    });
  },
);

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

it.each([
  { name: "posts below the two-failure threshold", failureAlert: { after: 2 }, notice: true },
  { name: "stays silent with notices off", failureAlert: { enabled: false }, notice: false },
])("an owned job's first unstarted run $name", async ({ failureAlert, notice }) => {
  await withOwnerConversation(async ({ storePath, cfg, transcript }) => {
    const cronConfig = { failureAlert };
    let finished = false;
    const cron = new CronService({
      scheduler: createTestGatewayScheduler(),
      nowMs: () => Date.now(),
      storePath,
      cronEnabled: true,
      log: createNoopLogger(),
      cronConfig,
      enqueueSystemEvent: vi.fn(),
      enqueueSessionEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({
        status: "error" as const,
        executionStarted: false,
        error:
          'Agent harness runtime "codex" is unavailable. Run "openclaw doctor --fix". Restart the Gateway, then retry.',
      })),
      sendCronFailureAlert: vi.fn(async () => {}),
      onEvent: (evt, eventContext) => {
        if (evt.action !== "finished") {
          return;
        }
        dispatchGatewayCronFinishedNotifications({
          evt,
          job: evt.job,
          ...eventContext,
          resolveCronAgent: () => ({ agentId: "main", cfg: { ...cfg, cron: cronConfig } }),
          logger: createNoopLogger(),
        });
        finished = true;
      },
    });
    try {
      await cron.start();
      const job = await cron.add({
        name: "daily brief",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", staggerMs: 0 },
        sessionTarget: "isolated",
        owner: { agentId: "main", sessionKey },
        agentId: "main",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "brief" },
        delivery: { mode: "none" },
      });
      const before = await transcript();
      await expect(cron.run(job.id, "force")).resolves.toMatchObject({ ran: true });
      await vi.waitFor(() => {
        expect(finished).toBe(true);
        expect(getActiveGatewayRootWorkCount()).toBe(0);
      });
      const stored = (await loadCronStore(storePath)).jobs.find(({ id }) => id === job.id);
      expect(stored?.state).toMatchObject({
        lastRunStatus: "error",
        lastError: expect.stringContaining('Agent harness runtime "codex" is unavailable'),
      });
      const text = await transcript();
      if (notice) {
        expect(text).toContain('Automation \\"daily brief\\" did not start');
      } else {
        expect(text).toBe(before);
      }
    } finally {
      cron.stop();
    }
  });
});
