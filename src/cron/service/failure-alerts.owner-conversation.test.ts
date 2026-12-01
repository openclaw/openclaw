import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { sendGatewayCronFailureAlert } from "../../gateway/server-cron-notifications.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { CronService } from "../service.js";
import { createNoopLogger } from "../service.test-harness.js";
import { loadCronStore } from "../store.js";

const sessionKey = "agent:main:dashboard:owner";

// The scheduler and the real Gateway transport together: the incident was a routing
// decision in the transport, which the service suites replace with a mock.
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
      await replaceSessionEntry(scope, { sessionId: "owner-session", updatedAt: 1 });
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

it("notifies the owning conversation when a conversation-bound job's trigger fails", async () => {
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
          resolveCronAgent: () => ({ agentId: "main", cfg }),
        });
        return delivery;
      },
    });
    try {
      await cron.start();
      const job = await cron.add({
        name: "watcher",
        enabled: true,
        schedule: { kind: "cron", expr: "0 */6 * * *", staggerMs: 0 },
        trigger: { script: "json({ fire: false })" },
        sessionTarget: "current",
        sessionKey,
        owner: { agentId: "main", sessionKey },
        agentId: "main",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "check" },
        delivery: { mode: "announce" },
      });
      vi.setSystemTime(job.state.nextRunAtMs!);
      await cron.run(job.id, "due");
      await vi.waitFor(() => expect(delivery).toBeDefined());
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
});

it("notifies the owning conversation when an isolated job without a route fails", async () => {
  // Regression: with several channels configured, the plain alert for an isolated,
  // delivery-less job tried to pick a channel and failed instead of reaching the owner.
  vi.useRealTimers(); // The previous case leaves its mocked system time behind.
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
        error: "ReferenceError: exec is not defined",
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
              channels: {
                telegram: { botToken: "t" },
                discord: { token: "d" },
              },
            } as never,
          }),
        });
        return delivery;
      },
    });
    try {
      await cron.start();
      const job = await cron.add({
        name: "watcher",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        trigger: { script: "exec('true'); json({ fire: false })" },
        sessionTarget: "isolated",
        owner: { agentId: "main", sessionKey },
        agentId: "main",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "check", toolsAllow: ["read"] },
        delivery: { mode: "none" },
      });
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
});

it("keeps an explicit failure recipient owed when no channel can be selected", async () => {
  await withOwnerConversation(async ({ cfg, transcript }) => {
    const onDeliverySettled = vi.fn(async () => {});
    await expect(
      sendGatewayCronFailureAlert({
        job: {
          id: "watcher",
          name: "watcher",
          agentId: "main",
          sessionTarget: "current",
          sessionKey,
          owner: { agentId: "main", sessionKey },
          wakeMode: "now",
          state: {},
        },
        routing: {},
        payload: { text: 'Automation "watcher" failed' },
        channel: "last",
        to: "12345",
        mode: "announce",
        onDeliverySettled,
        deps: {} as never,
        logger: createNoopLogger(),
        resolveCronAgent: () => ({ agentId: "main", cfg }),
      }),
    ).rejects.toThrow("Channel is required");
    expect(onDeliverySettled).toHaveBeenCalledWith(
      expect.objectContaining({ status: "not-delivered" }),
    );
    expect(await transcript()).not.toContain("Automation");
  });
});
