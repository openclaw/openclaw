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

const status = (allowFrom: string[]) =>
  ({
    ts: 1,
    channelOrder: ["telegram"],
    channelLabels: { telegram: "Telegram" },
    channels: {},
    channelAccounts: { telegram: [{ accountId: "default", allowFrom }] },
    channelDefaultAccountId: { telegram: "default" },
  }) as unknown as ChannelsStatusResult;

function harness(params: {
  links: string[];
  allowFrom: string[];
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
        return status(params.allowFrom);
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
    const concrete = harness({ links: [], allowFrom: ["*", "telegram:42"], admin: true });
    await vi.waitFor(() =>
      expect(concrete.state.prompt).toEqual({
        channelId: "telegram",
        accountId: "default",
        senderId: "42",
        channelLabel: "Telegram",
      }),
    );
  });

  it("prompts an unlinked admin once and links only on confirmation", async () => {
    const { state, request } = harness({ links: [], allowFrom: ["42"], admin: true });
    await vi.waitFor(() => expect(state.prompt?.senderId).toBe("42"));
    expect(request).not.toHaveBeenCalledWith("users.linkChannelIdentity", expect.anything());

    await state.linkPrompt();

    expect(request).toHaveBeenCalledWith(
      "users.linkChannelIdentity",
      {
        profileId: "alice",
        identity: { channelId: "telegram", accountId: "default", senderId: "42" },
      },
      { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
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
        expectedEntries: {
          [CHAT_APP_NOTIFICATIONS_KEY]: null,
        },
      },
      { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
    );
  });

  it("preserves explicit completion overrides when a stale tab saves another field or category", async () => {
    const slackKey = '["slack","work","U1"]';
    const telegramKey = '["telegram","default","42"]';
    const initialStored = {
      accounts: {
        [slackKey]: { enabled: true, detailLevel: "private" as const },
        [telegramKey]: { enabled: true },
      },
    };
    let serverStored: Record<string, unknown> = structuredClone(initialStored);
    const request = vi.fn(async (method: string, body: Record<string, unknown>) => {
      switch (method) {
        case "channels.status":
          return {
            ts: 1,
            channelOrder: ["slack", "telegram"],
            channelLabels: { slack: "Slack", telegram: "Telegram" },
            channels: {},
            channelAccounts: {
              slack: [{ accountId: "work", allowFrom: [] }],
              telegram: [{ accountId: "default", allowFrom: [] }],
            },
            channelDefaultAccountId: { slack: "work", telegram: "default" },
          } as unknown as ChannelsStatusResult;
        case "users.channelIdentity":
          return body.channelId === "slack"
            ? {
                status: "ready",
                accounts: [{ accountId: "work", available: true, senderIds: ["U1"] }],
              }
            : {
                status: "ready",
                accounts: [{ accountId: "default", available: true, senderIds: ["42"] }],
              };
        case "users.prefs.get":
          return {
            status: "ok",
            entries: { [CHAT_APP_NOTIFICATIONS_KEY]: structuredClone(serverStored) },
          };
        case "users.prefs.set": {
          const expected = (body.expectedEntries as Record<string, unknown> | undefined)?.[
            CHAT_APP_NOTIFICATIONS_KEY
          ];
          if (JSON.stringify(expected) !== JSON.stringify(serverStored)) {
            return { status: "conflict" };
          }
          serverStored = structuredClone(
            (body.entries as Record<string, unknown>)[CHAT_APP_NOTIFICATIONS_KEY] as Record<
              string,
              unknown
            >,
          );
          return { status: "ok" };
        }
        default:
          return { status: "ok", body };
      }
    });
    const makeTab = () => {
      const onActionError = vi.fn();
      const state = new ChatAppNotificationsState(() => {}, onActionError);
      state.sync({
        phase: "connected",
        client: { request } as unknown as GatewayBrowserClient,
        selfUser: { id: "alice" },
        hello: {
          server: { connId: "c1" },
          auth: { role: "operator", scopes: ["operator.read"] },
        },
      } as unknown as ApplicationGatewaySnapshot);
      return { state, onActionError };
    };
    const tab1 = makeTab();
    const tab2 = makeTab();
    await vi.waitFor(() => {
      expect(tab1.state.accounts).toHaveLength(2);
      expect(tab2.state.accounts).toHaveLength(2);
    });
    const slack = tab1.state.accounts[0]!;
    const telegram = tab1.state.accounts[1]!;

    await tab1.state.update(slack, { categories: { scheduledTaskFinished: false } });
    expect(tab1.onActionError).not.toHaveBeenCalled();

    await tab2.state.update(slack, { detailLevel: "detailed" });
    expect(tab2.onActionError).not.toHaveBeenCalled();
    expect(serverStored).toEqual({
      accounts: {
        [slackKey]: {
          enabled: true,
          detailLevel: "detailed",
          categories: { scheduledTaskFinished: false },
        },
        [telegramKey]: { enabled: true },
      },
    });
    expect(tab2.state.settingsFor(slack)).toEqual({
      enabled: true,
      detailLevel: "detailed",
      categories: { scheduledTaskFinished: false },
    });

    await tab1.state.update(slack, { categories: { agentFinished: true } });
    expect(tab1.onActionError).not.toHaveBeenCalled();
    expect(serverStored).toEqual({
      accounts: {
        [slackKey]: {
          enabled: true,
          detailLevel: "detailed",
          categories: { scheduledTaskFinished: false, agentFinished: true },
        },
        [telegramKey]: { enabled: true },
      },
    });

    await tab2.state.update(telegram, { detailLevel: "identified" });
    expect(tab2.onActionError).not.toHaveBeenCalled();
    expect(serverStored).toEqual({
      accounts: {
        [slackKey]: {
          enabled: true,
          detailLevel: "detailed",
          categories: { scheduledTaskFinished: false, agentFinished: true },
        },
        [telegramKey]: { enabled: true, detailLevel: "identified" },
      },
    });
  });

  it.each(["ok", "conflict", "no_durable_identity"])(
    "previews only the toggled linked account and settles a typed %s receipt",
    async (receipt) => {
      const targetKey = '["telegram","default","42"]';
      const neighborKey = '["telegram","default","43"]';
      const targetSettings = { enabled: false, detailLevel: "identified" };
      const neighborSettings = { enabled: true, categories: { agentFinished: false } };
      const initialStored = {
        accounts: { [targetKey]: targetSettings, [neighborKey]: neighborSettings },
      };
      const { state, request, onActionError } = harness({
        links: ["42", "43"],
        allowFrom: [],
        admin: false,
        stored: initialStored,
      });
      await vi.waitFor(() => expect(state.accounts).toHaveLength(2));
      const [target, neighbor] = state.accounts;
      const reply = Promise.withResolvers<{ status: string; body: Record<string, unknown> }>();
      const baseRequest = request.getMockImplementation()!;
      let setCalls = 0;
      request.mockImplementation(async (method: string, body: Record<string, unknown>) => {
        if (method === "users.prefs.set") {
          setCalls += 1;
          if (setCalls === 1) {
            return await reply.promise;
          }
          return { status: receipt, body };
        }
        return await baseRequest(method, body);
      });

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
          expectedEntries: {
            [CHAT_APP_NOTIFICATIONS_KEY]: initialStored,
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
      expect(request.mock.calls.filter(([method]) => method === "users.prefs.get")).toHaveLength(
        receipt === "conflict" ? 5 : 1,
      );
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
