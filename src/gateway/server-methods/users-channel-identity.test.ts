import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { UsersChannelIdentityResult } from "../../../packages/gateway-protocol/src/schema/users.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import * as bundledChannels from "../../channels/plugins/bundled.js";
import { getLoadedChannelPlugin } from "../../channels/plugins/registry.js";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { waitForAbortSignal } from "../../infra/abort-signal.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import {
  changeCanonicalUserChannelIdentity,
  listCanonicalUserChannelIdentities,
} from "../../state/user-channel-identity-operations.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { takeChannelLinkCode } from "../channel-link-codes.js";
import { handleProviderOAuthCallback } from "../provider-browser-auth.js";
import { createRequest, createResponse } from "../server-http.test-harness.js";
import { handleGatewayRequest } from "../server-methods.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";
import { resolveOwnerChannelSenders } from "./users-channel-identity.js";

let state: OpenClawTestState;
let catalog: Awaited<ReturnType<typeof prepareUserProfileCatalog>>;
let clients: Set<GatewayClient>;
let alice: GatewayClient;
let bob: GatewayClient;
let context: GatewayRequestContext;
let config: OpenClawConfig;
let providerCurrent: boolean;
type PreparedIdentityLink = NonNullable<
  Awaited<ReturnType<NonNullable<ChannelPlugin["identityLink"]>["prepare"]>>
>;
const exchange = vi.fn<PreparedIdentityLink["exchange"]>(async () => ({
  senderId: "123456789012345678",
}));
const nonce = "11111111-1111-4111-8111-111111111111";
const cookie = "openclaw-channel-link-" + nonce + "=" + nonce;
const owner = (client: GatewayClient) => client.authenticatedUserProfile!.profileId;
async function rpc(
  client: GatewayClient,
  params: Record<string, unknown>,
  method = "users.channelIdentity",
) {
  const respond = vi.fn();
  await handleGatewayRequest({
    req: { type: "req", id: "test", method, params },
    client,
    context,
    respond,
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0]!;
}
async function start(client = alice) {
  const reply = await rpc(client, {
    action: "start",
    channelId: "discord",
    accountId: "default",
    browserNonce: nonce,
  });
  expect(reply[0]).toBe(true);
  return reply[1] as UsersChannelIdentityResult;
}
function callback(flow: UsersChannelIdentityResult, cookies?: string) {
  const url = new URL(flow.authorizationUrl!);
  const res = createResponse();
  handleProviderOAuthCallback(
    createRequest({
      path: "/oauth/provider/callback?state=" + url.searchParams.get("state") + "&code=test-code",
      method: "GET",
      headers: cookies ? { cookie: cookies } : {},
    }),
    res.res,
  );
  return res.res.statusCode;
}
async function terminal(flow: UsersChannelIdentityResult, client = alice) {
  let result: UsersChannelIdentityResult | undefined;
  await vi.waitFor(async () => {
    const reply = await rpc(client, {
      action: "poll",
      channelId: "discord",
      accountId: "default",
      requestId: flow.requestId,
    });
    expect(reply[0]).toBe(true);
    result = reply[1];
    expect(result?.status).not.toBe("pending");
  });
  return result!;
}
beforeEach(async () => {
  resetGatewayWorkAdmission();
  state = await createOpenClawTestState({ scenario: "minimal", applyEnv: true });
  config = {};
  setRuntimeConfigSnapshot(config);
  clients = new Set();
  const user = (email: string): GatewayClient => {
    const profile = ensureProfileForEmail(email);
    const client: GatewayClient = {
      connId: profile.id,
      authenticatedUserId: email,
      authenticatedUserProfile: gatewayProfile(profile.id),
      connect: gatewayConnect(["operator.sessions.write"]),
      browserOrigin: {
        origin: "https://gateway.example",
        requestHost: "gateway.example",
        isLocalClient: false,
      },
    };
    clients.add(client);
    return client;
  };
  alice = user("alice@example.test");
  bob = user("bob@example.test");
  catalog = await prepareUserProfileCatalog();
  providerCurrent = true;
  exchange.mockReset().mockResolvedValue({ senderId: "123456789012345678" });
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({ id: "discord" }),
    identityLink: {
      prepare: async (_cfg, accountId) =>
        accountId === "default"
          ? {
              isCurrent: () => providerCurrent,
              authorizationUrl: ({ state: id, redirectUri }) =>
                "https://discord.example/authorize?" +
                new URLSearchParams({ state: id, redirect_uri: redirectUri }).toString(),
              exchange,
            }
          : undefined,
    },
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
  context = {
    getRuntimeConfig: () => config,
    getClientConnIds: (filter?: (client: GatewayClient) => boolean) =>
      new Set(
        [...clients].filter((client) => !filter || filter(client)).map((client) => client.connId),
      ),
    logGateway: { warn: vi.fn() },
  } as unknown as GatewayRequestContext;
});
afterEach(async () => {
  markGatewayRestartDraining();
  await Promise.resolve();
  catalog.release();
  await state.cleanup();
  clearRuntimeConfigSnapshot();
  resetGatewayWorkAdmission();
  vi.unstubAllEnvs();
});

async function linkDiscordAccount(signal: AbortSignal) {
  const completed = createDeferred();
  const exchangeIdentity = exchange.getMockImplementation()!;
  exchange.mockImplementationOnce(async (params) => {
    completed.resolve(waitForAbortSignal(params.signal));
    return exchangeIdentity(params);
  });
  const flow = await start();
  expect(callback(flow, cookie)).toBe(200);
  await withinTest(completed.promise, signal);
  expect((await terminal(flow)).status).toBe("linked");
}

it("shows only explicitly scoped owner senders without a personal link", async () => {
  const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
    pluginId: "discord",
    artifactBasename: "api.js",
  });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
  );
  const identity = { channelId: "discord", accountId: "default", senderId: "123" };
  config.commands = {
    ownerAllowFrom: [
      "*",
      "456",
      "discord:*",
      "account:discord:other:789",
      "account:discord:default:user:123",
      `discord:${"1".repeat(513)}`,
    ],
  };
  const resolve = (scope: string) =>
    resolveOwnerChannelSenders(config, "gateway-owner", {
      ...alice,
      connect: gatewayConnect([scope]),
    });
  await expect(resolve("operator.read")).resolves.toBeUndefined();
  await expect(resolve("operator.admin")).resolves.toContainEqual(identity);
  await changeCanonicalUserChannelIdentity("link", owner(alice), identity);
  await expect(resolve("operator.admin")).resolves.toEqual([]);
});

it("admits Discord messages by current role after browser linking without granting commands or permanent pairing", async ({
  signal,
}) => {
  const senderId = "123456789012345678";
  const message = ingressMessage("discord", "agent:main:discord:dm:alice", senderId);
  const { ingress } = createHostIngressFixture("discord", {}, { getRuntimeConfig: () => config });
  const input = ingressInput(message, {
    identity: { key: "discordUserId", kind: "stable-id", authentication: "verified" },
    subject: { stableId: senderId, aliases: { participantKind: "user" } },
    dmPolicy: "pairing",
    allowFrom: [],
    command: { hasControlCommand: false },
    event: { kind: "message", authMode: "inbound", mayPair: true },
  });
  const check = (changes: Partial<typeof input> = {}) =>
    ingress.resolveStable({ ...input, ...changes });
  const policy = (roles: string[], currentRole = "maintainer"): OpenClawConfig => ({
    channels: { discord: { accounts: { Default: { dmAllowRoles: roles } } } },
    gateway: {
      roles: {
        default: currentRole,
        definitions: {
          member: {
            agents: "*",
            sessions: { others: "view" },
            scopes: ["operator.sessions.write"],
          },
          maintainer: {
            agents: "*",
            sessions: { others: "view" },
            scopes: ["operator.sessions.write"],
          },
        },
      },
    },
  });
  config = policy(["maintainer"]);
  expect((await check()).senderAccess.decision).toBe("pairing");
  config = {};
  await linkDiscordAccount(signal);
  expect((await check()).senderAccess.decision).toBe("pairing");
  config = policy(["maintainer"]);
  const allowed = await check();
  expect(allowed.senderAccess.allowed).toBe(true);
  expect((await check({ dmPolicy: "allowlist" })).senderAccess.allowed).toBe(true);
  expect(
    (await check({ subject: { stableId: senderId, aliases: { participantKind: "bot" } } }))
      .senderAccess.allowed,
  ).toBe(false);
  expect((await rpc(alice, { action: "status", channelId: "discord" }))[1]).toMatchObject({
    accounts: [expect.objectContaining({ roleDmAccess: true })],
  });
  expect(allowed.commandAccess.authorized).toBe(false);
  expect((await check({ accountId: "other" })).senderAccess.allowed).toBe(false);
  expect((await check({ dmPolicy: "disabled" })).senderAccess.allowed).toBe(false);
  expect(
    (await check({ event: { ...input.event, kind: "native-command" } })).senderAccess.allowed,
  ).toBe(false);
  expect(
    (await check({ subject: { ...input.subject, authentication: { discordUserId: "asserted" } } }))
      .senderAccess.allowed,
  ).toBe(false);
  config = policy(["maintainer"], "member");
  expect((await check()).senderAccess.decision).toBe("pairing");
  expect((await check({ allowFrom: [senderId] })).senderAccess.allowed).toBe(true);
  config = {};
  expect(
    (await rpc(alice, { action: "disconnect", channelId: "discord", accountId: "default" }))[0],
  ).toBe(true);
  config = policy(["maintainer"]);
  expect((await check()).senderAccess.decision).toBe("pairing");
});

async function mockStatusLinks() {
  const operations = await import("../../state/user-channel-identity-operations.js");
  const list = vi.spyOn(operations, "listCanonicalUserChannelIdentities");
  onTestFinished(() => list.mockRestore());
  return list;
}

it("orders configured accounts first and isolates senders by account and owner", async () => {
  config = { channels: { discord: { token: "fixture" } } };
  setRuntimeConfigSnapshot(config);
  const plugin = getLoadedChannelPlugin("discord")!;
  const prepare = vi.spyOn(plugin.identityLink!, "prepare");
  onTestFinished(() => prepare.mockRestore());
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "discord",
        source: "test",
        plugin: {
          ...plugin,
          messaging: {
            resolveDirectTarget: ({ senderId }: { senderId: string }) => ({
              kind: "unreachable",
              reason: `dm-${senderId}`,
            }),
          },
        },
      },
    ]),
  );
  const link = (channelId: string, accountId: string, senderId: string) => ({
    profileId: owner(alice),
    identity: { channelId, accountId, senderId },
  });
  const list = await mockStatusLinks();
  list.mockImplementation(async (profileId) =>
    profileId === owner(alice)
      ? [
          link("slack", "work", "other"),
          link("discord", "work", "z"),
          link("telegram", "work", "third"),
          link("discord", "Work", "case"),
          link("discord", "work", "a"),
          link("discord", "work", "z"),
          link("discord", "default", "main"),
        ]
      : [],
  );
  const [all, filtered, other] = await Promise.all([
    rpc(alice, { action: "status" }),
    rpc(alice, { action: "status", channelId: "slack" }),
    rpc(bob, { action: "status" }),
  ]);
  const slack = { channelId: "slack", accountId: "work", senderIds: ["other"] };
  expect(all[1]).toMatchObject({
    status: "ready",
    accounts: [
      { channelId: "discord", accountId: "default", available: true, senderIds: ["main"] },
      {
        channelId: "discord",
        accountId: "work",
        available: false,
        senderIds: ["z", "a", "z"],
        unreachable: [
          { senderId: "z", reason: "dm-z" },
          { senderId: "a", reason: "dm-a" },
          { senderId: "z", reason: "dm-z" },
        ],
      },
      { channelId: "discord", accountId: "Work", senderIds: ["case"] },
      slack,
      { channelId: "telegram", accountId: "work", senderIds: ["third"] },
    ],
  });
  expect(filtered[1]).toMatchObject({ status: "ready", accounts: [slack] });
  expect(other[1]).toMatchObject({
    status: "ready",
    accounts: [{ channelId: "discord", accountId: "default", senderIds: [] }],
  });
  const prepared = prepare.mock.calls.map(([, id]) => id).toSorted();
  expect(prepared).toEqual(["Work", "default", "default", "work"]);
});

it.each(["concentrated", "distinct accounts", "distinct channels"])(
  "bounds status link reads for %s",
  async (shape) => {
    const list = await mockStatusLinks();
    const count = 128;
    let channelReads = 0;
    let accountReads = 0;
    list.mockResolvedValue(
      Array.from({ length: count }, (_, index) => ({
        profileId: owner(alice),
        identity: {
          get channelId() {
            channelReads++;
            return shape === "distinct channels" ? `channel-${index}` : "discord";
          },
          get accountId() {
            accountReads++;
            return shape === "distinct accounts" && index > 0 ? `account-${index}` : "default";
          },
          senderId: `sender-${index}`,
        },
      })),
    );
    const [ok, result] = await rpc(alice, { action: "status" });
    expect(ok).toBe(true);
    const accounts = (result as UsersChannelIdentityResult).accounts!;
    expect(accounts).toHaveLength(shape === "concentrated" ? 1 : count);
    expect(accounts.flatMap((account) => account.senderIds)).toHaveLength(count);
    expect(channelReads).toBeLessThanOrEqual(4 * count);
    expect(accountReads).toBeLessThanOrEqual(4 * count);
  },
);

it("reports and disconnects saved identities without loading an unconfigured channel", async () => {
  setActivePluginRegistry(createTestRegistry([]));
  const load = vi.spyOn(bundledChannels, "getBundledChannelPlugin").mockImplementation(() => {
    throw new Error("Unconfigured channel runtime must remain unloaded");
  });
  onTestFinished(() => load.mockRestore());
  const status = () => rpc(alice, { action: "status", channelId: "discord" });
  expect((await status()).slice(0, 2)).toEqual([true, { status: "ready", accounts: [] }]);
  await changeCanonicalUserChannelIdentity("link", owner(alice), {
    channelId: "discord",
    accountId: "default",
    senderId: "123456789012345678",
  });
  expect((await status()).slice(0, 2)).toEqual([
    true,
    {
      status: "ready",
      accounts: [
        {
          channelId: "discord",
          label: "discord",
          accountId: "default",
          available: false,
          senderIds: ["123456789012345678"],
        },
      ],
    },
  ]);
  expect(
    (await rpc(alice, { action: "disconnect", channelId: "discord", accountId: "default" }))[0],
  ).toBe(true);
  expect(await listCanonicalUserChannelIdentities(owner(alice))).toEqual([]);
  expect(load).not.toHaveBeenCalled();
});

it("allows a configured bundled adapter to link before its channel runtime is registered", async ({
  signal,
}) => {
  const plugin = getLoadedChannelPlugin("discord")!;
  setActivePluginRegistry(createTestRegistry([]));
  config = { channels: { discord: {} } };
  setRuntimeConfigSnapshot(config);
  const load = vi.spyOn(bundledChannels, "getBundledChannelPlugin").mockReturnValue(plugin);
  onTestFinished(() => load.mockRestore());
  expect((await rpc(alice, { action: "status", channelId: "discord" }))[1]).toMatchObject({
    accounts: [{ accountId: "default", available: true }],
  });
  await linkDiscordAccount(signal);
  expect(await listCanonicalUserChannelIdentities(owner(alice))).toHaveLength(1);
});

it("links through the real Discord adapter, rejects replay and conflicts, and disconnects through the canonical store", async ({
  signal,
}) => {
  const requests: string[] = [];
  let completed = createDeferred();
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const body =
      req.method === "POST" && req.url === "/api/v10/oauth2/token"
        ? { access_token: "fixture-token" }
        : req.method === "GET" && req.url === "/api/v10/users/@me"
          ? { id: "123456789012345678" }
          : undefined;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  });
  onTestFinished(() => server[Symbol.asyncDispose]());
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a loopback HTTP address");
  }
  vi.stubEnv("DISCORD_API_URL", `http://127.0.0.1:${address.port}/api/v10`);
  config = {
    channels: {
      discord: {
        activities: { applicationId: "123456789012345678", clientSecret: "fixture-secret" },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
    pluginId: "discord",
    artifactBasename: "api.js",
  });
  const identityLink = discordPlugin.identityLink!;
  const prepare = identityLink.prepare;
  const observedPrepare = vi.spyOn(identityLink, "prepare").mockImplementation(async (...args) => {
    const adapter = await prepare(...args);
    return (
      adapter && {
        ...adapter,
        exchange(params) {
          completed.resolve(waitForAbortSignal(params.signal));
          return adapter.exchange(params);
        },
      }
    );
  });
  onTestFinished(() => observedPrepare.mockRestore());
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
  );
  const flow = await start();
  expect(new URL(flow.authorizationUrl!).searchParams.get("redirect_uri")).toBe(
    "https://gateway.example/oauth/provider/callback",
  );
  expect(callback(flow)).toBe(403);
  expect(requests).toEqual([]);
  expect(callback(flow, cookie)).toBe(200);
  expect(callback(flow, cookie)).toBe(410);
  await withinTest(completed.promise, signal);
  expect((await terminal(flow)).status).toBe("linked");
  expect(requests).toEqual(["POST /api/v10/oauth2/token", "GET /api/v10/users/@me"]);
  expect(await listCanonicalUserChannelIdentities(owner(alice))).toEqual([
    {
      profileId: owner(alice),
      identity: { channelId: "discord", accountId: "default", senderId: "123456789012345678" },
    },
  ]);
  expect(await listCanonicalUserChannelIdentities(owner(bob))).toEqual([]);
  completed = createDeferred();
  const other = await start(bob);
  expect(callback(other, cookie)).toBe(200);
  await withinTest(completed.promise, signal);
  expect(await terminal(other, bob)).toMatchObject({
    status: "failed",
    message: expect.stringContaining("another profile"),
  });
  expect(
    (
      await rpc(bob, {
        action: "poll",
        channelId: "discord",
        accountId: "default",
        requestId: flow.requestId,
      })
    )[0],
  ).toBe(false);
  expect(
    (await rpc(alice, { action: "disconnect", channelId: "discord", accountId: "default" }))[0],
  ).toBe(true);
  expect(await listCanonicalUserChannelIdentities(owner(alice))).toEqual([]);
});

it.each(["connection", "scope", "provider", "cancel"])(
  "does not commit after %s revocation",
  async (change) => {
    const flow = await start();
    const observer = {
      ...alice,
      connId: "observer",
      connect: gatewayConnect(["operator.sessions.write"]),
    };
    clients.add(observer);
    if (change === "connection") {
      clients.delete(alice);
    }
    if (change === "scope") {
      alice.connect.scopes = [];
    }
    if (change === "provider") {
      providerCurrent = false;
    }
    if (change === "cancel") {
      await rpc(alice, {
        action: "cancel",
        channelId: "discord",
        accountId: "default",
        requestId: flow.requestId,
      });
    }
    const response = callback(flow, cookie);
    if (change === "cancel") {
      expect(response).toBe(410);
    } else {
      expect((await terminal(flow, observer)).status).toBe("failed");
    }
    expect(exchange).not.toHaveBeenCalled();
    expect(await listCanonicalUserChannelIdentities(owner(alice))).toEqual([]);
  },
);

it("finishes an admitted OAuth callback after its initiating socket disconnects", async ({
  signal,
}) => {
  const finish = createDeferred<{ senderId: string }>();
  const completed = createDeferred<Promise<void>>();
  exchange.mockImplementationOnce((params) => {
    completed.resolve(waitForAbortSignal(params.signal));
    return finish.promise;
  });
  const observer = {
    ...alice,
    connId: "observer",
    connect: gatewayConnect(["operator.sessions.write"]),
  };
  clients.add(observer);
  const flow = await start();
  expect(callback(flow, cookie)).toBe(200);
  await vi.waitFor(() => expect(exchange).toHaveBeenCalledOnce());
  clients.delete(alice);
  finish.resolve({ senderId: "123456789012345678" });
  await withinTest(completed.promise, signal);
  expect((await terminal(flow, observer)).status).toBe("linked");
  expect(await listCanonicalUserChannelIdentities(owner(alice))).toHaveLength(1);
});

it("keeps administrative attestation privileged and rejects claimed profile IDs and unknown accounts", async () => {
  const denied = await rpc(
    alice,
    {
      profileId: owner(bob),
      identity: { channelId: "discord", accountId: "default", senderId: "123456789012345678" },
    },
    "users.linkChannelIdentity",
  );
  expect(denied[0]).toBe(false);
  expect(denied[2]).toMatchObject({ message: "missing scope: operator.admin" });
  expect(await listCanonicalUserChannelIdentities(owner(bob))).toEqual([]);
  for (const extra of [{ profileId: owner(bob) }, { accountId: "unknown" }]) {
    expect(
      (
        await rpc(alice, {
          action: "start",
          channelId: "discord",
          accountId: "default",
          browserNonce: nonce,
          ...extra,
        })
      )[0],
    ).toBe(false);
  }
});

it("issues replaceable, rate-limited link codes only for the member's configured, unlinked accounts", async () => {
  config = { channels: { discord: { token: "fixture" } } };
  setRuntimeConfigSnapshot(config);
  const all = await rpc(alice, { action: "status" });
  expect(all[2]).toBeUndefined();
  expect(all[1]).toEqual({
    status: "ready",
    accounts: [
      {
        channelId: "discord",
        label: "discord",
        accountId: "default",
        available: true,
        senderIds: [],
      },
    ],
  });
  const target = { channelId: "discord", accountId: "default" };
  const code = async (client = alice, accountId = "default") =>
    await rpc(client, { action: "code", channelId: "discord", accountId });
  const [ok, first] = await code();
  expect(ok).toBe(true);
  expect(first).toEqual({
    status: "pending",
    code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/),
    expiresAt: expect.any(Number),
  });
  expect((await code(alice, "unknown"))[2]).toMatchObject({
    message: "This channel account is not configured on this Gateway.",
  });
  const second = (await code())[1] as UsersChannelIdentityResult;
  expect(takeChannelLinkCode(`link ${first.code}`)).toBeUndefined();
  expect((await rpc(alice, { action: "disconnect", ...target }))[0]).toBe(true);
  expect(takeChannelLinkCode(`link ${second.code}`)).toBeUndefined();
  for (let issued = 2; issued < 5; issued += 1) {
    expect((await code())[0]).toBe(true);
  }
  expect((await code())[2]).toMatchObject({
    message: expect.stringMatching(/Too many link codes/),
  });
  expect((await code(bob))[0]).toBe(true);
  await changeCanonicalUserChannelIdentity("link", owner(bob), {
    ...target,
    senderId: "223456789012345678",
  });
  expect((await code(bob))[2]).toMatchObject({
    message: "Disconnect your linked account before connecting another one.",
  });
});
