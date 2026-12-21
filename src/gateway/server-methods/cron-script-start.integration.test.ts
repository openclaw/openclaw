import path from "node:path";
import { expect, it, vi } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { createCronScriptRuntime } from "../../cron/trigger-script.js";
import type { CronJobCreate } from "../../cron/types.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../plugins/legacy-sdk-resource-host.js";
import {
  linkUserChannelIdentity,
  unlinkUserChannelIdentity,
} from "../../state/user-channel-identities.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import type { GatewayClient } from "./types.js";

it.each(["control-ui", "cli", "historical", "historical-channel"] as const)(
  "requires current write authority for %s scripts and executable edits",
  async (transport) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async ({ stateDir }) => {
        const email = "script-author@example.test";
        const profile = ensureProfileForEmail(email);
        let config: OpenClawConfig = {
          agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
          gateway: {
            auth: {
              mode: "trusted-proxy",
              identityScopes: { [email]: ["operator.admin"] },
              trustedProxy: { userHeader: "x-user", allowUsers: [email] },
            },
            roles: {
              default: "author",
              definitions: {
                author: { agents: "*", sessions: { others: "write" }, scopes: ["operator.admin"] },
              },
            },
          },
        };
        const parentKey = "agent:main:discord:direct:script-author";
        const parentId = "script-author-session";
        const historical = transport.startsWith("historical");
        const channelRequester = {
          version: 1 as const,
          channel: "discord",
          accountId: "work",
          senderId: "script-author",
        };
        if (transport === "historical-channel") {
          replaceSessionEntrySync(
            { sessionKey: parentKey },
            {
              sessionId: parentId,
              updatedAt: 1,
              createdActor: { type: "human", source: "profile", id: profile.id },
            },
          );
          linkUserChannelIdentity(profile.id, {
            channelId: channelRequester.channel,
            accountId: channelRequester.accountId,
            senderId: channelRequester.senderId,
          });
        }
        setRuntimeConfigSnapshot(config);
        const context = createContext([], () => config);
        context.resolveGatewayContext = () => context;
        const resources = new LegacyPluginSdkResourceHost();
        bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, resources);
        const ui = (scopes: string[]): GatewayClient => ({
          connId: email,
          connect: gatewayConnect(
            scopes,
            transport === "control-ui" ? {} : { id: "cli", mode: "cli" },
          ),
          authenticatedUserId: email,
          authenticatedUserProfile: gatewayProfile(profile.id),
          authPolicy: captureGatewayAuthPolicy(config, {
            role: "operator",
            authMethod: "trusted-proxy",
            verifiedIdentity: email,
          }),
          internal: {
            authenticatedOperator: true,
            ...(transport === "control-ui" ? { authenticatedControlUi: true as const } : {}),
            operatorAccessAuthority: null,
          },
        });
        const effects = vi.fn();
        const runtime = createCronScriptRuntime({
          config,
          resolveGatewayContext: () => context,
          prepareRuntime: async () => ({
            context: { config, agentId: "main", sessionKey: "agent:main:cron:script" },
            scheduledToolPolicy: undefined,
            createTools: async () =>
              ["probe", "sessions_history", "ls", "read", "exec"].map((name) => ({
                name,
                label: name,
                description: name,
                parameters: { type: "object", properties: {} },
                execute: async () => {
                  if (name === "ls") {
                    return jsonResult({ content: "report.csv" });
                  }
                  if (name === "read") {
                    return jsonResult({ status: "unavailable" });
                  }
                  effects(name);
                  return jsonResult({ recorded: true });
                },
              })),
          }),
        });
        const scheduler = createTestGatewayScheduler();
        resources.bindScheduler(scheduler);
        const cron = new CronService({
          storePath: path.join(stateDir, "cron", "jobs.json"),
          scheduler,
          cronEnabled: false,
          defaultAgentId: "main",
          log: createNoopLogger(),
          enqueueSystemEvent: () => {},
          admitScheduledOccurrence: ({ job }) =>
            admitScheduledOccurrence({ cfg: config, job, agentId: "main", trigger: "cron" }),
          evaluateCronTrigger: runtime.evaluateTrigger,
          runIsolatedAgentJob: async () => ({ status: "ok" }),
          runScriptJob: async (input) => {
            const result = await runtime.executePayload(input);
            return result.kind === "completed"
              ? { status: "ok" }
              : { status: "error", error: result.error };
          },
        });
        context.cron = cron;
        const rpc = async <T>(client: GatewayClient, method: string, params: unknown) => {
          const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
          try {
            return await dispatchGatewayRequestInProcess<T>(method, params, {
              client,
              context,
              hasCurrentClientAuthority: capture.isCurrent,
            });
          } finally {
            capture.release();
          }
        };
        const settings = {
          agentId: "main",
          enabled: true,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          delivery: { mode: "none" },
        } as const;
        const script = {
          kind: "script" as const,
          script: "await probe({}); return {};",
          toolsAllow: ["probe"],
        };
        const admin = ui(["operator.admin"]);
        const add = (job: CronJobCreate) =>
          historical
            ? cron.add(
                transport === "historical-channel"
                  ? {
                      ...job,
                      owner: { agentId: "main", sessionKey: parentKey, accountId: "work" },
                      sessionKey: parentKey,
                    }
                  : job,
                {
                  ...(transport === "historical-channel"
                    ? {
                        sourceConversation: { sessionKey: parentKey, sessionId: parentId },
                        scheduledToolPolicy: {
                          version: 1 as const,
                          mode: "account" as const,
                          ownerSessionKey: parentKey,
                          ownerAccountId: "work",
                        },
                        toolsAllowProvenance: {
                          version: 1 as const,
                          source: "authenticated-requester" as const,
                          channelRequester,
                        },
                      }
                    : {}),
                  createdActor: { type: "human", source: "profile", id: profile.id },
                },
              )
            : rpc<{ id: string }>(admin, "cron.add", job);
        try {
          if (transport === "control-ui") {
            const sessionKey = "agent:main:dashboard:watch";
            replaceSessionEntrySync(
              { sessionKey },
              {
                sessionId: "watch",
                updatedAt: 1,
                createdActor: { type: "human", source: "profile", id: profile.id },
              },
            );
            const proposed: CronJobCreate = {
              ...settings,
              name: "Report changes",
              sessionKey,
              sessionTarget: "current",
              deleteAfterRun: true,
              payload: {
                kind: "agentTurn",
                message: "Report the change",
                toolsAllow: ["ls", "read", "exec"],
              },
              trigger: {
                script: "const r = await ls({}); return { fire: false, state: r.content };",
              },
            };
            for (const rejectedScript of [
              "return {fire:false}",
              "try { await read({}); } catch {} return {fire:false};",
              "const r = await exec({command:'test -f report'}); return {fire: !r.exitCode === 0};",
            ]) {
              await expect(
                add({ ...proposed, trigger: { script: rejectedScript } }),
              ).rejects.toMatchObject({
                details: { mutationAccepted: false },
              });
            }
            expect(effects).not.toHaveBeenCalled();
            const watch = await add(proposed);
            expect((await cron.readJob(watch.id))?.state.triggerState).toBe("report.csv");
          }
          const ordinary = await add({
            ...settings,
            name: "Ordinary script",
            payload: script,
          });
          const condition = await add({
            ...settings,
            name: "Condition",
            payload: { kind: "agentTurn", message: "Unused", toolsAllow: ["probe"] },
            trigger: { script: "await probe({}); return {fire:false};" },
          });
          expect((await cron.readJob(ordinary.id))?.operatorSource?.source.kind).toBe(
            historical ? undefined : "gateway",
          );
          if (transport === "historical-channel") {
            expect(
              (await cron.readJob(ordinary.id))?.toolsAllowProvenance?.channelRequester,
            ).toEqual(channelRequester);
          }
          expect((await cron.readJob(ordinary.id))?.ownerProfileId).toBe(profile.id);
          await cron.run(ordinary.id, "force");
          expect(effects.mock.calls).toEqual([["probe"]]);
          config = {
            ...config,
            gateway: {
              ...config.gateway,
              roles: {
                default: "author",
                definitions: {
                  author: {
                    agents: "*",
                    sessions: { others: "write" },
                    scopes: ["operator.read", "operator.cron"],
                  },
                },
              },
            },
          };
          setRuntimeConfigSnapshot(config);
          const reduced = ui(["operator.read", "operator.cron"]);
          await cron.run(ordinary.id, "force");
          await cron.run(condition.id, "force");
          expect((await cron.readJob(ordinary.id))?.state.lastError).toContain(
            "Your role on this Gateway does not allow it",
          );
          expect((await cron.readJob(condition.id))?.state.lastError).toContain(
            "Your role on this Gateway does not allow it",
          );
          expect(effects.mock.calls).toEqual([["probe"]]);
          if (transport === "historical-channel") {
            const sender = {
              channelId: channelRequester.channel,
              accountId: channelRequester.accountId,
              senderId: channelRequester.senderId,
            };
            const other = ensureProfileForEmail("other-script-admin@example.test");
            setUserProfileRole(other.id, "administrator");
            config = {
              ...config,
              gateway: {
                ...config.gateway,
                roles: {
                  ...config.gateway?.roles,
                  definitions: {
                    ...config.gateway?.roles?.definitions,
                    administrator: {
                      agents: "*",
                      sessions: { others: "write" },
                      scopes: ["operator.admin"],
                    },
                  },
                },
              },
            };
            setRuntimeConfigSnapshot(config);
            unlinkUserChannelIdentity(profile.id, sender);
            for (const reassigned of [false, true]) {
              if (reassigned) {
                linkUserChannelIdentity(other.id, sender);
              }
              await cron.run(ordinary.id, "force");
              await cron.run(condition.id, "force");
              for (const id of [ordinary.id, condition.id]) {
                expect((await cron.readJob(id))?.state.lastError).toContain(
                  "The access of the person who started it has ended",
                );
              }
              expect(effects.mock.calls).toEqual([["probe"]]);
            }
            unlinkUserChannelIdentity(other.id, sender);
            linkUserChannelIdentity(profile.id, sender);
          }
          await expect(
            rpc(reduced, "cron.update", {
              id: ordinary.id,
              patch: { schedule: { kind: "every", everyMs: 7_200_000 } },
            }),
          ).rejects.toThrow(/missing scope: operator.admin/);
          await expect(
            rpc(reduced, "cron.update", {
              id: ordinary.id,
              patch: { payload: { ...script, script: "await probe({}); return {changed:true};" } },
            }),
          ).rejects.toThrow(/missing scope: operator.admin/);
          await expect(
            rpc(reduced, "cron.update", {
              id: condition.id,
              patch: { trigger: { script: "await probe({}); return {fire:true};" } },
            }),
          ).rejects.toThrow(/missing scope: operator.admin/);
          config = {
            ...config,
            gateway: {
              ...config.gateway,
              roles: {
                ...config.gateway?.roles,
                definitions: {
                  ...config.gateway?.roles?.definitions,
                  author: {
                    agents: "*",
                    sessions: { others: "write" },
                    scopes: ["operator.read", "operator.write"],
                  },
                },
              },
            },
          };
          setRuntimeConfigSnapshot(config);
          const writer = ui(["operator.read", "operator.write"]);
          await rpc(writer, "cron.update", {
            id: ordinary.id,
            patch: { schedule: { kind: "every", everyMs: 7_200_000 } },
          });
          await rpc(writer, "cron.update", {
            id: ordinary.id,
            patch: {
              payload: {
                kind: "script",
                script: "await sessions_history({}); return {};",
                toolsAllow: ["sessions_history"],
              },
            },
          });
          await cron.run(ordinary.id, "force");
          expect((await cron.readJob(ordinary.id))?.state.lastRunStatus).toBe("ok");
          expect(effects.mock.calls).toEqual([["probe"], ["sessions_history"]]);
        } finally {
          cron.stop();
          await scheduler.stop();
          await resources.close();
          clearRuntimeConfigSnapshot();
        }
      },
    );
  },
);
