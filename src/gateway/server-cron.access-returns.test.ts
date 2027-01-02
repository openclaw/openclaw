import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createDefaultDeps } from "../cli/deps.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as isolatedAgent from "../cron/isolated-agent.js";
import { CronService } from "../cron/service.js";
import type { CronAddOptions } from "../cron/service/state.js";
import { makeCronStreamSandboxTarget } from "../cron/stream-sandbox.test-support.js";
import { cronStreamScheduleKey } from "../cron/stream-schedule.js";
import type { CronJobCreate, CronStoredJob } from "../cron/types.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { publishUserProfilesChange } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { sandboxFixture } from "./cron-stream-sandbox.test-support.js";
import { exitResult } from "./cron-stream-watchers.test-helpers.js";
import { operatorRefusalText, readOperatorRefusalCause } from "./operator-refusal.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { buildGatewayCronService } from "./server-cron.js";

const observed = vi.hoisted(() => ({
  checks: 0,
  starts: 0,
  connected: true,
  alerts: [] as string[],
  alertRoute: {},
}));
const sandbox = vi.hoisted(() => ({
  resolve:
    vi.fn<
      typeof import("../agents/sandbox/context.js").resolveSandboxContextForPersistentExecution
    >(),
  started: vi.fn<() => void>(),
  crash: () => {},
}));

// mock-isolation: The fixture supplies sandbox identity without provisioning a real container.
vi.mock("../agents/sandbox/context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/sandbox/context.js")>()),
  resolveSandboxContextForPersistentExecution: sandbox.resolve,
}));

vi.mock("../agents/sandbox/persistent-exec.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../agents/sandbox/persistent-exec.js")>();
  type Start = ReturnType<typeof original.createSandboxPersistentExecOwner>["start"];
  const start: Start = async ({ assertCurrent, assertLaunch, releaseAuthority }) => {
    assertCurrent();
    assertLaunch?.();
    sandbox.started();
    const exited = Promise.withResolvers<Awaited<ReturnType<Awaited<ReturnType<Start>>["wait"]>>>();
    sandbox.crash = () => exited.resolve(exitResult({ exitCode: 1 }));
    return {
      activity: { resultSettled: false, lastOutputAtMs: 0 },
      runId: "sandbox-stream",
      startedAtMs: 0,
      stdin: undefined,
      cancel: () => {
        releaseAuthority();
        exited.resolve(exitResult({ reason: "manual-cancel" }));
      },
      wait: () => exited.promise,
      waitForExtinction: async () => {
        await exited.promise;
      },
    };
  };
  return {
    ...original,
    createSandboxPersistentExecOwner: () => ({ recover: async () => {}, start }),
  };
});

vi.mock("./cron-owner-admission.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./cron-owner-admission.js")>();
  return {
    ...original,
    admitCronHostRun: (...args: Parameters<typeof original.admitCronHostRun>) => {
      observed.checks += 1;
      return original.admitCronHostRun(...args);
    },
    assertCronOwnerSignIn: (...args: Parameters<typeof original.assertCronOwnerSignIn>) => {
      observed.checks += 1;
      return original.assertCronOwnerSignIn(...args);
    },
  };
});

vi.mock("./cron-stream-source-authority.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./cron-stream-source-authority.js")>();
  return {
    ...original,
    prepareCronStreamSourceAuthority: (
      params: Parameters<typeof original.prepareCronStreamSourceAuthority>[0],
    ) => {
      observed.starts += 1;
      return original.prepareCronStreamSourceAuthority(
        observed.connected ? params : { ...params, resolveGatewayContext: () => undefined },
      );
    },
  };
});

vi.mock("./server-cron-notifications.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./server-cron-notifications.js")>();
  return {
    ...original,
    sendGatewayCronFailureAlert: async (
      params: Parameters<typeof original.sendGatewayCronFailureAlert>[0],
    ) => {
      observed.alerts.push(params.payload.text ?? "");
      observed.alertRoute = { mode: params.mode, to: params.to };
      await params.onDeliverySettled({ delivered: true, status: "delivered" });
    },
  };
});

afterEach(() => {
  observed.checks = 0;
  observed.starts = 0;
  observed.connected = true;
  observed.alerts.length = 0;
  sandbox.resolve.mockReset();
  sandbox.started.mockReset();
  clearRuntimeConfigSnapshot();
});

const kinds = ["command", "watched command", "stream", "sandbox stream"] as const;
const watched = ["watched command", "stream", "sandbox stream"] as const;
const causes = [
  "role-denies",
  "requester-access-ended",
  "agent-not-in-role",
  "sign-in-ended",
] as const;
type Kind = (typeof kinds)[number];
type Access = "allowed" | (typeof causes)[number];

const STEP_MS = 5 * 60_000;
const agentTurn = {
  kind: "agentTurn",
  message: "Check the garden.",
  toolsAllow: ["read"],
} satisfies CronJobCreate["payload"];
const shell = (script: string) => ({
  kind: "command" as const,
  argv: ["/bin/sh", "-c", script],
});

function definition(kind: Kind, marker: string): Pick<CronJobCreate, "schedule" | "payload"> {
  const touch = `echo ran > ${JSON.stringify(marker)}`;
  switch (kind) {
    case "command":
      return { schedule: { kind: "every", everyMs: STEP_MS }, payload: shell(touch) };
    case "watched command":
      return {
        schedule: { kind: "on-exit", command: `${touch}; sleep 30` },
        payload: agentTurn,
      };
    case "sandbox stream":
      return {
        schedule: { kind: "stream", command: ["watch-source"] },
        payload: { ...agentTurn, toolsAllow: ["*"] },
      };
    case "stream":
      return {
        schedule: { kind: "stream", command: ["/bin/sh", "-c", `${touch}; sleep 30`] },
        payload: agentTurn,
      };
  }
  return kind satisfies never;
}

async function withAutomations(
  run: (fixture: {
    ownerId: string;
    marker: string;
    allow: (access: Access) => void;
    add: (
      job: Pick<CronJobCreate, "schedule" | "payload" | "delivery" | "failureAlert"> &
        Pick<CronAddOptions, "sourceConversation">,
    ) => Promise<string>;
    pause: (id: string) => Promise<unknown>;
    resume: (id: string, state?: CronStoredJob["state"]) => Promise<unknown>;
    broadcast: ReturnType<typeof vi.fn>;
    read: (id: string) => Promise<CronStoredJob>;
    now: () => number;
    restart: (whileDown: () => unknown) => Promise<void>;
    reconcile: () => Promise<void>;
    saveStopped: (id: string, streamError: string, failures?: number) => Promise<void>;
    pass: (steps: number) => Promise<void>;
    until: (check: () => unknown) => Promise<void>;
  }) => Promise<void>,
  sandboxed = false,
) {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const owner = ensureProfileForEmail("alice@example.test");
      let cfg: OpenClawConfig = {};
      const allow = (access: Access) => {
        if (access === "sign-in-ended") {
          runOpenClawStateWriteTransaction(({ db }) => {
            db.prepare(
              "INSERT OR IGNORE INTO user_profile_identities (provider, subject, profile_id, created_at) VALUES ('openclaw.id', 'acct', ?, 1)",
            ).run(owner.id);
            publishUserProfilesChange(db, owner.id);
          });
        }
        cfg = {
          agents: {
            defaults: {
              model: "openai/gpt-4.1",
              ...(sandboxed ? { sandbox: { mode: "all", backend: "docker" } } : {}),
            },
            entries: { main: { workspace: state.workspaceDir } },
          },
          models: {
            providers: {
              openai: {
                apiKey: "synthetic-automation-test-key",
                baseUrl: "http://127.0.0.1:9/v1",
                models: [],
              },
            },
          },
          cron: { triggers: { enabled: true } },
          gateway: {
            auth: {
              mode: "trusted-proxy",
              trustedProxy: {
                userHeader: "x-forwarded-user",
                allowUsers: [
                  access === "requester-access-ended" || access === "sign-in-ended"
                    ? "bob@example.test"
                    : "alice@example.test",
                ],
              },
            },
            roles: {
              default: "member",
              definitions: {
                member: {
                  agents: access === "agent-not-in-role" ? [] : "*",
                  scopes:
                    access === "role-denies"
                      ? ["operator.read"]
                      : ["operator.read", "operator.write"],
                  sessions: { others: "none" },
                },
              },
            },
          },
        } as OpenClawConfig;
        setRuntimeConfigSnapshot(cfg);
      };
      allow("allowed");
      const target = makeCronStreamSandboxTarget({ agentWorkspaceDir: state.workspaceDir });
      if (sandboxed) {
        replaceSessionEntrySync(
          { agentId: target.agentId, sessionKey: target.sessionKey },
          {
            sessionId: target.sessionId,
            lifecycleRevision: target.lifecycleRevision,
            updatedAt: 1,
            createdActor: { type: "human", id: owner.id, source: "profile" },
          },
        );
        sandbox.resolve.mockImplementation(async (_params, authority) =>
          sandboxFixture(target, cfg, authority),
        );
        sandbox.started.mockImplementation(() => writeFileSync(state.path("ran"), "ran"));
      }
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      context.resolveGatewayContext = () => context;
      const time = createGatewaySchedulerClock(Date.now());
      const timed: string[] = [];
      const scheduler = createTestGatewayScheduler(time.clock);
      const broadcast = vi.fn();
      const open = () => {
        const opened = buildGatewayCronService({
          cfg,
          storePath: state.path("cron", "jobs.json"),
          scheduler,
          deps: createDefaultDeps(),
          broadcast,
          resolveGatewayContext: context.resolveGatewayContext,
        });
        context.cron = opened.cron;
        return opened;
      };
      let service = open();
      let { cron } = service;
      const close = async () => {
        await service.stopStreamWatchers();
        await cron.stopAndDrain?.();
      };
      const sdkResources = new LegacyPluginSdkResourceHost();
      sdkResources.bindScheduler(scheduler);
      bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, sdkResources);
      const step = async () => {
        await time.advanceBy(STEP_MS);
        for (const id of timed) {
          await cron.run(id, "due");
        }
      };
      try {
        await cron.start();
        await run({
          ownerId: owner.id,
          marker: state.path("ran"),
          allow,
          add: async ({ sourceConversation, ...job }) => {
            const { id } = await cron.add(
              {
                name: "Garden",
                enabled: true,
                agentId: "main",
                sessionTarget: "isolated",
                wakeMode: "now",
                delivery: { mode: "none" },
                failureAlert: { channel: "telegram", to: "42" },
                deleteAfterRun: false,
                ...job,
              },
              {
                saver: { profileId: owner.id },
                sourceConversation,
                ...(sandboxed ? { streamSandbox: target } : {}),
              },
            );
            if (job.schedule.kind === "every" || job.schedule.kind === "at") {
              timed.push(id);
            }
            return id;
          },
          pause: (id) => cron.update(id, { enabled: false }),
          resume: (id, saved) =>
            cron.update(id, { enabled: true, ...(saved ? { state: saved } : {}) }),
          broadcast,
          read: async (id) => expectDefined(await cron.readJob(id), "saved automation"),
          now: () => scheduler.now(),
          restart: async (whileDown) => {
            await close();
            await whileDown();
            service = open();
            ({ cron } = service);
            await cron.start();
          },
          reconcile: () => service.reconcileStreamWatchers(),
          saveStopped: async (id, streamError, failures = 0) => {
            const {
              schedule,
              streamSandbox,
              state: saved,
            } = expectDefined(await cron.readJob(id), "saved stream");
            if (schedule.kind !== "stream" || !(cron instanceof CronService)) {
              throw new Error("expected a stream in the real service");
            }
            const source = {
              scheduleKey: cronStreamScheduleKey(schedule, streamSandbox),
              identity: expectDefined(saved.streamSourceIdentity, "source identity"),
            };
            await cron.recordExternalFailure(
              id,
              streamError,
              {
                streamStatus: "error",
                streamError,
                streamConsecutiveFailures: failures,
                streamRestartExhausted: true,
              },
              source,
            );
            await cron.updateExternalState(id, source.scheduleKey, source.identity, {
              lastFailureAlertAtMs: scheduler.now() - 48 * 60 * 60_000,
            });
            observed.alerts.length = 0;
            observed.starts = 0;
          },
          pass: async (steps) => {
            for (let count = 0; count < steps; count += 1) {
              await step();
              await new Promise((resolve) => {
                setTimeout(resolve, 20);
              });
            }
          },
          until: (check) =>
            vi.waitFor(
              async () => {
                await step();
                await check();
              },
              { timeout: 15_000, interval: 50 },
            ),
        });
      } finally {
        await close();
        await sdkResources.close();
      }
    },
  );
}

const waitingCause = ({ state }: CronStoredJob) =>
  readOperatorRefusalCause(state.streamError ?? state.lastError);

it.each(kinds.flatMap((kind) => causes.map((cause) => ({ kind, cause }))))(
  "a $kind waits during $cause and runs again afterwards",
  { timeout: 60_000 },
  async ({ kind, cause }) => {
    await withAutomations(async ({ marker, allow, add, read, now, until }) => {
      allow(cause);
      const id = await add(definition(kind, marker));
      await until(async () => expect(waitingCause(await read(id))).toBe(cause));
      const checks = observed.checks;
      await until(() => expect(observed.checks).toBeGreaterThanOrEqual(checks + 3));

      const waiting = await read(id);
      expect(waiting.enabled).toBe(true);
      if (kind === "command") {
        expect(waiting.state.nextRunAtMs).toBeGreaterThan(now());
      }
      expect(waitingCause(waiting)).toBe(cause);
      expect(existsSync(marker)).toBe(false);
      expect(observed.alerts).toHaveLength(1);

      allow("allowed");
      await until(() => expect(existsSync(marker)).toBe(true));
      await until(async () => expect(waitingCause(await read(id))).toBeUndefined());
      const { enabled, state } = await read(id);
      expect(enabled).toBe(true);
      expect(state.lastRunStatus ?? state.lastStatus).not.toBe("error");
      expect(observed.alerts).toHaveLength(1);
    }, kind === "sandbox stream");
  },
);

it.each(kinds)(
  "a %s paused by a person stays paused when access returns",
  { timeout: 60_000 },
  async (kind) => {
    await withAutomations(async ({ marker, allow, add, pause, read, pass, until }) => {
      allow("role-denies");
      const id = await add(definition(kind, marker));
      await until(() => expect(observed.checks).toBeGreaterThan(0));
      await pause(id);
      allow("allowed");
      await pass(30);
      expect((await read(id)).enabled).toBe(false);
      expect(existsSync(marker)).toBe(false);
    }, kind === "sandbox stream");
  },
);

it.each(kinds)(
  "a %s switched on again after access returned no longer waits",
  { timeout: 60_000 },
  async (kind) => {
    await withAutomations(async ({ marker, allow, add, pause, resume, read, until }) => {
      allow("role-denies");
      const id = await add(definition(kind, marker));
      await until(async () => expect(waitingCause(await read(id))).toBe("role-denies"));
      await pause(id);
      allow("allowed");
      await resume(id);
      await until(() => expect(existsSync(marker)).toBe(true));
      await until(async () => expect(waitingCause(await read(id))).toBeUndefined());
      expect((await read(id)).state.failureAlertIncident).toBeUndefined();
    }, kind === "sandbox stream");
  },
);

it.each(watched)(
  "a %s paused and switched on while access is missing tells someone once",
  { timeout: 60_000 },
  async (kind) => {
    await withAutomations(async ({ marker, allow, add, pause, resume, read, until }) => {
      allow("role-denies");
      const id = await add(definition(kind, marker));
      await until(() => expect(observed.alerts).toHaveLength(1));
      await pause(id);
      await resume(id);
      const checks = observed.checks;
      await until(() => expect(observed.checks).toBeGreaterThanOrEqual(checks + 3));
      expect(waitingCause(await read(id))).toBe("role-denies");
      expect(observed.alerts).toHaveLength(1);
    }, kind === "sandbox stream");
  },
);

it.each(kinds)(
  "a %s does not run once its owner's profile is removed",
  { timeout: 60_000 },
  async (kind) => {
    await withAutomations(async ({ ownerId, marker, allow, add, read, pass, until }) => {
      allow("role-denies");
      const id = await add(definition(kind, marker));
      await until(() => expect(observed.checks).toBeGreaterThan(0));
      runOpenClawStateWriteTransaction(({ db }) => {
        db.prepare("DELETE FROM user_profiles WHERE id = ?").run(ownerId);
        publishUserProfilesChange(db, ownerId);
      });
      allow("allowed");
      await pass(30);
      expect(existsSync(marker)).toBe(false);
      const { state } = await read(id);
      expect(state.streamError ?? state.lastError).toBeTruthy();
    }, kind === "sandbox stream");
  },
);

it.each([
  { kind: "stream", before: "no other alert" },
  { kind: "stream", before: "another alert just before" },
  { kind: "stream", before: "raising the alert threshold" },
  { kind: "stream", before: "using one webhook for results and alerts" },
  { kind: "sandbox stream", before: "no other alert" },
  { kind: "sandbox stream", before: "choosing a webhook" },
] as const)(
  "a $kind tells someone once when its owner's profile is gone at the next start, after $before",
  { timeout: 60_000 },
  async ({ kind, before }) => {
    await withAutomations(async ({ ownerId, marker, add, read, restart, until, pass }) => {
      const webhook =
        before === "choosing a webhook" || before === "using one webhook for results and alerts"
          ? { mode: "webhook" as const, to: "https://alerts.example.test/cron" }
          : undefined;
      const id = await add({
        ...definition(kind, marker),
        ...(before === "raising the alert threshold" && {
          failureAlert: { after: 20, channel: "telegram", to: "42" },
        }),
        ...(webhook && { failureAlert: webhook }),
        ...(before === "using one webhook for results and alerts" && { delivery: webhook }),
      });
      await until(() => expect(existsSync(marker)).toBe(true));
      const alertedAt = (await read(id)).state.streamLastStartedAtMs;
      await restart(() => {
        rmSync(marker);
        runOpenClawStateWriteTransaction(({ db }) => {
          if (before === "another alert just before") {
            db.prepare(
              "UPDATE cron_jobs SET state_json = json_set(state_json, '$.lastFailureAlertAtMs', ?) WHERE job_id = ?",
            ).run(expectDefined(alertedAt, "stream start time"), id);
          }
          db.prepare("DELETE FROM user_profiles WHERE id = ?").run(ownerId);
          publishUserProfilesChange(db, ownerId);
        });
      });
      await until(async () =>
        expect(waitingCause(await read(id))).toBe("automation-owner-removed"),
      );
      await until(() => expect(observed.alerts).toHaveLength(1));
      expect(observed.alerts[0]).toContain(
        kind === "stream"
          ? "An administrator can take it over on the Automations page."
          : "Create this automation again from your own chat.",
      );
      if (kind === "sandbox stream") {
        expect(observed.alerts[0]).not.toContain("take it over");
      }
      if (before === "raising the alert threshold") {
        expect(observed.alertRoute).toMatchObject({ to: "42" });
      }
      if (webhook) {
        expect(observed.alertRoute).toEqual(webhook);
      }
      const { consecutiveErrors } = (await read(id)).state;
      expect(consecutiveErrors).toBeGreaterThan(0);
      const { starts } = observed;
      await restart(() => undefined);
      await until(() => expect(observed.starts).toBeGreaterThan(starts));
      await pass(5);
      expect((await read(id)).state.consecutiveErrors).toBe(consecutiveErrors);
      expect(observed.alerts).toHaveLength(1);
      expect(existsSync(marker)).toBe(false);
    }, kind === "sandbox stream");
  },
);

it.each(watched)(
  "a %s reports a second wait after it ran again",
  { timeout: 60_000 },
  async (kind) => {
    await withAutomations(async ({ marker, allow, add, pause, resume, read, until }) => {
      allow("role-denies");
      const id = await add(definition(kind, marker));
      await until(() => expect(observed.alerts).toHaveLength(1));
      allow("allowed");
      await until(() => expect(existsSync(marker)).toBe(true));
      await until(async () => expect(waitingCause(await read(id))).toBeUndefined());
      expect((await read(id)).state.consecutiveErrors ?? 0).toBe(0);

      await pause(id);
      allow("role-denies");
      await resume(id);
      await until(async () => expect(waitingCause(await read(id))).toBe("role-denies"));
      await until(() => expect(observed.alerts).toHaveLength(2));
    }, kind === "sandbox stream");
  },
);

it.each(watched)("a %s tells open pages when it runs again", { timeout: 60_000 }, async (kind) => {
  await withAutomations(async ({ marker, allow, add, read, until, broadcast }) => {
    allow("role-denies");
    const id = await add(definition(kind, marker));
    await until(() => expect(observed.alerts).toHaveLength(1));
    const checks = observed.checks;
    await until(() => expect(observed.checks).toBeGreaterThan(checks));
    broadcast.mockClear();
    allow("allowed");
    await until(async () => expect(waitingCause(await read(id))).toBeUndefined());
    expect(broadcast.mock.calls.map(([event]) => event)).toContain("cron.inventory.changed");
  }, kind === "sandbox stream");
});

it.each(watched)(
  "a %s keeps an earlier task failure when it starts",
  { timeout: 60_000 },
  async (kind) => {
    await withAutomations(async ({ marker, add, pause, resume, read, until }) => {
      const id = await add(definition(kind, marker));
      await until(() => expect(existsSync(marker)).toBe(true));
      await pause(id);
      rmSync(marker);
      const lastError = operatorRefusalText("role-denies");
      await resume(id, { lastError, lastStatus: "error", lastRunStatus: "error" });
      await until(() => expect(existsSync(marker)).toBe(true));
      await until(() => undefined);
      expect((await read(id)).state).toMatchObject({ lastError, lastRunStatus: "error" });
    }, kind === "sandbox stream");
  },
);

it.each(["watched command", "stream"] as const)(
  "a %s ends its wait when access returned while the Gateway was off",
  { timeout: 60_000 },
  async (kind) => {
    await withAutomations(async ({ marker, allow, add, read, restart, until }) => {
      allow("role-denies");
      const id = await add(definition(kind, marker));
      await until(async () => expect(waitingCause(await read(id))).toBe("role-denies"));
      await restart(() => allow("allowed"));
      await until(() => expect(existsSync(marker)).toBe(true));
      await until(async () => {
        const { state } = await read(id);
        expect(state.streamError).toBeUndefined();
        expect(state.lastError).toBeUndefined();
        expect(state.failureAlertIncident).toBeUndefined();
        expect(state.consecutiveErrors ?? 0).toBe(0);
      });
      expect(observed.alerts).toHaveLength(1);
    });
  },
);

const ownerStops = [
  "This automation stopped because its owner can no longer run it. Restore the owner's access, then turn it off and on again. If they’ve left, an administrator can take it over on the Automations page.",
  "The operator authority that authorized this stream is no longer current; re-enable it from an authenticated turn.",
];

const withStoppedStream = (
  run: (
    fixture: Parameters<Parameters<typeof withAutomations>[0]>[0] & { id: string },
  ) => Promise<void>,
  kind: "stream" | "sandbox stream" = "stream",
) =>
  withAutomations(async (fixture) => {
    const { add, marker, read, until } = fixture;
    const id = await add(definition(kind, marker));
    await until(async () => expect((await read(id)).state.streamStatus).toBe("running"));
    await until(() => expect(existsSync(marker)).toBe(true));
    await run({ ...fixture, id });
  }, kind === "sandbox stream");

const expectRunningWithoutFailure = (state: CronStoredJob["state"]) => {
  expect(state.streamStatus).toBe("running");
  expect(state.streamRestartExhausted).toBeUndefined();
  expect(state.streamError).toBeUndefined();
  expect(state.lastError).toBeUndefined();
  expect(state.failureAlertIncident).toBeUndefined();
  expect(state.consecutiveErrors ?? 0).toBe(0);
};

it.each(ownerStops)(
  "a stream stopped earlier runs after a restart: %s",
  { timeout: 60_000 },
  async (sentence) => {
    await withStoppedStream(async ({ id, marker, read, restart, saveStopped, until }) => {
      await restart(async () => {
        rmSync(marker);
        await saveStopped(id, sentence);
      });
      await until(() => expect(existsSync(marker)).toBe(true));
      await until(async () => expectRunningWithoutFailure((await read(id)).state));
      expect(observed.alerts).toHaveLength(0);
    });
  },
);

it.each(ownerStops.flatMap((sentence) => causes.map((cause) => ({ sentence, cause }))))(
  "a stream stopped earlier waits during $cause after a restart: $sentence",
  { timeout: 60_000 },
  async ({ sentence, cause }) => {
    await withStoppedStream(
      async ({ id, marker, allow, read, reconcile, restart, saveStopped, until }) => {
        await restart(async () => {
          rmSync(marker);
          await saveStopped(id, sentence);
          allow(cause);
        });
        await until(async () => expect(waitingCause(await read(id))).toBe(cause));
        await reconcile();
        const checks = observed.checks;
        await until(() => expect(observed.checks).toBeGreaterThanOrEqual(checks + 3));
        expect(existsSync(marker)).toBe(false);
        expect(observed.alerts).toHaveLength(0);

        allow("allowed");
        await until(() => expect(existsSync(marker)).toBe(true));
        await until(async () => expectRunningWithoutFailure((await read(id)).state));
        expect(observed.alerts).toHaveLength(0);
      },
    );
  },
);

it(
  "a stream stopped earlier runs once its owner can be checked again",
  { timeout: 60_000 },
  async () => {
    await withStoppedStream(
      async ({ id, marker, read, reconcile, restart, saveStopped, until }) => {
        const sentence = expectDefined(ownerStops[0], "saved sentence");
        await restart(async () => {
          rmSync(marker);
          await saveStopped(id, sentence);
          observed.connected = false;
        });
        await until(() => expect(observed.starts).toBeGreaterThanOrEqual(2));
        await reconcile();
        expect((await read(id)).state.streamError).toBe(sentence);
        observed.connected = true;
        await until(() => expect(existsSync(marker)).toBe(true));
        await until(async () => expectRunningWithoutFailure((await read(id)).state));
        expect(observed.alerts).toHaveLength(0);
      },
    );
  },
);

it.each(ownerStops)(
  "a stream stopped earlier stays off when a person turned it off: %s",
  { timeout: 60_000 },
  async (sentence) => {
    await withStoppedStream(
      async ({ id, marker, pass, pause, read, reconcile, restart, saveStopped }) => {
        await pause(id);
        await restart(async () => {
          rmSync(marker);
          await saveStopped(id, sentence);
        });
        await pass(10);
        await reconcile();
        expect((await read(id)).enabled).toBe(false);
        expect(existsSync(marker)).toBe(false);
        expect(observed.starts).toBe(0);
        expect(observed.alerts).toHaveLength(0);
      },
    );
  },
);

it("a stream that kept failing stays stopped after a restart", { timeout: 60_000 }, async () => {
  await withStoppedStream(async ({ id, marker, pass, read, reconcile, restart, saveStopped }) => {
    const streamError = "stream source exited (exit, code 1)";
    await restart(async () => {
      rmSync(marker);
      await saveStopped(id, streamError);
    });
    await pass(10);
    await reconcile();
    expect((await read(id)).state).toMatchObject({ streamError, streamRestartExhausted: true });
    expect(existsSync(marker)).toBe(false);
    expect(observed.starts).toBe(0);
    expect(observed.alerts).toHaveLength(0);
  });
});

it.each(ownerStops)(
  "a stream stopped earlier is tried once per restart when its owner is gone: %s",
  { timeout: 60_000 },
  async (sentence) => {
    await withStoppedStream(
      async ({ id, ownerId, marker, pass, read, reconcile, restart, saveStopped }) => {
        await restart(async () => {
          rmSync(marker);
          await saveStopped(id, sentence);
          runOpenClawStateWriteTransaction(({ db }) => {
            db.prepare("DELETE FROM user_profiles WHERE id = ?").run(ownerId);
            publishUserProfilesChange(db, ownerId);
          });
        });
        for (const restarts of [1, 2]) {
          await pass(10);
          await reconcile();
          await reconcile();
          expect(observed.starts).toBe(restarts);
          expect((await read(id)).state).toMatchObject({
            streamStatus: "error",
            streamError: ownerStops[0],
            streamRestartExhausted: true,
          });
          expect(existsSync(marker)).toBe(false);
          expect(observed.alerts).toHaveLength(0);
          if (restarts === 1) {
            await restart(() => undefined);
          }
        }
      },
    );
  },
);

const startFailed = "stream source failed to start: Error: ";
const sandboxStops = [
  {
    cause: "role-denies",
    saved: `${startFailed}OpenClaw did not run this automation. Your role on this Gateway does not allow it. Ask a Gateway admin to do it, or to add the permission to your role.`,
  },
  {
    cause: "agent-not-in-role",
    saved: `${startFailed}OpenClaw did not start a session for agent "main". Your role on this Gateway does not include this agent. Choose an allowed agent, or ask a Gateway admin to add it to your role.`,
  },
] as const;

it.each(sandboxStops)(
  "a sandbox stream stopped earlier by $cause runs after a restart and retries a crash",
  { timeout: 60_000 },
  async ({ saved }) => {
    await withStoppedStream(async ({ id, marker, read, restart, saveStopped, until }) => {
      await restart(async () => {
        rmSync(marker);
        await saveStopped(id, saved, 5);
      });
      await vi.waitFor(async () => expectRunningWithoutFailure((await read(id)).state), 15_000);
      expect(existsSync(marker)).toBe(true);
      expect(observed.alerts).toHaveLength(0);

      const starts = sandbox.started.mock.calls.length;
      sandbox.crash();
      await vi.waitFor(async () => {
        const { state } = await read(id);
        expect(state.streamError).toContain("stream source exited");
        expect(state.streamConsecutiveFailures).toBe(1);
        expect(state.streamRestartExhausted).toBeUndefined();
      }, 15_000);
      await until(() => expect(sandbox.started.mock.calls.length).toBeGreaterThan(starts));
      await until(async () => expect((await read(id)).state.streamStatus).toBe("running"));
      expect(observed.alerts).toHaveLength(0);
    }, "sandbox stream");
  },
);

it.each(sandboxStops)(
  "a sandbox stream stopped earlier waits during $cause after a restart",
  { timeout: 60_000 },
  async ({ cause, saved }) => {
    await withStoppedStream(
      async ({ id, marker, allow, read, reconcile, restart, saveStopped, until }) => {
        await restart(async () => {
          rmSync(marker);
          await saveStopped(id, saved, 5);
          allow(cause);
        });
        await until(async () => expect(waitingCause(await read(id))).toBe(cause));
        await reconcile();
        const checks = observed.checks;
        await until(() => expect(observed.checks).toBeGreaterThanOrEqual(checks + 6));
        expect((await read(id)).state.streamRestartExhausted).toBeUndefined();
        expect(existsSync(marker)).toBe(false);
        expect(observed.alerts).toHaveLength(0);

        allow("allowed");
        await until(() => expect(existsSync(marker)).toBe(true));
        await until(async () => expectRunningWithoutFailure((await read(id)).state));
        expect(observed.alerts).toHaveLength(0);
      },
      "sandbox stream",
    );
  },
);

it.each(sandboxStops)(
  "a sandbox stream stopped earlier by $cause stays off when a person turned it off",
  { timeout: 60_000 },
  async ({ saved }) => {
    await withStoppedStream(
      async ({ id, marker, pass, pause, read, reconcile, restart, saveStopped }) => {
        await pause(id);
        await restart(async () => {
          rmSync(marker);
          await saveStopped(id, saved, 5);
        });
        await pass(10);
        await reconcile();
        expect((await read(id)).enabled).toBe(false);
        expect(existsSync(marker)).toBe(false);
        expect(observed.starts).toBe(0);
        expect(observed.alerts).toHaveLength(0);
      },
      "sandbox stream",
    );
  },
);

it.each([
  `${startFailed}spawn watch-source ENOENT`,
  `${startFailed}${operatorRefusalText("access-ended")}`,
])(
  "a sandbox stream that could not start for another reason stays stopped: %s",
  { timeout: 60_000 },
  async (streamError) => {
    await withStoppedStream(async ({ id, marker, pass, read, reconcile, restart, saveStopped }) => {
      await restart(async () => {
        rmSync(marker);
        await saveStopped(id, streamError, 5);
      });
      await pass(10);
      await reconcile();
      expect((await read(id)).state).toMatchObject({
        streamError,
        streamConsecutiveFailures: 5,
        streamRestartExhausted: true,
      });
      expect(existsSync(marker)).toBe(false);
      expect(observed.starts).toBe(0);
      expect(observed.alerts).toHaveLength(0);
    }, "sandbox stream");
  },
);

it("a sandbox stream checks its owner once for each start", { timeout: 60_000 }, async () => {
  await withAutomations(async ({ marker, add, until }) => {
    await add(definition("sandbox stream", marker));
    await until(() => expect(existsSync(marker)).toBe(true));
    expect(sandbox.started).toHaveBeenCalledOnce();
    expect(observed.checks).toBe(1);
  }, true);
});

it.each(causes)(
  "a script stays on during %s and runs again afterwards",
  { timeout: 90_000 },
  async (cause) => {
    await withAutomations(async ({ marker, allow, add, read, pass, until }) => {
      allow(cause);
      const id = await add({
        schedule: { kind: "every", everyMs: STEP_MS },
        payload: {
          kind: "script",
          script: `await write({ path: ${JSON.stringify(marker)}, content: "ran" }); return {};`,
          toolsAllow: ["write"],
        },
      });
      await pass(20);
      expect(await read(id)).toMatchObject({
        enabled: true,
        state: { lastStatus: "error", lastError: expect.any(String) },
      });
      expect(existsSync(marker)).toBe(false);

      allow("allowed");
      await until(() => expect(existsSync(marker)).toBe(true));
      await until(async () => expect((await read(id)).state.lastStatus).toBe("ok"));
    });
  },
);

it.each([
  { kind: "command", cause: "role-denies" },
  { kind: "command", cause: "sign-in-ended" },
  { kind: "agent task", cause: "role-denies" },
  { kind: "agent task", cause: "sign-in-ended" },
  { kind: "agent task in a worktree chat", cause: "role-denies" },
] as const)(
  "a one-time $kind waits during $cause and runs once afterwards",
  { timeout: 180_000 },
  async ({ kind, cause }) => {
    await withAutomations(
      async ({ ownerId, marker, allow, add, pause, read, now, pass, until }) => {
        allow(cause);
        const worktreeChat = "agent:main:worktree-chat";
        if (kind === "agent task in a worktree chat") {
          replaceSessionEntrySync(
            { agentId: "main", sessionKey: worktreeChat },
            {
              sessionId: "worktree-chat",
              createdActor: { type: "human", id: ownerId, source: "profile" },
              updatedAt: 1,
              spawnedCwd: path.dirname(marker),
              worktree: { id: "workspace-1", branch: "garden", repoRoot: path.dirname(marker) },
            },
          );
        }
        const addDue = () =>
          add({
            schedule: { kind: "at", at: new Date(now() + 60_000).toISOString() },
            payload:
              kind === "command" ? shell(`echo ran >> ${JSON.stringify(marker)}`) : agentTurn,
            ...(kind === "agent task in a worktree chat"
              ? { sourceConversation: { sessionKey: worktreeChat, sessionId: "worktree-chat" } }
              : {}),
          });
        const waits = (job: string) =>
          vi.waitFor(
            async () => {
              await pass(1);
              expect(waitingCause(await read(job))).toBe(cause);
            },
            { timeout: 120_000 },
          );
        const warmUp = await addDue();
        await waits(warmUp);
        await pause(warmUp);
        observed.alerts.length = 0;
        const id = await addDue();
        await waits(id);
        await pass(20);
        const waiting = await read(id);
        expect(waiting).toMatchObject({ enabled: true, state: { lastStatus: "error" } });
        expect(waiting.state.nextRunAtMs).toBeGreaterThan(now());
        expect(waitingCause(waiting)).toBe(cause);
        expect(observed.alerts).toEqual([expect.stringMatching(/access|role/u)]);
        expect(existsSync(marker)).toBe(false);

        const runTurn = vi
          .spyOn(isolatedAgent, "runCronIsolatedAgentTurn")
          .mockResolvedValue({ status: "ok" });
        try {
          allow("allowed");
          await until(async () =>
            expect(await read(id)).toMatchObject({ enabled: false, state: { lastStatus: "ok" } }),
          );
          await pass(30);
          expect((await read(id)).state.nextRunAtMs).toBeUndefined();
          expect(runTurn).toHaveBeenCalledTimes(kind === "command" ? 0 : 1);
          if (kind === "command") {
            expect(readFileSync(marker, "utf8")).toBe("ran\n");
          }
          expect(observed.alerts).toEqual([expect.stringMatching(/access|role/u)]);
        } finally {
          runTurn.mockRestore();
        }
      },
    );
  },
);
