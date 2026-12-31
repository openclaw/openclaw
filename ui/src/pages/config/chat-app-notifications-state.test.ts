import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { describe, expect, it, vi } from "vitest";
import type { ChannelsStatusResult } from "../../../../packages/gateway-protocol/src/schema/channels.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import {
  ChatAppNotificationsState,
  chatAppAccountKey,
  type ChatAppAccountSettings,
} from "./chat-app-notifications-state.ts";

const CHAT_APP_NOTIFICATIONS_KEY = "notifications.channels.v1";

const status = (allowFrom: string[], channelId = "telegram") =>
  ({
    ts: 1,
    channelOrder: [channelId],
    channelLabels: { telegram: "Telegram" },
    channels: {},
    channelAccounts: { [channelId]: [{ accountId: "default", allowFrom }] },
    channelDefaultAccountId: { telegram: "default" },
  }) as unknown as ChannelsStatusResult;

function harness(params: {
  links: string[];
  allowFrom: string[];
  channelId?: string;
  admin: boolean;
  scopes?: string[];
  hold?: { method: string; until: Promise<void> };
  stored?: unknown;
  unreachable?: Array<{ senderId: string; reason: string }>;
}) {
  const request = vi.fn(async (method: string, body: Record<string, unknown>) => {
    if (method === params.hold?.method) {
      await params.hold.until;
    }
    switch (method) {
      case "channels.status":
        return status(params.allowFrom, params.channelId);
      case "users.channelIdentity":
        return {
          status: "ready",
          accounts: [
            {
              accountId: "default",
              available: true,
              senderIds: params.links,
              ...(params.unreachable ? { unreachable: params.unreachable } : {}),
            },
          ],
        };
      case "users.prefs.get":
        return {
          status: "ok",
          entries: params.stored ? { [CHAT_APP_NOTIFICATIONS_KEY]: params.stored } : {},
        };
      default:
        return { status: "ok", body };
    }
  });
  const onActionError = vi.fn();
  const state = new ChatAppNotificationsState(() => {}, onActionError);
  const snapshot = {
    phase: "connected",
    client: { request } as unknown as GatewayBrowserClient,
    selfUser: { id: "alice" },
    hello: {
      server: { connId: "c1" },
      auth: {
        role: "operator",
        scopes: params.scopes ?? (params.admin ? ["operator.admin"] : ["operator.read"]),
      },
    },
  } as unknown as ApplicationGatewaySnapshot;
  state.sync(snapshot);
  return { state, request, onActionError, snapshot };
}

const accountKey = '["telegram","default","42"]';

async function linkedAccount(settings?: ChatAppAccountSettings) {
  const params = {
    links: ["42"],
    allowFrom: [],
    admin: false,
    stored: settings && { accounts: { [accountKey]: settings } },
  };
  const fixture = harness(params);
  await vi.waitFor(() => expect(fixture.state.accounts).toHaveLength(1));
  return { ...fixture, account: fixture.state.accounts[0]!, params };
}

describe("chat app notification settings", () => {
  it("keys accounts the way the Gateway reads them", () => {
    expect(chatAppAccountKey({ channelId: "slack", accountId: "work", senderId: "U1" })).toBe(
      '["slack","work","U1"]',
    );
  });

  it("shows why the Gateway cannot reach a linked account", async () => {
    const reason =
      "Telegram won't let this bot message you until you open it in Telegram and press Start.";
    const { state } = harness({
      links: ["42", "43"],
      allowFrom: [],
      admin: false,
      unreachable: [{ senderId: "43", reason }],
    });
    await vi.waitFor(() => expect(state.accounts).toHaveLength(2));
    expect(state.accounts.map((account) => account.unreachable)).toEqual([undefined, reason]);
  });

  it("stays hidden without sending channels.status when the person lacks operator.read", () => {
    const { state, request } = harness({
      links: ["42"],
      allowFrom: [],
      admin: false,
      scopes: ["operator.sessions.read"],
    });
    expect(state.available).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["channels.status", "users.channelIdentity"])(
    "starts no more reads when the load retires during %s",
    async (method) => {
      const gate = Promise.withResolvers<void>();
      const { state, request, snapshot } = harness({
        links: ["42"],
        allowFrom: [],
        admin: false,
        hold: { method, until: gate.promise },
      });
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith(method, expect.anything()));
      if (method === "channels.status") {
        state.sync({
          ...snapshot,
          hello: { ...snapshot.hello!, auth: { role: "operator", scopes: [] } },
        });
      } else {
        state.dispose();
      }
      request.mockClear();
      gate.resolve();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(request).not.toHaveBeenCalled();
      expect(state.accounts).toEqual([]);
    },
  );

  it("offers only a concrete allowlist entry", async () => {
    const wildcard = harness({ links: [], allowFrom: ["*"], admin: true });
    await vi.waitFor(() => expect(wildcard.state.loading).toBe(false));
    expect(wildcard.state.prompt).toBeNull();
    const concrete = harness({
      links: [],
      allowFrom: ["*", "accessGroup:operators", "telegram:42"],
      admin: true,
    });
    await vi.waitFor(() =>
      expect(concrete.state.prompt).toEqual({
        channelId: "telegram",
        accountId: "default",
        senderId: "42",
        channelLabel: "Telegram",
      }),
    );
  });

  it.each([
    ["discord", "123456789012345678", "123456789012345678", "user:alice"],
    ["discord", "discord:  123456789012345678", "123456789012345678"],
    ["discord", "user:123456789012345678", "123456789012345678"],
    ["discord", "user: 123456789012345678", "123456789012345678"],
    ["discord", "<@123456789012345678>", "123456789012345678"],
    ["discord", "<@!123456789012345678>", "123456789012345678"],
    ["telegram", "42", "42"],
    ["telegram", "Tg:4242", "4242", "tg:@alice"],
    ["telegram", "Telegram:4242", "4242"],
    ["googlechat", "users/1234567890", "users/1234567890", "users/app"],
    ["googlechat", "1234567890", "users/1234567890"],
    ["googlechat", "GChat:Users/1234567890", "users/1234567890"],
    ["googlechat", "Google-Chat:1234567890", "users/1234567890"],
    ["googlechat", "GoogleChat:users/ 1234567890", "users/1234567890"],
    ["slack", "user:U0TEST0001", "U0TEST0001", "WORKSPACE1"],
    ["slack", "User:uabc12def", "UABC12DEF", "slack:W0TEST0001"],
    ["slack", "<@w0test0001>", "W0TEST0001", "U0TEST0001"],
  ])(
    "links the native %s sender for %s only after confirmation",
    async (channelId, entry, senderId, ambiguous?: string) => {
      const { state, request } = harness({
        links: [],
        channelId,
        allowFrom: ambiguous ? [ambiguous, entry] : [entry],
        admin: true,
      });
      await vi.waitFor(() => expect(state.loading).toBe(false));
      expect(state.prompt?.senderId).toBe(senderId);
      expect(request).not.toHaveBeenCalledWith(
        "users.linkChannelIdentity",
        expect.anything(),
        expect.anything(),
      );
      await state.linkPrompt();
      expect(request).toHaveBeenCalledWith(
        "users.linkChannelIdentity",
        { profileId: "alice", identity: { channelId, accountId: "default", senderId } },
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      );
    },
  );

  it.each([
    [
      "discord",
      ["User:123", "DISCORD:123", "<@&123>", "<@123", "pk:123", "channel:123", "alice", "0123"],
    ],
    [
      "telegram",
      ["tg: 4242", "telegram: 4242", "-4242", "tg:@alice", "0", "tg:042", "channel:4242"],
    ],
    [
      "googlechat",
      [
        "gchat: 123",
        "googlechat: users/123",
        "google-chat: 123",
        "users/app",
        "users/alice@example.test",
        "spaces/123",
        "alice@example.test",
      ],
    ],
    ["slack", ["WORKSPACE1", "U0TEST0001"]],
    [
      "slack",
      [
        "team:T01234567:user:U0TEST0001",
        "C0TEST0001",
        "B0TEST0001",
        "alice",
        "workspace",
        "WORKSPACE",
        "slack:workspace",
        "user:workspace",
        "<@workspace>",
        "slack:w0test0001",
        "user: U0TEST0001",
        "slack: U0TEST0001",
        "U0test0001",
      ],
    ],
    ["msteams", ["29:example", "00000000-0000-0000-0000-000000000001"]],
    ["matrix", ["@alice:example.test"]],
    ["other", ["123", "user:123"]],
  ] as const)("skips unverified %s identities", async (channelId, entries) => {
    const { state, request } = harness({
      links: [],
      channelId,
      allowFrom: [...entries],
      admin: true,
    });
    await vi.waitFor(() => expect(state.loading).toBe(false));
    expect(state.prompt).toBeNull();
    await state.linkPrompt();
    expect(request.mock.calls.some(([method]) => method === "users.linkChannelIdentity")).toBe(
      false,
    );
  });

  it("never prompts after dismissal, for linked people, or for non-admins", async () => {
    for (const params of [
      { links: [], allowFrom: ["42"], admin: true, stored: { linkPromptDismissed: true } },
      { links: ["42"], allowFrom: ["42"], admin: true },
      { links: [], allowFrom: ["42"], admin: false },
    ]) {
      const { state, request } = harness(params);
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith("users.prefs.get", expect.anything()),
      );
      await vi.waitFor(() => expect(state.loading).toBe(false));
      expect(state.prompt).toBeNull();
    }
  });

  it("releases a mutation left pending by a reconnect", async () => {
    const { state, request, snapshot, account } = await linkedAccount();
    const reply = Promise.withResolvers<{ status: string; body: Record<string, unknown> }>();
    request.mockImplementationOnce(() => reply.promise);
    const pending = state.update(account, { enabled: true });
    expect(state.busy).toBe(true);

    state.sync({
      ...snapshot,
      client: { request } as unknown as GatewayBrowserClient,
      hello: { ...snapshot.hello!, server: { ...snapshot.hello!.server, connId: "c2" } },
    });
    reply.resolve({ status: "ok", body: {} });
    await pending;

    expect(state.busy).toBe(false);
    expect(state.settingsFor(account).enabled).toBeUndefined();
  });

  it("keeps the current prompt after an unconfirmed dismissal unless a read confirms it", async () => {
    const { state, request, onActionError } = harness({
      links: [],
      allowFrom: ["42"],
      admin: true,
    });
    await vi.waitFor(() => expect(state.prompt?.senderId).toBe("42"));
    request.mockRejectedValueOnce(new Error("Acknowledgement timed out"));

    const pending = state.dismissPrompt();
    expect(state.prompt?.senderId).toBe("42");
    await pending;

    expect(onActionError).toHaveBeenCalledExactlyOnceWith({ kind: "unconfirmed" });
    expect(state.prompt?.senderId).toBe("42");
    expect(state.readError).toBeNull();
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "channels.status",
      "users.channelIdentity",
      "users.prefs.get",
      "users.prefs.set",
      "channels.status",
      "users.channelIdentity",
      "users.prefs.get",
    ]);
  });

  it("uses confirmed preferences without reporting a lost acknowledgement as an error", async () => {
    const { state, request, account, onActionError, params } = await linkedAccount({
      enabled: true,
      detailLevel: "private",
    });
    request.mockRejectedValueOnce(new Error("Acknowledgement timed out"));
    params.stored = { accounts: { [accountKey]: { detailLevel: "detailed", enabled: true } } };

    await state.update(account, { detailLevel: "detailed" });

    expect(state.settingsFor(account).detailLevel).toBe("detailed");
    expect(onActionError).not.toHaveBeenCalled();
    expect(request.mock.calls.filter(([method]) => method === "users.prefs.set")).toHaveLength(1);
  });

  it("holds the last confirmed detail level if an unconfirmed write cannot be read back", async () => {
    const { state, request, account, onActionError } = await linkedAccount({
      enabled: true,
      detailLevel: "private",
    });
    request
      .mockRejectedValueOnce(new Error("Acknowledgement timed out"))
      .mockRejectedValueOnce(new Error("Channel status unavailable"));

    await state.update(account, { detailLevel: "detailed" });
    expect(state.readError).toBe("Channel status unavailable");
    expect(state.settingsFor(account)).toEqual({ enabled: true, detailLevel: "private" });
    expect(onActionError).toHaveBeenCalledExactlyOnceWith({ kind: "unconfirmed" });
    await state.update(account, { enabled: false });
    expect(request.mock.calls.filter(([method]) => method === "users.prefs.set")).toHaveLength(1);
  });

  it("stores per-account switches in the preference record", async () => {
    const { state, request, account } = await linkedAccount();

    await state.update(account, { enabled: true });

    expect(request).toHaveBeenLastCalledWith(
      "users.prefs.set",
      {
        entries: {
          [CHAT_APP_NOTIFICATIONS_KEY]: {
            accounts: { '["telegram","default","42"]': { enabled: true } },
          },
        },
      },
      { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
    );
  });

  it.each(["ok", "conflict", "no_durable_identity"])(
    "previews only the toggled linked account and settles a typed %s receipt",
    async (receipt) => {
      const targetKey = '["telegram","default","42"]';
      const neighborKey = '["telegram","default","43"]';
      const targetSettings = { enabled: false, detailLevel: "identified" };
      const neighborSettings = { enabled: true, categories: { agentFinished: false } };
      const { state, request, onActionError } = harness({
        links: ["42", "43"],
        allowFrom: [],
        admin: false,
        stored: { accounts: { [targetKey]: targetSettings, [neighborKey]: neighborSettings } },
      });
      await vi.waitFor(() => expect(state.accounts).toHaveLength(2));
      const [target, neighbor] = state.accounts;
      const reply = Promise.withResolvers<{ status: string; body: Record<string, unknown> }>();
      request.mockImplementationOnce(() => reply.promise);

      const pending = state.update(target!, { enabled: true });
      expect(state.settingsFor(target!)).toEqual({ ...targetSettings, enabled: true });
      expect(state.settingsFor(neighbor!)).toEqual(neighborSettings);
      expect(state.disabled).toBe(true);
      await state.update(neighbor!, { enabled: false });
      expect(request.mock.calls.filter(([method]) => method === "users.prefs.set")).toHaveLength(1);
      expect(request).toHaveBeenLastCalledWith(
        "users.prefs.set",
        {
          entries: {
            [CHAT_APP_NOTIFICATIONS_KEY]: {
              accounts: {
                [targetKey]: { ...targetSettings, enabled: true },
                [neighborKey]: neighborSettings,
              },
            },
          },
        },
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      );

      reply.resolve({ status: receipt, body: {} });
      await pending;

      expect(state.settingsFor(target!)).toEqual({ ...targetSettings, enabled: receipt === "ok" });
      expect(state.settingsFor(neighbor!)).toEqual(neighborSettings);
      expect(state.visible).toBe(receipt !== "no_durable_identity");
      expect(onActionError.mock.calls).toEqual(
        receipt === "ok" ? [] : [[{ kind: "rejected", message: "" }]],
      );
      expect(request.mock.calls.filter(([method]) => method === "users.prefs.get")).toHaveLength(1);
    },
  );

  it.each([true, false])("settles a lost toggle reply from read-back (%s)", async (enabled) => {
    const { state, request, account, onActionError, params } = await linkedAccount({
      enabled: false,
    });
    request.mockRejectedValueOnce(new Error("Acknowledgement timed out"));
    params.stored = { accounts: { [accountKey]: { enabled } } };

    const pending = state.update(account, { enabled: true });
    expect(state.settingsFor(account).enabled).toBe(true);
    await pending;

    expect(state.settingsFor(account).enabled).toBe(enabled);
    expect(onActionError.mock.calls).toEqual(enabled ? [] : [[{ kind: "unconfirmed" }]]);
    expect(request.mock.calls.filter(([method]) => method === "users.prefs.get")).toHaveLength(2);
  });

  it("keeps an accepted enable when a subsequent disable cannot be read back", async () => {
    const { state, request, account, onActionError } = await linkedAccount();
    await state.update(account, { enabled: true });
    request
      .mockRejectedValueOnce(new Error("Acknowledgement timed out"))
      .mockRejectedValueOnce(new Error("Channel status unavailable"));

    const pending = state.update(account, { enabled: false });
    expect(state.settingsFor(account).enabled).toBe(false);
    await pending;

    expect(state.settingsFor(account).enabled).toBe(true);
    expect(state.readError).toBe("Channel status unavailable");
    expect(onActionError).toHaveBeenCalledExactlyOnceWith({ kind: "unconfirmed" });
  });
});
