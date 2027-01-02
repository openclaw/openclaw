import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { CronService } from "../cron/service.js";
import { loadCronStore } from "../cron/store.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { CRON_STREAM_SOURCE_CHANGED } from "./cron-stream-source-authority.js";
import {
  createCronStreamWatcherFixture,
  exitResult,
  job,
  settle,
} from "./cron-stream-watchers.test-helpers.js";
import { recoveryFixture, pairedOperator } from "./operator-run-recovery.test-support.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

function createCron(storePath: string) {
  return new CronService({
    storePath,
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    defaultAgentId: "main",
    cronConfig: { triggers: { enabled: true } },
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    enqueueSystemEvent: () => {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
  });
}

it("refuses a host stream with no owner and starts it once a person owns it", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const owner = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
      const storePath = path.join(stateDir, "cron", "jobs.json");
      let cfg: OpenClawConfig = { gateway: { auth: { mode: "none" } } };
      const context = createContext([], () => cfg);
      context.resolveGatewayContext = () => context;
      const cron = createCron(storePath);
      context.cron = cron;
      const makeWatchers = () =>
        createCronStreamWatcherFixture({ resolveGatewayContext: () => context });
      const unowned = makeWatchers();
      const owned = makeWatchers();
      const restarted = makeWatchers();
      try {
        const old = await cron.add(job());
        await unowned.watchers.start(old);
        expect(unowned.fake.spawn).not.toHaveBeenCalled();
        expect(unowned.recordFailure).toHaveBeenCalledWith(
          old.id,
          expect.stringContaining(CRON_STREAM_SOURCE_CHANGED),
          expect.objectContaining({ streamRestartExhausted: true }),
          expect.any(String),
          old.state.streamSourceIdentity,
        );
        await cron.update(
          old.id,
          { enabled: true, ownerProfileId: owner.id },
          { saver: { profileId: owner.id } },
        );
        const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "owned stream");
        expect(stored).toMatchObject({ ownerProfileId: owner.id, enabled: true });
        await owned.watchers.start(stored);
        expect(owned.fake.spawn).toHaveBeenCalledOnce();
        cfg = { gateway: { auth: { mode: "token", token: "synthetic-stream-token" } } };
        await owned.watchers.stopAll("shutdown");
        await restarted.watchers.start(stored);
        expect(restarted.fake.spawn).toHaveBeenCalledOnce();
      } finally {
        for (const fixture of [unowned, owned, restarted]) {
          await fixture.watchers.stopAll("shutdown");
        }
        cron.stop();
      }
    },
  );
});

it("keeps a started native stream and refuses its next process once the owner must be sandboxed", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const profile = await ensureCanonicalUserProfileForEmail(
        "native-stream-requester@example.test",
      );
      await setCanonicalUserProfileRole(profile.id, "host");
      const context = createContext();
      await recoveryFixture(stateDir, profile.id, {
        context,
        scopes: ["operator.write"],
        config: {
          gateway: {
            roles: {
              default: "isolated",
              definitions: {
                host: { scopes: ["operator.write"], agents: "*", sessions: { others: "none" } },
                isolated: {
                  scopes: ["operator.write"],
                  agents: "*",
                  sessions: { others: "none" },
                  sandbox: "required",
                },
              },
            },
          },
        },
      });
      const cron = createCron(path.join(stateDir, "cron", "jobs.json"));
      context.cron = cron;
      const clock = createGatewaySchedulerClock(Date.now());
      const fixture = createCronStreamWatcherFixture({
        resolveGatewayContext: () => context,
        scheduler: createTestGatewayScheduler(clock.clock),
      });
      try {
        const created = await cron.add(job(), {
          saver: { profileId: profile.id },
        });
        await fixture.watchers.start(created);
        expect(fixture.fake.spawn).toHaveBeenCalledOnce();
        await setCanonicalUserProfileRole(profile.id, "isolated");
        const run = expectDefined(fixture.fake.runs[0], "admitted native process");
        expect(run.cancel).not.toHaveBeenCalled();
        expectDefined(fixture.fake.exits[0], "native process exit")(exitResult());
        await settle();
        await fixture.watchers.start(created);
        await settle();
        await clock.advanceTo(expectDefined(clock.armedAtMs, "next native process start"));
        await fixture.watchers.stopAll("shutdown");
        expect(fixture.fake.spawn).toHaveBeenCalledOnce();
        expect(fixture.recordFailure).toHaveBeenCalledWith(
          created.id,
          expect.stringContaining(CRON_STREAM_SOURCE_CHANGED),
          expect.objectContaining({ streamRestartExhausted: true }),
          expect.any(String),
          created.state.streamSourceIdentity,
        );
      } finally {
        await fixture.watchers.stopAll("shutdown");
        cron.stop();
      }
    },
  );
});

it.each(["saved now", "saved by an older version"])(
  "starts a chat owner's stream only with owner access (%s)",
  async (version) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async ({ stateDir }) => {
        const profile = await ensureCanonicalUserProfileForEmail("linked@example.test");
        const sender = { channel: "telegram", accountId: "default", senderId: "42" };
        linkUserChannelIdentity(profile.id, {
          channelId: sender.channel,
          accountId: sender.accountId,
          senderId: sender.senderId,
        });
        let cfg: OpenClawConfig = {};
        const allow = (ownerAllowFrom: string[], scope: string) => {
          cfg = {
            commands: { ownerAllowFrom },
            gateway: {
              auth: {
                mode: "trusted-proxy",
                identityScopes: { "linked@example.test": [scope] },
                trustedProxy: {
                  userHeader: "x-forwarded-user",
                  allowUsers: ["linked@example.test"],
                },
              },
            },
          } as OpenClawConfig;
        };
        const context = createContext([], () => cfg);
        context.resolveGatewayContext = () => context;
        const cron = createCron(path.join(stateDir, "cron", "jobs.json"));
        context.cron = cron;
        const channelRequester = { version: 1 as const, ...sender };
        const old = version !== "saved now";
        const created = await cron.add(job(), { saver: { profileId: profile.id } });
        const stored = old
          ? { ...created, accessSource: { kind: "gateway" as const, watcher: channelRequester } }
          : {
              ...created,
              toolsAllowProvenance: {
                version: 1 as const,
                source: "authenticated-requester" as const,
                channelRequester,
              },
            };
        const starts = async () => {
          const fixture = createCronStreamWatcherFixture({ resolveGatewayContext: () => context });
          await fixture.watchers.start(stored);
          const count = fixture.fake.spawn.mock.calls.length;
          await fixture.watchers.stopAll("shutdown");
          return count;
        };
        try {
          allow(["telegram:42"], "operator.write");
          expect(await starts()).toBe(1);
          allow(["telegram:7"], "operator.write");
          expect(await starts()).toBe(0);
          allow(["telegram:7"], "operator.admin");
          expect(await starts()).toBe(1);
        } finally {
          cron.stop();
        }
      },
    );
  },
);

it("starts a stream at the next start once its missing owner is replaced", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const context = createContext([], () => ({ gateway: { auth: { mode: "none" } } }));
      context.resolveGatewayContext = () => context;
      const cron = createCron(path.join(stateDir, "cron", "jobs.json"));
      context.cron = cron;
      const makeWatchers = () =>
        createCronStreamWatcherFixture({ resolveGatewayContext: () => context });
      const missing = makeWatchers();
      const restarted = makeWatchers();
      try {
        const created = await cron.add(job(), { saver: { profileId: "missing-person" } });
        const reason = "human owner no longer exists";
        await expect(missing.watchers.start(created)).rejects.toThrow(reason);
        expect(missing.fake.spawn).not.toHaveBeenCalled();
        expect(missing.recordFailure).toHaveBeenCalledExactlyOnceWith(
          created.id,
          expect.stringContaining(reason),
          { streamStatus: "error", streamError: expect.stringContaining(reason) },
          expect.any(String),
          created.state.streamSourceIdentity,
        );
        const owner = await ensureCanonicalUserProfileForEmail("new-owner@example.test");
        const reassigned = await cron.update(
          created.id,
          { enabled: true, ownerProfileId: owner.id },
          { saver: { profileId: owner.id } },
        );
        await restarted.watchers.start(reassigned);
        expect(restarted.recordFailure).not.toHaveBeenCalled();
        expect(restarted.fake.spawn).toHaveBeenCalledOnce();
      } finally {
        for (const fixture of [missing, restarted]) {
          await fixture.watchers.stopAll("shutdown");
        }
        cron.stop();
      }
    },
  );
});

it.each(["revoked", "unavailable"] as const)(
  "keeps admitted stream work and checks current access at the next start: %s",
  async (failure) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async ({ stateDir }) => {
        const original = { pluginId: "stream-access", grantId: "original-stream-grant" };
        const controller = new AbortController();
        let unavailable = false;
        const grant = {
          grantId: original.grantId,
          signal: controller.signal,
          assertCurrent: () => controller.signal.throwIfAborted(),
        };
        const registry = createEmptyPluginRegistry();
        registry.plugins.push(createPluginRecord({ id: original.pluginId }));
        registry.gatewayAccessPolicies.push({
          pluginId: original.pluginId,
          source: "fixture",
          policy: {
            authorize: () => {
              if (unavailable) {
                throw new Error("Synthetic policy service outage");
              }
              return grant;
            },
          },
        });
        const previous = captureActivePluginRegistrySnapshot();
        stageActivePluginRegistry(registry, null, "default");
        const config: OpenClawConfig = {
          gateway: {
            roles: {
              default: "host",
              definitions: {
                host: { scopes: ["operator.admin"], agents: "*", sessions: { others: "none" } },
              },
            },
          },
        };
        const context = createContext([], () => config);
        const cron = createCron(path.join(stateDir, "cron", "jobs.json"));
        context.cron = cron;
        context.resolveGatewayContext = () => context;
        const clock = createGatewaySchedulerClock(Date.now());
        const fixture = createCronStreamWatcherFixture({
          resolveGatewayContext: () => context,
          scheduler: createTestGatewayScheduler(clock.clock),
        });
        const retry = createCronStreamWatcherFixture({
          resolveGatewayContext: () => context,
          scheduler: createTestGatewayScheduler(clock.clock),
        });
        try {
          const profile = await ensureCanonicalUserProfileForEmail("stream-operator@example.test");
          await recoveryFixture(stateDir, profile.id, {
            context,
            config,
            device: pairedOperator(),
            gatewayAccessGrant: original,
          });
          const created = await cron.add(job(), {
            saver: { profileId: profile.id },
          });
          await fixture.watchers.start(created);
          expect(fixture.fake.spawn).toHaveBeenCalledOnce();
          if (failure === "revoked") {
            controller.abort(new Error("Original stream grant revoked"));
          } else {
            unavailable = true;
          }
          const run = expectDefined(fixture.fake.runs[0], "admitted native process");
          expect(run.cancel).not.toHaveBeenCalled();
          await fixture.watchers.start(created);
          expect(fixture.fake.spawn).toHaveBeenCalledOnce();
          expect(fixture.watchers.inspect(created.id)).toMatchObject({
            state: "running",
            processAlive: true,
          });
          const assertCurrent = expectDefined(
            fixture.fake.inputs[0]?.assertCurrent,
            "native process authority",
          );
          expect(assertCurrent).not.toThrow();
          if (failure === "unavailable") {
            await fixture.watchers.stopAll("shutdown");
            await expect(retry.watchers.start(created)).rejects.toSatisfy(
              isOperatorAuthorityUnavailable,
            );
            expect(retry.fake.spawn).not.toHaveBeenCalled();
            expect(retry.recordFailure).not.toHaveBeenCalled();
            expect(cron.getJob(created.id)?.enabled).toBe(true);
            await settle();
            expect(retry.watchers.inspect(created.id)).toMatchObject({
              state: "backoff",
              processAlive: false,
              restartTimerPending: true,
            });
            unavailable = false;
            await clock.advanceTo(expectDefined(clock.armedAtMs, "policy recovery retry"));
            expect(retry.fake.spawn).toHaveBeenCalledOnce();
            return;
          }

          expectDefined(fixture.fake.exits[0], "supervised process exit")(exitResult());
          await settle();
          await fixture.watchers.start(created);
          await settle();
          expect(run.cancel).not.toHaveBeenCalled();
          expect(run.detachOutput).toHaveBeenCalled();
          expect(fixture.watchers.inspect(created.id)).toMatchObject({
            state: "backoff",
            processAlive: false,
            restartTimerPending: true,
          });
          expect(
            expectDefined(
              fixture.fake.supervisor.acquireScopeCleanup.mock.results[0]?.value,
              "native scope cleanup",
            ),
          ).toHaveBeenCalledOnce();
          await clock.advanceTo(expectDefined(clock.armedAtMs, "next native process start"));
          await fixture.watchers.stopAll("shutdown");
          expect(fixture.watchers.inspect(created.id)).toMatchObject({
            state: "stopped",
            processAlive: false,
          });
          expect(fixture.fake.spawn).toHaveBeenCalledOnce();
          expect(fixture.recordFailure).toHaveBeenCalledWith(
            created.id,
            expect.stringContaining(CRON_STREAM_SOURCE_CHANGED),
            expect.objectContaining({ streamRestartExhausted: true }),
            expect.any(String),
            created.state.streamSourceIdentity,
          );
          expect(run.cancel).not.toHaveBeenCalled();
        } finally {
          await fixture.watchers.stopAll("shutdown");
          await retry.watchers.stopAll("shutdown");
          cron.stop();
          restoreActivePluginRegistrySnapshot(previous);
        }
      },
    );
  },
);
