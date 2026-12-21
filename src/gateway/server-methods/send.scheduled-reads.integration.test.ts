import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withTestTimeout } from "../../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import type { ScheduledToolPolicyContext } from "../../agents/scheduled-tool-policy.js";
import { resolveMessageToolScheduledAccountScope } from "../../agents/tools/message-tool-discovery.js";
import { createMessageToolAsync } from "../../agents/tools/message-tool-execution.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { bindDashboardDiscordRead } from "../../cron/discord-read-account.js";
import {
  admitScheduledOccurrence,
  resolveCronJobToolPolicyContext,
} from "../../cron/execution-context-admission.js";
import { prepareCronRunAdmission } from "../../cron/run-admission.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import type { CronStoredJob } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { runMessageAction } from "../../infra/outbound/message-action-runner.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import {
  mintCronCreatorAuthorityGrant,
  resolveCronCreatorAuthorityGrantProvenance,
  revokeCronCreatorAuthorityRunScope,
} from "../cron-creator-authority-grant.js";
import {
  mintMessageActionTurnCapability,
  resolveMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../message-action-turn-capability.js";
import { decideTurnGrant } from "../operator-admission.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { createGatewayChatCronCreatorAuthority } from "./cron-creator-authority-admission.js";
import { resolveAgentRuntimeMessageActionAuthorization } from "./message-action-context.js";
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

function cliWatchOrigin(resolvedSessionKey: string, participant = false) {
  const scopes = ["operator.admin"];
  const grant = decideTurnGrant(scopes);
  const profileId = "operator";
  const scope = expectDefined(
    createGatewayChatCronCreatorAuthority({
      runId: "cli-watch",
      resolvedSessionKey,
      client: {
        connect: gatewayConnect(scopes, { id: "cli", mode: "cli" }),
        internal: { authenticatedOperator: true },
      },
      operatorAuthority: {
        ...(participant &&
          createParticipationTestAuthority(
            {
              kind: "send",
              profileId,
              sessionKey: resolvedSessionKey,
              tools: ["automations"],
            },
            scopes,
          )),
        profileId,
        canonicalIdentity: { profileId },
        scopes,
        grant,
        clientId: "cli",
        device: { deviceId: "paired", key: "a".repeat(64) },
      },
      grant,
      hasExplicitOrigin: false,
      hasRestoredCronContinuation: false,
      isIncognito: false,
      isSystemGenerated: false,
      turnKind: "main",
      isDirectExternalUser: true,
    }),
    "CLI creator",
  );
  try {
    const token = mintCronCreatorAuthorityGrant(
      scope,
      undefined,
      undefined,
      undefined,
      "requester",
    );
    return (
      resolveCronCreatorAuthorityGrantProvenance(token, scope.runId)?.callerOrigin ?? {
        kind: "unknown" as const,
      }
    );
  } finally {
    revokeCronCreatorAuthorityRunScope(scope);
  }
}

async function createFixture(state: OpenClawTestState, origin: "global" | "bundled") {
  let cfg: OpenClawConfig = {
    agents: { defaults: { workspace: state.workspaceDir } },
    channels: {
      discord: {
        enabled: true,
        defaultAccount: "creator",
        accounts: {
          default: { enabled: false },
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
    origin,
    trustedOfficialInstall: origin === "global",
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
  const permission = new AbortController();
  const tokens: string[] = [];
  const identity = { agentId: "main", runId: operationalRunInstance.runId, sessionKey, sessionId };
  const clientFor = (
    grant: Pick<
      Parameters<typeof mintMessageActionTurnCapability>[0],
      "scheduled" | "channelReadSource"
    >,
  ): GatewayClient => {
    const token = mintMessageActionTurnCapability({ ...identity, ...grant });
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
      messageActionContext: {
        ...messageActionContext,
        expiresAtMs: Date.now() + 60_000,
        turnCapability: token,
      },
    });
  };
  const createClient = (policy: ScheduledToolPolicyContext) =>
    clientFor({ scheduled: { policy, assertCurrent: () => permission.signal.throwIfAborted() } });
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
      client?: GatewayClient;
    },
  ): Promise<Parameters<RespondFn>> => {
    const respond = vi.fn<RespondFn>();
    await messageActionHandler({
      req: { type: "req", id: `scheduled-${action}`, method: "message.action" },
      params: {
        channel: "discord",
        action,
        params: {
          channelId,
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
    readCurrentRoom: (requester: GatewayClient) =>
      runMessageAction({
        cfg,
        action: "read",
        params: {},
        conversationReadOrigin: "delegated",
        messageActionAuthorization: resolveAgentRuntimeMessageActionAuthorization(requester),
      }),
    voiceClient: (conversationId = "speaking-room") =>
      clientFor({
        channelReadSource: {
          requesterAccountId: "creator",
          requesterSenderId: "speaker",
          toolContext: { currentChannelProvider: "discord", currentChannelId: conversationId },
        },
      }),
    async withWatch(
      kind: "local" | "control-ui" | "cli",
      run: (client: GatewayClient) => Promise<void>,
    ) {
      const parent = "agent:main:dashboard:control-ui";
      const tools = ["message"];
      const old = kind === "local";
      cfg = {
        ...cfg,
        bindings: [
          { agentId: "main", match: { channel: "discord", accountId: old ? "*" : "creator" } },
        ],
        channels: {
          discord: { ...cfg.channels?.discord, defaultAccount: old ? "creator" : "other" },
        },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg, cfg);
      const saved: CronStoredJob = {
        id: "watch",
        name: "read a channel",
        agentId: "main",
        sessionKey: parent,
        owner: { agentId: "main", sessionKey: parent, accountId: "default" },
        enabled: true,
        createdAtMs: 1,
        updatedAtMs: 1,
        schedule: { kind: "every", everyMs: 28_800_000 },
        sessionTarget: `session:${sessionKey}`,
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Read the configured channel", toolsAllow: tools },
        delivery: {
          mode: "announce",
          channel: "discord",
          to: "channel:100000000000000008",
          accountId: "other",
        },
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: parent,
          ownerAccountId: "default",
        },
        toolsAllowProvenance: {
          version: 1,
          source: "final-executable-surface",
          callerOrigin: kind === "cli" ? cliWatchOrigin(parent) : { kind },
        },
        state: {},
      };
      const path = state.statePath("cron", "watch.json");
      await saveCronStore(path, { version: 1, jobs: [saved] });
      const job = expectDefined((await loadCronStore(path)).jobs[0], "stored watch");
      const policy = resolveCronJobToolPolicyContext(job, tools);
      expect(resolveMessageToolScheduledAccountScope(policy)?.discoverDiscordRead).toBe(true);
      const discord = {
        id: "discord",
        reconcilesUnknownSend: false,
        actions: discordPlugin.actions,
      };
      const tool = await createMessageToolAsync({
        config: cfg,
        agentId: "main",
        agentSessionKey: sessionKey,
        scheduledToolPolicy: policy,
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
      const turn = { ...identity, runId: "saved-control-ui-watch" };
      const occurrence = await admitScheduledOccurrence({
        cfg,
        agentId: "main",
        job,
        trigger: "cron",
      });
      try {
        const admission = prepareCronRunAdmission({
          ...turn,
          cfg,
          jobId: job.id,
          toolsAllow: tools,
          scheduledToolPolicy: policy,
          scheduledExecution: await occurrence.mint({
            ...turn,
            cfg,
            runSessionKey: sessionKey,
            toolsAllow: tools,
          }),
          deliveryAttemptFence: {
            beforeAttempt: async () => {},
            assertCurrent: () => permission.signal.throwIfAborted(),
          },
        });
        try {
          const active = (await admission.preparedRunAdmission.admit("embedded"))
            .operationalRunInstance;
          const runAuthority = claimAgentRunDelegatedAuthority(active);
          try {
            const token = expectDefined(admission.messageActionTurnCapability, "admitted watch");
            const messageContext = expectDefined(
              resolveMessageActionTurnCapability({ ...turn, token }),
              "watch capability",
            );
            await run(
              createAgentRuntimeGatewayClientForTests({
                kind: "agentRuntime",
                agentId: "main",
                sessionKey,
                operationalRunInstance: active,
                delegatedAuthority: { kind: "local", ...runAuthority },
                messageActionContext: {
                  ...messageContext,
                  expiresAtMs: Date.now() + 60_000,
                  turnCapability: token,
                },
              }),
            );
          } finally {
            releaseAgentRunDelegatedAuthority(runAuthority);
          }
        } finally {
          admission.close();
        }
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
  origin: "global" | "bundled" = "global",
) {
  await withOpenClawTestState(
    { prefix: "gateway-scheduled-reads-", env: { DISCORD_API_URL: undefined } },
    async (state) => {
      const fixture = await createFixture(state, origin);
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
  it.each(["global", "bundled"] as const)(
    "fetches each %s Discord voice read on its admitted account",
    async (origin) =>
      withFixture(async (fixture) => {
        const client = fixture.voiceClient();
        await fixture.setDefaultAccount("other");
        const request = { client };
        expectRead(await fixture.read(request), "fresh-1");
        expectRead(await fixture.read(request), "fresh-2");
        expect(fixture.httpRequests.at(-1)?.authorization).toBe(creatorAuthorization);
        expect(
          (await fixture.readCurrentRoom(fixture.voiceClient(channelId))).payload,
        ).toMatchObject({
          channelId,
          messages: [{ content: "fresh-3" }],
        });
        expectDenied(
          await fixture.read({ client, accountId: "other" }),
          "Explicit account does not match the trusted current account.",
        );
      }, origin),
  );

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

  it("keeps external, participant and non-dashboard watches on the owning account", () => {
    const dashboard = "agent:main:dashboard:watch";
    const main = "agent:main:main";
    const policy = { ...accountPolicy(), ownerAccountId: "default", ownerSessionKey: dashboard };
    for (const watch of [
      policy,
      { ...policy, ownerOrigin: cliWatchOrigin(dashboard, true) },
      { ...policy, ownerSessionKey: main, ownerOrigin: cliWatchOrigin(main) },
    ]) {
      expect(bindDashboardDiscordRead({}, "main", watch)).toBeUndefined();
      expect(resolveMessageToolScheduledAccountScope(watch)?.discoverDiscordRead).toBeUndefined();
    }
  });

  it.each(["local", "control-ui", "cli"] as const)(
    "reads through the scheduled agent's Discord bot for a %s watch",
    async (origin) =>
      await withFixture(async (fixture) => {
        await fixture.withWatch(origin, async (client) => {
          expectRead(await fixture.read({ client }), "fresh-1");
          expectRead(await fixture.read({ client, accountId: "creator" }), "fresh-2");
          expect(
            fixture.httpRequests.every(
              ({ authorization }) => authorization === creatorAuthorization,
            ),
          ).toBe(true);
          const before = fixture.httpRequests.length;
          expectDenied(
            await fixture.read({ client, accountId: "other" }),
            "another creator account",
          );
          expectDenied(
            await fixture.invokeAction("pin", {
              client,
              accountId: "creator",
              idempotencyKey: "read-only",
            }),
            "another creator account",
          );
          expect(fixture.httpRequests).toHaveLength(before);
        });
      }),
  );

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
