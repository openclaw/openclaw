import { existsSync, rmSync, writeFileSync } from "node:fs";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../test/helpers/cron/service-regression-fixtures.js";
import { enqueueSessionEventForHost } from "../auto-reply/reply/session-event-handoff.js";
import { prepareSessionEventTargetForHost } from "../auto-reply/reply/session-event-target.js";
import { createDefaultDeps } from "../cli/deps.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { CronHumanOwnerUnavailableError } from "../cron/human-owner.js";
import * as isolatedAgent from "../cron/isolated-agent.js";
import { executeJobCore } from "../cron/service/timer-execution.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { ensureOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { buildGatewayCronService } from "./server-cron.js";

it("runs an automation without a saved sign-in only while its owner can still sign in", async ({
  onTestFinished,
}) => {
  onTestFinished(clearRuntimeConfigSnapshot);
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const alice = ensureProfileForEmail("alice@example.test");
      const linked = ensureProfileForEmail("linked@example.test");
      linkUserChannelIdentity(linked.id, {
        channelId: "telegram",
        accountId: "default",
        senderId: "42",
      });
      const accountOnly = ensureOpenClawIdUserProfile({ accountId: "acct", email: null }, {});
      let cfg: OpenClawConfig;
      const allow = (user: string, roles?: NonNullable<OpenClawConfig["gateway"]>["roles"]) => {
        cfg = {
          agents: { entries: { main: { workspace: state.workspaceDir } } },
          gateway: {
            openclawId: { enabled: true },
            ...(roles ? { roles } : {}),
            auth: {
              mode: "trusted-proxy",
              trustedProxy: { userHeader: "x-forwarded-user", allowUsers: [user] },
            },
          },
        };
        setRuntimeConfigSnapshot(cfg);
        return cfg;
      };
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      context.resolveGatewayContext = () => context;
      const { cron } = buildGatewayCronService({
        cfg: allow("alice@example.test"),
        storePath: state.path("cron", "jobs.json"),
        scheduler: createTestGatewayScheduler(),
        deps: createDefaultDeps(),
        broadcast: vi.fn(),
        resolveGatewayContext: () => context,
      });
      context.cron = cron;
      const save = (profileId?: string) =>
        cron.add(
          {
            name: "nightly",
            enabled: true,
            agentId: "main",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            delivery: { mode: "none" },
            payload: { kind: "command", argv: [process.execPath, "--version"] },
          },
          profileId
            ? { createdActor: { type: "human", source: "profile", id: profileId } }
            : undefined,
        );
      const run = async (id: string) => {
        await cron.run(id, "force");
        return await cron.readJob(id);
      };
      try {
        const job = await save(alice.id);
        expect((await run(job.id))?.state.lastStatus).toBe("ok");

        const sessionKey = "agent:main:followup";
        await replaceSessionEntry({ sessionKey }, { sessionId: "followup", updatedAt: 1 });
        const followup = async (purpose: "followup" | "notice" = "followup") => {
          const current = expectDefined(await cron.readJob(job.id), "saved automation");
          return captureCronJobTurnTarget({
            job: current,
            agentId: "main",
            sessionKey,
            context,
            purpose,
          });
        };
        const allowed = await followup();
        (await prepareSessionEventTargetForHost(allowed)).release();

        allow("bob@example.test");
        const receipt = enqueueSessionEventForHost("Review the result.", {
          agentId: "main",
          sessionKey,
          source: "cron",
          expectedTarget: allowed,
        });
        expect(await receipt.accepted).toMatchObject({
          ok: false,
          error: expect.stringContaining("The access of the person who started it has ended."),
        });
        await expect(
          prepareSessionEventTargetForHost(await followup(), { recoveringScriptWake: true }),
        ).rejects.toMatchObject({ refusal: "requester-access-ended" });
        (await prepareSessionEventTargetForHost(await followup("notice"))).release();
        expect(await run(job.id)).toMatchObject({
          enabled: true,
          state: {
            lastStatus: "error",
            lastError: expect.stringContaining(
              "The access of the person who started it has ended.",
            ),
          },
        });
        expect((await run((await save(accountOnly.id)).id))?.state.lastError).toContain(
          "Your access to this Gateway cannot be checked right now.",
        );
        for (const owner of [undefined, linked.id]) {
          expect((await run((await save(owner)).id))?.state.lastStatus).toBe("ok");
        }

        allow("alice@example.test");
        expect((await run(job.id))?.state.lastStatus).toBe("ok");

        allow("alice@example.test", {
          default: "closed",
          definitions: { closed: { agents: [], scopes: [], sessions: { others: "none" } } },
        });
        for (const purpose of ["followup", "notice"] as const) {
          await expect(
            prepareSessionEventTargetForHost(await followup(purpose)),
          ).rejects.toMatchObject({ refusal: "agent-not-in-role" });
        }
      } finally {
        await cron.stopAndDrain?.();
      }
    },
  );
});

it.each([true, false])(
  "starts the turn after a watched command only while its owner can still sign in (allowed=%s)",
  async (allowed) => {
    const runIsolatedTurn = vi
      .spyOn(isolatedAgent, "runCronIsolatedAgentTurn")
      .mockResolvedValue({ status: "ok" });
    try {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async (state) => {
          const alice = ensureProfileForEmail("alice@example.test");
          let cfg: OpenClawConfig;
          const allow = (user: string) => {
            cfg = {
              agents: { entries: { main: { workspace: state.workspaceDir } } },
              gateway: {
                openclawId: { enabled: true },
                auth: {
                  mode: "trusted-proxy",
                  trustedProxy: { userHeader: "x-forwarded-user", allowUsers: [user] },
                },
              },
            };
            setRuntimeConfigSnapshot(cfg);
            return cfg;
          };
          const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
          context.resolveGatewayContext = () => context;
          const started = state.path("watched-started");
          const release = state.path("watched-release");
          const ended = state.path("watched-ended");
          const command = await state.writeText(
            "watched.mjs",
            `import { existsSync, rmSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(started)}, "");
while (!existsSync(${JSON.stringify(release)})) await new Promise((done) => setTimeout(done, 20));
writeFileSync(${JSON.stringify(ended)}, "");
`,
          );
          const { cron } = buildGatewayCronService({
            cfg: allow("alice@example.test"),
            storePath: state.path("cron", "jobs.json"),
            scheduler: createTestGatewayScheduler(),
            deps: createDefaultDeps(),
            broadcast: vi.fn(),
            resolveGatewayContext: () => context,
          });
          context.cron = cron;
          try {
            await cron.start();
            const job = await cron.add(
              {
                name: "after the build",
                enabled: true,
                agentId: "main",
                schedule: {
                  kind: "on-exit",
                  command: `${JSON.stringify(process.execPath)} ${JSON.stringify(command)}`,
                },
                deleteAfterRun: false,
                sessionTarget: "isolated",
                wakeMode: "now",
                delivery: { mode: "none" },
                payload: { kind: "agentTurn", message: "Review the build." },
              },
              { saver: { profileId: alice.id } },
            );
            await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 15_000 });
            if (!allowed) {
              allow("bob@example.test");
            }
            writeFileSync(release, "");
            await vi.waitFor(
              async () => expect((await cron.readJob(job.id))?.state.lastStatus).toBeDefined(),
              { timeout: 15_000 },
            );
            expect(existsSync(ended)).toBe(true);
            expect(runIsolatedTurn).toHaveBeenCalledTimes(allowed ? 1 : 0);
            expect((await cron.readJob(job.id))?.state).toMatchObject(
              allowed
                ? { lastStatus: "ok" }
                : {
                    lastStatus: "error",
                    lastError: expect.stringContaining(
                      "The access of the person who started it has ended.",
                    ),
                  },
            );
          } finally {
            await cron.stopAndDrain?.();
          }
        },
      );
    } finally {
      runIsolatedTurn.mockRestore();
      clearRuntimeConfigSnapshot();
    }
  },
);

it.each(["command", "watched command", "watched turn"] as const)(
  "checks owner access before a chat owner's %s starts",
  async (kind) => {
    const runIsolatedTurn = vi
      .spyOn(isolatedAgent, "runCronIsolatedAgentTurn")
      .mockResolvedValue({ status: "ok" });
    try {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async (state) => {
          const owner = ensureGatewayOwnerProfile("Shared owner");
          const linked = ensureProfileForEmail("linked@example.test");
          let cfg: OpenClawConfig;
          const allow = (ownerAllowFrom: string[], linkedScopes: string[] = ["operator.write"]) => {
            cfg = {
              agents: { entries: { main: { workspace: state.workspaceDir } } },
              commands: { ownerAllowFrom },
              gateway: {
                auth: {
                  mode: "trusted-proxy",
                  identityScopes: { "linked@example.test": linkedScopes },
                  trustedProxy: {
                    userHeader: "x-forwarded-user",
                    allowUsers: ["linked@example.test"],
                  },
                },
              },
            } as OpenClawConfig;
            setRuntimeConfigSnapshot(cfg);
            return cfg;
          };
          const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
          context.resolveGatewayContext = () => context;
          const watched = kind !== "command";
          const turn = kind === "watched turn";
          const started = state.path("watched-started");
          const release = state.path("watched-release");
          const watch = await state.writeText(
            "watched.mjs",
            `import { existsSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(started)}, "");
while (!existsSync(${JSON.stringify(release)})) await new Promise((done) => setTimeout(done, 20));
`,
          );
          const time = createGatewaySchedulerClock(Date.now());
          const { cron } = buildGatewayCronService({
            cfg: allow(["telegram:42"]),
            storePath: state.path("cron", "jobs.json"),
            scheduler: createTestGatewayScheduler(watched ? time.clock : "fake-timers"),
            deps: createDefaultDeps(),
            broadcast: vi.fn(),
            resolveGatewayContext: () => context,
          });
          context.cron = cron;
          const save = async (senderId?: string, at?: string, channel = "telegram") => {
            const sender = senderId
              ? {
                  channelRequester: {
                    version: 1 as const,
                    channel,
                    accountId: "default",
                    senderId,
                  },
                }
              : undefined;
            return (
              await cron.add(
                {
                  name: kind,
                  enabled: true,
                  agentId: "main",
                  schedule: at
                    ? { kind: "at", at }
                    : watched
                      ? {
                          kind: "on-exit",
                          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(watch)}`,
                        }
                      : { kind: "every", everyMs: 3_600_000 },
                  sessionTarget: "isolated",
                  wakeMode: "next-heartbeat",
                  delivery: { mode: "none" },
                  ...(turn
                    ? {
                        owner: {
                          agentId: "main",
                          sessionKey: "agent:main:main",
                          accountId: "default",
                        },
                      }
                    : {}),
                  payload: turn
                    ? { kind: "agentTurn", message: "Review the build.", toolsAllow: ["*"] }
                    : { kind: "command", argv: [process.execPath, "--version"] },
                },
                {
                  saver: { profileId: owner.id, ...sender },
                  ...(turn && sender
                    ? {
                        scheduledToolPolicy: {
                          version: 1,
                          mode: "account",
                          ownerSessionKey: "agent:main:main",
                          ownerAccountId: "default",
                        },
                        toolsAllowProvenance: {
                          version: 1,
                          source: "authenticated-requester",
                          ...sender,
                        },
                      }
                    : {}),
                },
              )
            ).id;
          };
          const run = async (id: string) => {
            await cron.run(id, "force");
            const { enabled, state: result } = expectDefined(
              await cron.readJob(id),
              "saved automation",
            );
            return { enabled, status: result.lastStatus, error: result.lastError };
          };
          const refused = {
            enabled: true,
            status: "error",
            error: expect.stringContaining("The access of the person who started it has ended."),
          };
          try {
            if (watched) {
              await cron.start();
              if (turn) {
                allow(["telegram:7"]);
              }
              const id = await save("42");
              const read = async () => {
                const job = expectDefined(await cron.readJob(id), "saved automation");
                return { enabled: job.enabled, ...job.state };
              };
              if (!turn) {
                await vi.waitFor(() => expect(existsSync(started)).toBe(true), {
                  timeout: 15_000,
                });
                allow(["telegram:7"]);
                rmSync(started);
              }
              writeFileSync(release, "");
              await vi.waitFor(
                async () =>
                  expect(await read()).toMatchObject({
                    enabled: true,
                    ...(turn ? {} : { lastStatus: "error" }),
                    lastError: refused.error,
                  }),
                { timeout: 15_000 },
              );
              expect(existsSync(started)).toBe(false);
              allow(["telegram:42"]);
              await vi.waitFor(
                async () => {
                  await time.advanceBy(60_000);
                  expect(await read()).toMatchObject({ lastStatus: "ok" });
                },
                { timeout: 15_000 },
              );
              expect(existsSync(started)).toBe(true);
              expect(runIsolatedTurn).toHaveBeenCalledTimes(turn ? 1 : 0);
              return;
            }
            const id = await save("42");
            const older = await save();
            const second = await save("99", undefined, "discord");
            expect(await run(id)).toMatchObject({ status: "ok" });
            allow(["telegram:42", "discord:99"]);
            expect(await run(second)).toMatchObject({ status: "ok" });
            allow(["telegram:7", "discord:99"]);
            expect(await run(second)).toMatchObject({ enabled: true, status: "ok" });
            expect(await run(id)).toMatchObject(refused);
            expect(await run(older)).toMatchObject({ status: "ok" });
            linkUserChannelIdentity(linked.id, {
              channelId: "telegram",
              accountId: "default",
              senderId: "42",
            });
            expect(await run(id)).toMatchObject(refused);
            allow(["telegram:7"], ["operator.admin"]);
            expect(await run(id)).toMatchObject({ status: "ok" });
            allow(["telegram:7"]);
            expect(await run(id)).toMatchObject(refused);
            allow(["telegram:42"]);
            expect(await run(id)).toMatchObject({ enabled: true, status: "ok" });
            allow(["telegram:7"]);
            await cron.start();
            const once = await save("42", new Date(Date.now() + 1_000).toISOString());
            await vi.waitFor(
              async () =>
                expect(await cron.readJob(once)).toMatchObject({
                  enabled: true,
                  state: {
                    lastStatus: "error",
                    lastError: refused.error,
                    nextRunAtMs: expect.any(Number),
                  },
                }),
              { timeout: 15_000 },
            );
            allow(["telegram:42"]);
            expect(await cron.run(once, "force")).toEqual({ ok: true, ran: true });
            expect(await cron.readJob(once)).toBeUndefined();
          } finally {
            await cron.stopAndDrain?.();
          }
        },
      );
    } finally {
      runIsolatedTurn.mockRestore();
      clearRuntimeConfigSnapshot();
    }
  },
);

it.each([false, true])(
  "reports an owner's ended sign-in as an owner problem (retry=%s)",
  async (retry) => {
    const state = createCronRegressionState({
      storePath: "/tmp/cron-owner-sign-in.json",
      runIsolatedAgentJob: vi.fn(),
      admitScheduledOccurrence: async () => {
        throw new CronHumanOwnerUnavailableError("requester-access-ended", retry);
      },
    });
    expect(await executeJobCore(state, makeCronJob({}))).toMatchObject({
      status: "error",
      executionStarted: false,
      failureNotificationDetail: { kind: "human-owner-unavailable", catalogUnavailable: retry },
    });
  },
);

it.each(["isolated turn", "session turn", "condition"] as const)(
  "keeps a recurring %s on and says why once after its owner's role changes",
  async (kind) => {
    try {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async (state) => {
          const alice = ensureProfileForEmail("alice@example.test");
          let cfg: OpenClawConfig;
          const allow = (scopes: string[]) => {
            cfg = {
              agents: {
                defaults: { model: "openai/gpt-4.1" },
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
                    allowUsers: ["alice@example.test"],
                  },
                },
                roles: {
                  default: "member",
                  definitions: { member: { agents: "*", scopes, sessions: { others: "none" } } },
                },
              },
            } as OpenClawConfig;
            setRuntimeConfigSnapshot(cfg);
            return cfg;
          };
          const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
          context.resolveGatewayContext = () => context;
          const scheduler = createTestGatewayScheduler();
          const { cron } = buildGatewayCronService({
            cfg: allow(["operator.read", "operator.write"]),
            storePath: state.path("cron", "jobs.json"),
            scheduler,
            deps: createDefaultDeps(),
            broadcast: vi.fn(),
            resolveGatewayContext: context.resolveGatewayContext,
          });
          context.cron = cron;
          const sdkResources = new LegacyPluginSdkResourceHost();
          sdkResources.bindScheduler(scheduler);
          bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, sdkResources);
          const sessionKey = "agent:main:garden";
          await replaceSessionEntry({ sessionKey }, { sessionId: "garden", updatedAt: 1 });
          const written = state.path("written.txt");
          try {
            const job = await cron.add(
              {
                name: "Garden",
                enabled: true,
                agentId: "main",
                schedule: { kind: "every", everyMs: 3_600_000 },
                sessionTarget: kind === "session turn" ? `session:${sessionKey}` : "isolated",
                wakeMode: "now",
                delivery: { mode: "none" },
                failureAlert: { channel: "telegram", to: "42" },
                payload: { kind: "agentTurn", message: "Check the garden.", toolsAllow: ["write"] },
                ...(kind === "condition"
                  ? {
                      trigger: {
                        script: `await write({ path: ${JSON.stringify(written)}, content: "x" }); return { fire: false };`,
                      },
                    }
                  : {}),
              },
              {
                saver: {
                  profileId: alice.id,
                  scopeLimit: ["operator.read", "operator.write"],
                },
              },
            );
            const run = async () => {
              await cron.run(job.id, "force");
              return expectDefined(await cron.readJob(job.id), "saved automation");
            };
            if (kind === "condition") {
              expect((await run()).state.lastError).toBeUndefined();
              expect(existsSync(written)).toBe(true);
              rmSync(written);
            }
            allow(kind === "condition" ? ["operator.read", "operator.cron"] : ["operator.read"]);
            const first = await run();
            const second = await run();
            for (const refused of [first, second]) {
              expect(refused).toMatchObject({
                enabled: true,
                state: {
                  lastStatus: "error",
                  lastError: expect.stringMatching(/role/i),
                  nextRunAtMs: expect.any(Number),
                },
              });
            }
            expect(first.state.lastFailureAlertAtMs).toEqual(expect.any(Number));
            expect(second.state.lastFailureAlertAtMs).toBe(first.state.lastFailureAlertAtMs);
            expect(existsSync(written)).toBe(false);
          } finally {
            await cron.stopAndDrain?.();
            await sdkResources.close();
          }
        },
      );
    } finally {
      clearRuntimeConfigSnapshot();
    }
  },
);
