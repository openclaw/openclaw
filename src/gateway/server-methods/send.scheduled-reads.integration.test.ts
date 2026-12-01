import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withTestTimeout } from "../../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import type { ScheduledToolPolicyContext } from "../../agents/scheduled-tool-policy.js";
import { createMessageToolAsync } from "../../agents/tools/message-tool-execution.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  admitScheduledOccurrence,
  resolveCronJobToolPolicyContext,
} from "../../cron/execution-context-admission.js";
import { createTestCronOperatorSource } from "../../cron/execution-context.test-support.js";
import { resolveCronDeliveryContext } from "../../cron/isolated-agent/run-delivery-trace.js";
import { prepareCronRunAdmission } from "../../cron/run-admission.js";
import type { CronStoredJob } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import { linkUserChannelIdentity } from "../../state/user-channel-identities.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import {
  mintMessageActionTurnCapability,
  resolveMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../message-action-turn-capability.js";
import { decideTurnGrant } from "../operator-admission.js";
import {
  createAgentRuntimeGatewayClientForTests,
  createDeferredJsonResponse,
  createDiscordHttpFixture,
} from "./send.test-helpers.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandler,
  RespondFn,
} from "./types.js";

const guildId = "100000000000000001";
const channelId = "100000000000000002";
const messageId = "100000000000000003";
const pinWritePath = `/api/v10/channels/${channelId}/messages/pins/${messageId}`;
const sessionKey = "agent:main:cron:scheduled-reads:run:fixture";
const sessionId = "scheduled-reads-session";
const creatorAuthorization = "Bot synthetic-creator-provider-fixture";
let discordPlugin: ChannelPlugin;
let messageActionHandler: GatewayRequestHandler;

beforeAll(async () => {
  const { sendHandlers } = await import("./send.js");
  messageActionHandler = expectDefined(
    sendHandlers["message.action"],
    "registered Gateway message.action handler",
  );
  ({ discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
    pluginId: "discord",
    artifactBasename: "api.js",
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetPluginRuntimeStateForTest();
});

function discordMessages(content: string) {
  return [{ id: messageId, channel_id: channelId, content }];
}

function accountPolicy(
  channel = "discord",
): Extract<ScheduledToolPolicyContext, { mode: "account" }> {
  return {
    version: 1,
    mode: "account",
    ownerSessionKey: `agent:main:${channel}:channel:creator`,
    ownerAccountId: "creator",
    ownerOrigin: { kind: "external", channel },
  };
}

async function createFixture(state: OpenClawTestState) {
  let cfg: OpenClawConfig = {
    agents: { defaults: { workspace: state.workspaceDir } },
    channels: {
      discord: {
        enabled: true,
        defaultAccount: "creator",
        accounts: {
          creator: { token: "synthetic-creator-provider-fixture" },
          other: { token: "synthetic-other-provider-fixture" },
        },
        groupPolicy: "allowlist",
        guilds: { [guildId]: { channels: { [channelId]: { enabled: true } } } },
      },
    },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg, cfg);
  const owner = createTestPluginRegistry();
  const record = createPluginRecord({
    id: "discord",
    origin: "global",
    trustedOfficialInstall: true,
  });
  owner.registry.plugins.push(record);
  owner.createApi(record, { config: cfg, registrationMode: "full" }).registerChannel({
    plugin: { ...discordPlugin, status: undefined },
  });
  setActivePluginRegistry(owner.registry);

  let sequence = 0;
  const providerRead = vi.fn<() => Promise<Response>>(async () =>
    Response.json(discordMessages(`fresh-${++sequence}`)),
  );
  const { httpRequests, unexpectedRequests } = createDiscordHttpFixture({
    channelId,
    guildId,
    handle: async ({ method, path }) => {
      if (method === "GET" && path === `/api/v10/channels/${channelId}/messages`) {
        return providerRead();
      }
      if (method === "PUT" && path === pinWritePath) {
        return new Response(null, { status: 204 });
      }
      return undefined;
    },
  });

  const operationalRunInstance = createOperationalRunInstanceRef("scheduled-reads-run");
  const delegatedAuthority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  // Only the independently covered cron lifetime owner is controlled by this fixture.
  const permission = new AbortController();
  const tokens: string[] = [];
  const identity = { agentId: "main", runId: operationalRunInstance.runId, sessionKey, sessionId };
  const createClient = (policy: ScheduledToolPolicyContext): GatewayClient => {
    const token = mintMessageActionTurnCapability({
      ...identity,
      scheduled: { policy, assertCurrent: () => permission.signal.throwIfAborted() },
    });
    tokens.push(token);
    const messageActionContext = expectDefined(
      resolveMessageActionTurnCapability({ ...identity, token }),
      "host-minted message action context",
    );
    return createAgentRuntimeGatewayClientForTests({
      kind: "agentRuntime",
      agentId: "main",
      sessionKey,
      operationalRunInstance,
      delegatedAuthority: { kind: "local", ...delegatedAuthority },
      messageActionContext: { ...messageActionContext, turnCapability: token },
    });
  };
  const client = createClient(accountPolicy());
  const context = {
    getRuntimeConfig: () => cfg,
    dedupe: new Map(),
    validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
  } as GatewayRequestContext;
  const invokeAction = async (
    action: "read" | "pin",
    options: {
      idempotencyKey: string;
      accountId?: string;
      paramsAccountId?: string;
      targetChannelId?: string;
      channel?: string;
      client?: GatewayClient;
    },
  ): Promise<Parameters<RespondFn>> => {
    const respond = vi.fn<RespondFn>();
    await messageActionHandler({
      req: { type: "req", id: `scheduled-${action}`, method: "message.action" },
      params: {
        channel: options.channel ?? "discord",
        action,
        params: {
          channelId: options.targetChannelId ?? channelId,
          ...(action === "read" ? { limit: 1 } : { messageId }),
          ...(options.paramsAccountId ? { accountId: options.paramsAccountId } : {}),
        },
        ...(options.accountId ? { accountId: options.accountId } : {}),
        sessionKey,
        sessionId,
        idempotencyKey: options.idempotencyKey,
      },
      context,
      client: options.client ?? client,
      isWebchatConnect: () => false,
      respond,
    });
    expect(respond).toHaveBeenCalledOnce();
    return expectDefined(respond.mock.calls[0], "Gateway message action response");
  };
  return {
    providerRead,
    get httpRequests() {
      return httpRequests.map(({ method, path, headers }) => ({
        method,
        path,
        authorization: headers.get("authorization"),
      }));
    },
    unexpectedRequests,
    createClient,
    async withDashboardWatch(runRead: (client: GatewayClient) => Promise<void>) {
      const profile = ensureProfileForEmail("watch-owner@example.test");
      const senderId = "100000000000000004";
      linkUserChannelIdentity(profile.id, { channelId: "discord", accountId: "creator", senderId });
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      // Announcement routing uses the first agent binding, not the peer-specific binding.
      cfg = {
        ...cfg,
        commands: { ownerAllowFrom: [`discord:${senderId}`] },
        bindings: [
          {
            agentId: "main",
            match: {
              channel: "discord",
              accountId: "creator",
              peer: { kind: "channel", id: "100000000000000009" },
            },
          },
          {
            agentId: "main",
            match: {
              channel: "discord",
              accountId: "other",
              peer: { kind: "channel", id: channelId },
            },
          },
        ],
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg, cfg);
      const parent = "agent:main:dashboard:watch";
      const tools = ["message"];
      const priorSource = createTestCronOperatorSource(parent);
      const job: CronStoredJob = {
        id: "watch",
        name: "Watch a Discord channel",
        enabled: true,
        createdAtMs: 1,
        updatedAtMs: 1,
        schedule: { kind: "every", everyMs: 28_800_000 },
        wakeMode: "now",
        sessionTarget: `session:${sessionKey}`,
        owner: { sessionKey: parent, agentId: "main", accountId: "default" },
        ownerProfileId: profile.id,
        operatorSource: {
          executionRevision: priorSource.executionRevision,
          source: {
            version: 1,
            kind: "gateway",
            agentId: "main",
            sourceRunId: priorSource.source.sourceRunId,
            snapshot: { ...priorSource.source.snapshot, profileId: profile.id },
          },
        },
        payload: { kind: "agentTurn", message: "Read this thread", toolsAllow: tools },
        delivery: { mode: "announce", channel: "discord", to: `channel:${channelId}` },
        state: {},
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: parent,
          ownerAccountId: "default",
        },
        toolsAllowProvenance: {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: { kind: "local" },
        },
      };
      // Use the already loaded installed plugin: discovery is stable, not proof of authorization.
      const discord = {
        id: "discord",
        reconcilesUnknownSend: false,
        actions: discordPlugin.actions,
      };
      const tool = await createMessageToolAsync({
        config: {
          ...cfg,
          channels: {
            discord: {
              ...cfg.channels?.discord,
              accounts: { ...cfg.channels?.discord?.accounts, default: { enabled: false } },
            },
          },
        },
        agentId: "main",
        agentSessionKey: sessionKey,
        scheduledToolPolicy: resolveCronJobToolPolicyContext(job, tools),
        preparedMessageToolCatalog: {
          version: 1,
          channels: [discord],
          getChannel: (id) => (id === "discord" ? discord : undefined),
        },
      });
      expect(tool.parameters).toHaveProperty(
        "properties.action.enum",
        expect.arrayContaining(["read"]),
      );
      expect(tool.parameters).not.toHaveProperty(
        "properties.action.enum",
        expect.arrayContaining(["delete"]),
      );
      const occurrence = await admitScheduledOccurrence({
        job,
        cfg,
        agentId: "main",
        trigger: "cron",
      });
      const run = { ...identity, runId: "dashboard-watch-run" };
      const announcement = (await resolveCronDeliveryContext({ cfg, agentId: "main", job }))
        .sourceDelivery.target;
      expect(announcement).toMatchObject({
        channel: "discord",
        to: `channel:${channelId}`,
        accountId: "creator",
      });
      const mint = () =>
        occurrence.mint({
          ...run,
          cfg,
          runSessionKey: sessionKey,
          toolsAllow: tools,
          announcement,
          operatorAuthority: job.operatorSource
            ? {
                profileId: profile.id,
                canonicalIdentity: { profileId: profile.id },
                scopes: ["operator.admin"],
                grant: decideTurnGrant(["operator.admin"]),
              }
            : undefined,
        });
      try {
        // Reload a previously saved dashboard job: no new profile marker, no explicit delivery account.
        const minted = await mint();
        const admission = prepareCronRunAdmission({
          ...run,
          cfg,
          jobId: job.id,
          toolsAllow: tools,
          scheduledToolPolicy: resolveCronJobToolPolicyContext(job, tools),
          scheduledExecution: minted,
          deliveryAttemptFence: {
            beforeAttempt: async () => {},
            assertCurrent: () => permission.signal.throwIfAborted(),
          },
        });
        try {
          const active = await admission.preparedRunAdmission.admit("embedded");
          const delegated = claimAgentRunDelegatedAuthority(active.operationalRunInstance);
          try {
            const token = expectDefined(
              admission.messageActionTurnCapability,
              "cron read capability",
            );
            const messageActionContext = expectDefined(
              resolveMessageActionTurnCapability({ ...run, token }),
              "admitted run",
            );
            await runRead(
              createAgentRuntimeGatewayClientForTests({
                kind: "agentRuntime",
                agentId: "main",
                sessionKey,
                operationalRunInstance: active.operationalRunInstance,
                delegatedAuthority: { kind: "local", ...delegated },
                messageActionContext: { ...messageActionContext, turnCapability: token },
              }),
            );
          } finally {
            releaseAgentRunDelegatedAuthority(delegated);
          }
        } finally {
          admission.close();
        }
        // The same saved row can be confirmed from Team without borrowing a different editor's profile.
        delete job.operatorSource;
        job.updatedAtMs = 2;
        job.toolsAllowProvenance = {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: { kind: "unknown" },
          readOwnerProfileId: profile.id,
        };
        const checkedRoute = async () => {
          const next = await admitScheduledOccurrence({
            job,
            cfg,
            agentId: "main",
            trigger: "cron",
          });
          try {
            const m = await next.mint({
              ...run,
              cfg,
              runSessionKey: sessionKey,
              toolsAllow: tools,
              announcement,
            });
            try {
              return m.readDestination;
            } finally {
              m.release();
            }
          } finally {
            next.release();
          }
        };
        expect(await checkedRoute()).toEqual({
          channel: "discord",
          accountId: "creator",
          channelId,
        });
        cfg = { ...cfg, commands: { ownerAllowFrom: ["discord:100000000000000005"] } };
        expect(await checkedRoute()).toBeUndefined();
        cfg = { ...cfg, commands: { ownerAllowFrom: [`discord:${senderId}`] } };
        job.toolsAllowProvenance.readOwnerProfileId = "other-owner";
        expect(await checkedRoute()).toBeUndefined();
        delete job.toolsAllowProvenance.readOwnerProfileId;
        expect(await checkedRoute()).toBeUndefined();
      } finally {
        occurrence.release();
      }
    },
    localClient: () =>
      createClient({ ...accountPolicy(), ownerOrigin: { kind: "local" as const } }),
    revoke: () => permission.abort(new Error("scheduled message permission revoked")),
    setDefaultAccount: async (accountId: string) => {
      cfg = {
        ...cfg,
        channels: {
          ...cfg.channels,
          discord: { ...cfg.channels?.discord, defaultAccount: accountId },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg, cfg);
    },
    read: (options: { accountId?: string; client?: GatewayClient } = {}) =>
      invokeAction("read", { ...options, idempotencyKey: "same-scheduled-read" }),
    invokeAction,
    close: () => {
      for (const token of tokens) {
        revokeMessageActionTurnCapability(token);
      }
      releaseAgentRunDelegatedAuthority(delegatedAuthority);
    },
  };
}

async function withFixture(
  run: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
) {
  await withOpenClawTestState(
    { prefix: "gateway-scheduled-reads-", env: { DISCORD_API_URL: undefined } },
    async (state) => {
      const fixture = await createFixture(state);
      try {
        await run(fixture);
        expect(fixture.unexpectedRequests).toEqual([]);
      } finally {
        fixture.close();
      }
    },
  );
}

function expectRead(response: Parameters<RespondFn>, content: string) {
  expectSuccess(response, { channelId, messages: [{ content }] });
}

function expectSuccess(response: Parameters<RespondFn>, payload = {}) {
  expect(response.slice(0, 3)).toMatchObject([true, { ok: true, ...payload }, undefined]);
}

function expectDenied(response: Parameters<RespondFn>, reason: string) {
  expect(response[0]).toBe(false);
  expect(response[1]).toBeUndefined();
  expect(response[2]?.message).toContain(reason);
}

describe("Gateway scheduled message actions through an installed Discord plugin", () => {
  it("fetches fresh same-key results and rejects a repeat after permission revocation", async () =>
    await withFixture(async (fixture) => {
      const client = fixture.localClient();
      expectRead(await fixture.read({ client }), "fresh-1");
      expectRead(await fixture.read({ client }), "fresh-2");
      const requestsBeforeRevocation = fixture.httpRequests.length;
      fixture.revoke();
      expectDenied(
        await fixture.read({ client }),
        "The message turn has ended. Start a new turn to retry.",
      );
      expect(fixture.httpRequests).toHaveLength(requestsBeforeRevocation);
    }));

  it("rejects a concurrent same-key read without joining a response accepted before revocation", async () =>
    await withFixture(async (fixture) => {
      const client = fixture.localClient();
      const deferred = createDeferredJsonResponse(discordMessages("late-data"));
      fixture.providerRead.mockImplementationOnce(deferred.respond);
      const first = fixture.read({ client });
      let repeated: ReturnType<typeof fixture.read> | undefined;
      try {
        await withTestTimeout(
          Promise.race([deferred.accepted.promise, first]),
          5000,
          "Discord read did not reach the provider",
        );
        const requestsBeforeRevocation = fixture.httpRequests.length;
        fixture.revoke();
        repeated = fixture.read({ client });
        expectDenied(
          await withTestTimeout(
            repeated,
            5000,
            "Revoked same-key read joined the pending provider response",
          ),
          "The message turn has ended. Start a new turn to retry.",
        );
        expect(fixture.httpRequests).toHaveLength(requestsBeforeRevocation);
        deferred.release.resolve();
        expectDenied(await first, "The message turn has ended. Start a new turn to retry.");
        expect(fixture.providerRead).toHaveBeenCalledOnce();
      } finally {
        deferred.release.resolve();
        await Promise.allSettled([first, repeated]);
      }
    }));

  it("reads the authorized Discord destination of a dashboard watch without changing its creator account", async () =>
    await withFixture(async (fixture) => {
      await fixture.withDashboardWatch(async (client) => {
        expectRead(await fixture.read({ client }), "fresh-1");
        expectRead(await fixture.read({ client, accountId: "creator" }), "fresh-2");
        expectRead(
          await fixture.invokeAction("read", {
            client,
            channel: " Discord ",
            idempotencyKey: "normalized-read",
          }),
          "fresh-3",
        );
        expect(
          fixture.httpRequests.every((request) => request.authorization === creatorAuthorization),
        ).toBe(true);
        const providerReads = fixture.httpRequests.length;
        expectDenied(await fixture.read({ client, accountId: "other" }), "another creator account");
        expectDenied(
          await fixture.invokeAction("read", {
            client,
            accountId: "creator",
            targetChannelId: "100000000000000009",
            idempotencyKey: "elsewhere",
          }),
          "another creator account",
        );
        expectDenied(
          await fixture.invokeAction("pin", {
            client,
            accountId: "creator",
            idempotencyKey: "dashboard-read-only",
          }),
          "another creator account",
        );
        expect(fixture.httpRequests).toHaveLength(providerReads);
      });
    }));

  it.each([
    ["read", "account"],
    ["read", "provider"],
    ["read", "unknown origin"],
    ["read", "missing origin"],
    ["pin", "account"],
    ["pin", "params.accountId"],
  ] as const)(
    "rejects %s with a mismatched creator %s",
    async (action, mismatch) =>
      await withFixture(async (fixture) => {
        if (action === "read") {
          expectRead(await fixture.read(), "fresh-1");
        } else {
          await fixture.setDefaultAccount("other");
        }
        const requestsBeforeMismatch = fixture.httpRequests.length;
        const policy = accountPolicy(mismatch === "provider" ? "slack" : "discord");
        if (mismatch === "unknown origin") {
          policy.ownerOrigin = { kind: "unknown" };
        } else if (mismatch === "missing origin") {
          delete policy.ownerOrigin;
        }
        const response =
          action === "read"
            ? await fixture.read(
                mismatch === "account"
                  ? { accountId: "other" }
                  : { client: fixture.createClient(policy) },
              )
            : await fixture.invokeAction("pin", {
                idempotencyKey: `scheduled-pin-explicit-${mismatch}`,
                accountId: mismatch === "account" ? "other" : undefined,
                paramsAccountId: mismatch === "params.accountId" ? "other" : undefined,
              });
        expectDenied(
          response,
          action === "pin" || mismatch === "account"
            ? "another creator account"
            : "matching recorded creator origin",
        );
        expect(fixture.httpRequests).toHaveLength(requestsBeforeMismatch);
      }),
  );

  it.each(["read", "pin"] as const)(
    "keeps omitted-account %s on the creator when the provider default changes",
    async (action) =>
      await withFixture(async (fixture) => {
        for (const expectedMutationCount of [1, 2]) {
          if (expectedMutationCount === 2) {
            await fixture.setDefaultAccount("other");
          }
          if (action === "read") {
            expectRead(await fixture.read(), `fresh-${expectedMutationCount}`);
            continue;
          }
          // A fresh key forces account selection instead of replaying the first write.
          const response = await fixture.invokeAction("pin", {
            idempotencyKey: `scheduled-pin-${expectedMutationCount}-default-change`,
          });
          expectSuccess(response);
          const mutations = fixture.httpRequests.filter((request) => request.method !== "GET");
          expect(mutations).toHaveLength(expectedMutationCount);
          expect(mutations.at(-1)).toMatchObject({
            method: "PUT",
            path: pinWritePath,
            authorization: creatorAuthorization,
          });
        }
        expect(
          fixture.httpRequests.every(({ authorization }) => authorization === creatorAuthorization),
        ).toBe(true);
      }),
  );

  it("keeps same-key pins separate for different saved accounts", async () =>
    await withFixture(async (fixture) => {
      const otherClient = fixture.createClient({
        ...accountPolicy(),
        ownerAccountId: "other",
      });
      const idempotencyKey = "same-scheduled-pin";

      for (const client of [undefined, otherClient]) {
        const response = await fixture.invokeAction("pin", { idempotencyKey, client });
        expectSuccess(response);
      }

      expect(fixture.httpRequests.filter((request) => request.method !== "GET")).toEqual(
        ["creator", "other"].map((account) => ({
          method: "PUT",
          path: pinWritePath,
          authorization: `Bot synthetic-${account}-provider-fixture`,
        })),
      );
    }));
});
