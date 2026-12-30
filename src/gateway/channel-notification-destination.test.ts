import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { CHANNEL_NOTIFICATION_PREFERENCES_KEY } from "../infra/notification-channel-preferences.js";
import { WEB_PUSH_USER_PREFERENCES_KEY } from "../infra/push-web-preferences.js";
import { createChannelNotificationDestination } from "./channel-notification-destination.js";
import { readChannelNotificationUnreachableReason } from "./channel-notification-reachability.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { openclawIdAttentionIntent, type NotificationIntent } from "./notification-intent.js";
import { setOpenClawIdMemberAccountLookup } from "./openclaw-id/tunnel-principal.js";
import { startPeerApprovalForNotification } from "./session-communication-approval.test-support.js";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  resolveDirectTarget: vi.fn(),
  normalizeTarget: vi.fn((_raw: string): string | undefined => undefined),
  resolveOutboundSessionRoute: vi.fn(),
  describeDirectSendFailure: vi.fn((_params: { error: unknown }): string | undefined => undefined),
  links: new Map<string, Array<{ channelId: string; accountId: string; senderId: string }>>(),
  linkOwners: new Map<string, string | undefined>(),
  preferences: new Map<string, Map<string, unknown>>(),
  sessions: new Map<string, unknown>(),
  approvalVisible: vi.fn(() => true),
  nativeRoute: vi.fn(() => false),
  sessionLabel: undefined as string | undefined,
  memberAccountId: undefined as string | undefined,
  residentEntry: undefined as Record<string, unknown> | undefined,
}));

// mock-isolation: records sends instead of reaching a live channel.
vi.mock("../channels/message/runtime.js", () => ({
  sendDurableMessageBatchCore: mocks.send,
  durableMessageBatchMayHaveReachedRecipient: () => false,
}));
// mock-isolation: stands in for a loaded channel plugin's direct-target hook.
vi.mock("../channels/plugins/index.js", () => ({
  getLoadedChannelPlugin: () => ({
    messaging: {
      resolveDirectTarget: mocks.resolveDirectTarget,
      normalizeTarget: mocks.normalizeTarget,
      resolveOutboundSessionRoute: mocks.resolveOutboundSessionRoute,
      describeDirectSendFailure: mocks.describeDirectSendFailure,
    },
  }),
}));
// mock-isolation: native approval handlers register only in a running Gateway.
vi.mock("../infra/approval-native-route-coordinator.js", () => ({
  hasActiveNativeApprovalRoute: mocks.nativeRoute,
}));
// mock-isolation: profiles come from the test table, not the shared state database.
vi.mock("../state/user-profile-list.js", () => ({
  readUserProfileSnapshot: async () => ({
    profiles: [...mocks.links.keys()].map((id) => ({ id })),
  }),
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (profileId: string) =>
      mocks.links.has(profileId)
        ? {
            profileId,
            role: mocks.memberAccountId ? "member" : null,
            openclawIdAccountIds: mocks.memberAccountId ? [mocks.memberAccountId] : undefined,
            githubLogin: null,
            aliases: new Set([profileId]),
          }
        : undefined,
    release: () => {},
  }),
}));
// mock-isolation: preferences come from the test table, not the shared state database.
vi.mock("../state/user-preferences.js", () => ({
  getUserPreferenceValues: async (profileIds: readonly string[], key: string) => ({
    values: new Map(
      profileIds.flatMap((id) => {
        const value = mocks.preferences.get(key)?.get(id);
        return value === undefined ? [] : [[id, value]];
      }),
    ),
    isCurrent: () => true,
  }),
}));
// mock-isolation: links come from the test table, not the shared state database.
vi.mock("../state/user-channel-identity-operations.js", () => ({
  listCanonicalUserChannelIdentities: async (profileId: string) =>
    (mocks.links.get(profileId) ?? []).map((identity) => ({ profileId, identity })),
  readCanonicalUserChannelIdentityProfileId: async (identity: {
    channelId: string;
    accountId: string;
    senderId: string;
  }) =>
    mocks.linkOwners.get(
      JSON.stringify([identity.channelId, identity.accountId, identity.senderId]),
    ),
}));
vi.mock("./notification-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./notification-authority.js")>()),
  withNotificationSessionFacts: async (
    _params: unknown,
    run: (facts: unknown) => Promise<unknown>,
  ) =>
    run({
      read: () => mocks.sessions,
      publication: (prepare?: () => Promise<void>) => prepare,
    }),
}));
vi.mock("./server-methods/approval-record-lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-methods/approval-record-lookup.js")>()),
  canAccessApprovalSession: mocks.approvalVisible,
}));

const SLACK = { channelId: "slack", accountId: "work", senderId: "U1" };
const TELEGRAM = { channelId: "telegram", accountId: "default", senderId: "42" };

const cfg = {
  gateway: {
    publicOrigin: "https://claw.example",
    roles: {
      default: "member",
      definitions: {
        member: {
          sessions: { others: "none" },
          agents: "*",
          scopes: ["operator.read", "operator.approvals"],
        },
      },
    },
  },
} as unknown as OpenClawConfig;

function link(profileId: string, ...identities: Array<typeof SLACK>) {
  mocks.links.set(profileId, identities);
  for (const identity of identities) {
    mocks.linkOwners.set(
      JSON.stringify([identity.channelId, identity.accountId, identity.senderId]),
      profileId,
    );
  }
}

function enable(profileId: string, entries: Array<[typeof SLACK, Record<string, unknown>]>) {
  const accounts = Object.fromEntries(
    entries.map(([identity, entry]) => [
      JSON.stringify([identity.channelId, identity.accountId, identity.senderId]),
      entry,
    ]),
  );
  const byProfile = mocks.preferences.get(CHANNEL_NOTIFICATION_PREFERENCES_KEY) ?? new Map();
  byProfile.set(profileId, { accounts });
  mocks.preferences.set(CHANNEL_NOTIFICATION_PREFERENCES_KEY, byProfile);
}

function finishedIntent(overrides: Partial<NotificationIntent> = {}): NotificationIntent {
  return {
    category: "agent-finished",
    title: "Agent finished",
    body: "An agent completed its response.",
    identifiedBody: "Finished its response.",
    tag: "openclaw-agent-finished-run-1",
    agentId: "research",
    sessionKeys: ["agent:research:thread.1"],
    requiredScopes: ["operator.read"],
    urgency: "normal",
    canReceive: () => true,
    ...overrides,
  };
}

const agentFinishedOn = { agentFinished: true };

function labelSession(label: string) {
  mocks.sessionLabel = label;
  mocks.sessions.set("agent:research:thread.1", {
    target: {
      agentId: "research",
      storePath: "/sessions",
      canonicalKey: "agent:research:thread.1",
      entry: { sessionId: "s1" },
    },
    membership: new Set(),
  });
}

async function deliver(
  intent: NotificationIntent,
  options: { getRuntimeConfig?: () => OpenClawConfig; viewed?: boolean } = {},
) {
  const destination = createChannelNotificationDestination({
    getRuntimeConfig: options.getRuntimeConfig ?? (() => cfg),
    isViewedByProfile: () => options.viewed === true,
    getSessionRowProjection: () =>
      ({
        readCapabilityEntry: () =>
          mocks.sessionLabel
            ? { entry: { sessionId: "s1", label: mocks.sessionLabel, ...mocks.residentEntry } }
            : undefined,
      }) as never,
  });
  void destination.deliver(intent);
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

describe("channel notification destination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.links.clear();
    mocks.linkOwners.clear();
    mocks.preferences.clear();
    mocks.sessions.clear();
    mocks.sessionLabel = undefined;
    mocks.memberAccountId = undefined;
    mocks.residentEntry = undefined;
    mocks.nativeRoute.mockReturnValue(false);
    mocks.normalizeTarget.mockReturnValue(undefined);
    mocks.resolveOutboundSessionRoute.mockResolvedValue(null);
    mocks.describeDirectSendFailure.mockReturnValue(undefined);
    mocks.approvalVisible.mockReturnValue(true);
    mocks.send.mockResolvedValue({ status: "sent", results: [], receipt: {} });
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) => ({
      kind: "direct",
      to: `user:${senderId}`,
    }));
  });

  it("sends private copy only to switched-on accounts, as a direct message", async () => {
    link("alice", SLACK, TELEGRAM);
    enable("alice", [
      [SLACK, { enabled: true, categories: agentFinishedOn }],
      [TELEGRAM, { categories: agentFinishedOn }],
    ]);

    await deliver(finishedIntent());

    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith({
      cfg,
      channel: "slack",
      to: "user:U1",
      accountId: "work",
      skipQueue: true,
      payloads: [
        {
          text: "Agent finished\nAn agent completed its response.\nhttps://claw.example/chat/research/thread%2E1",
          presentation: {
            title: "Agent finished",
            titleUrl: "https://claw.example/chat/research/thread%2E1",
            blocks: [{ type: "text", text: "An agent completed its response." }],
          },
          presentationTextMode: "fallback",
        },
      ],
    });
  });

  it.each([
    { state: "pending", send: true },
    { state: "answered", send: false },
  ])(
    "only hands off a detailed peer approval DM if it is still pending ($state)",
    async ({ send }) => {
      link("alice", SLACK);
      const memberAccountId = "synthetic-peer-approver";
      mocks.memberAccountId = memberAccountId;
      setOpenClawIdMemberAccountLookup((id) => id === memberAccountId);
      onTestFinished(() => setOpenClawIdMemberAccountLookup(undefined));
      enable("alice", [
        [
          SLACK,
          {
            enabled: true,
            categories: { agentQuestion: true },
            detailLevel: "detailed",
            sessionScope: "all",
          },
        ],
      ]);
      const preparing = createDeferred();
      const summary = createDeferred<string>();
      const questionConfig: OpenClawConfig = {
        gateway: {
          publicOrigin: "https://claw.example",
          roles: {
            definitions: {
              member: {
                sessions: { others: "none" },
                agents: "*",
                scopes: ["operator.read", "operator.questions"],
              },
            },
          },
        },
      };
      const delivery = createNotificationDelivery(
        [createChannelNotificationDestination({ getRuntimeConfig: () => questionConfig })],
        () => {
          preparing.resolve();
          return summary.promise;
        },
      );
      const { question, answer } = startPeerApprovalForNotification((event, payload, opts) =>
        delivery.handleEvent(event, payload, opts),
      );
      await preparing.promise;
      expect(mocks.send).not.toHaveBeenCalled();
      if (!send) {
        await answer();
      }
      // The destination awaits this same promise first and hands off synchronously on resume.
      const afterSummaryHandoff = summary.promise.then(() =>
        mocks.send.mock.calls.map(([params]) => params),
      );
      summary.resolve("Pick a drink.");

      expect(await afterSummaryHandoff).toEqual(
        send
          ? [
              expect.objectContaining({
                channel: "slack",
                to: "user:U1",
                payloads: [
                  expect.objectContaining({
                    text: expect.stringContaining(
                      `Pick a drink.\nhttps://claw.example/ask/${question.id}`,
                    ),
                  }),
                ],
              }),
            ]
          : [],
      );
    },
  );

  it("never sends without a direct-message target", async () => {
    link("alice", SLACK, TELEGRAM);
    enable("alice", [
      [SLACK, { enabled: true, categories: agentFinishedOn }],
      [TELEGRAM, { enabled: true, categories: agentFinishedOn }],
    ]);
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) =>
      senderId === "U1" ? { kind: "unreachable", reason: "bot-only user" } : undefined,
    );

    await deliver(finishedIntent());

    expect(mocks.resolveDirectTarget).toHaveBeenCalledTimes(2);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("skips only the conversation the run's own reply went to", async () => {
    link("alice", SLACK, TELEGRAM);
    enable("alice", [
      [SLACK, { enabled: true, categories: agentFinishedOn }],
      [TELEGRAM, { enabled: true, categories: agentFinishedOn }],
    ]);
    mocks.sessions.set("agent:research:thread.1", {
      target: {
        entry: {
          delivery: {
            kind: "external",
            context: { channel: "slack", accountId: "work", to: "user:U1" },
          },
        },
      },
      membership: new Set(),
    });

    await deliver(
      finishedIntent({ replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" } }),
    );
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);

    mocks.send.mockClear();
    await deliver(
      finishedIntent({
        replyOrigin: { channel: "slack", accountId: "work", to: "team:T1:user:U1" },
      }),
    );
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);

    mocks.send.mockClear();
    await deliver(
      finishedIntent({ replyOrigin: { channel: "slack", accountId: "work", to: "channel:C1" } }),
    );
    expect(
      mocks.send.mock.calls.map(([call]) => call.channel).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["slack", "telegram"]);

    mocks.send.mockClear();
    await deliver(finishedIntent());
    expect(
      mocks.send.mock.calls.map(([call]) => call.channel).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["slack", "telegram"]);
  });

  it("skips a person who is viewing the session", async () => {
    link("alice", SLACK);
    enable("alice", [[SLACK, { enabled: true, categories: agentFinishedOn }]]);

    await deliver(finishedIntent(), { viewed: true });

    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("stops when the link was removed after settings were read", async () => {
    link("alice", SLACK);
    enable("alice", [[SLACK, { enabled: true, categories: agentFinishedOn }]]);
    mocks.linkOwners.set(JSON.stringify(["slack", "work", "U1"]), undefined);

    await deliver(finishedIntent());

    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("stops when the person lost session access", async () => {
    link("alice", SLACK);
    enable("alice", [[SLACK, { enabled: true, categories: agentFinishedOn }]]);

    await deliver(finishedIntent({ canReceive: () => false }));

    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("fails closed without a named role that grants the scopes", async () => {
    link("alice", SLACK);
    enable("alice", [[SLACK, { enabled: true, categories: agentFinishedOn }]]);
    const unenforced = { gateway: { publicOrigin: "https://claw.example" } } as OpenClawConfig;

    await deliver(finishedIntent(), { getRuntimeConfig: () => unenforced });
    await deliver(finishedIntent({ requiredScopes: ["operator.admin"] }));

    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("honours category switches and quiet hours", async () => {
    link("alice", SLACK);
    enable("alice", [[SLACK, { enabled: true }]]);
    await deliver(finishedIntent());

    enable("alice", [
      [
        SLACK,
        {
          enabled: true,
          categories: agentFinishedOn,
          quietHours: { enabled: true, startMinute: 0, endMinute: 1439, timeZone: "UTC" },
        },
      ],
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));
    try {
      await deliver(finishedIntent());
    } finally {
      vi.useRealTimers();
    }

    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("logs a refused send once without retrying", async () => {
    link("alice", TELEGRAM);
    enable("alice", [[TELEGRAM, { enabled: true, categories: agentFinishedOn }]]);
    mocks.send.mockResolvedValue({ status: "failed", error: new Error("bot was never started") });

    await deliver(finishedIntent());

    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the channel's reason for a refused DM until a send succeeds", async () => {
    const BLOCKED = { channelId: "telegram", accountId: "ops", senderId: "77" };
    link("alice", BLOCKED);
    enable("alice", [[BLOCKED, { enabled: true, categories: agentFinishedOn }]]);
    const refusal = new Error("403: Forbidden: bot can't initiate conversation with a user");
    mocks.send.mockResolvedValue({ status: "failed", error: refusal });
    mocks.describeDirectSendFailure.mockImplementation(({ error }) =>
      error === refusal ? "Open the bot and press Start." : undefined,
    );

    await deliver(finishedIntent());
    await deliver(finishedIntent());

    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.describeDirectSendFailure).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "ops", error: refusal }),
    );
    expect(readChannelNotificationUnreachableReason(cfg, BLOCKED)).toBe(
      "Open the bot and press Start.",
    );

    mocks.send.mockResolvedValue({ status: "sent", results: [], receipt: {} });
    await deliver(finishedIntent());

    expect(readChannelNotificationUnreachableReason(cfg, BLOCKED)).toBeUndefined();
  });

  it("reports a linked id that has no direct-message target", () => {
    mocks.resolveDirectTarget.mockReturnValueOnce({
      kind: "unreachable",
      reason: "Use the numeric user id.",
    });
    expect(readChannelNotificationUnreachableReason(cfg, { ...TELEGRAM, senderId: "@alice" })).toBe(
      "Use the numeric user id.",
    );
  });

  it("skips the Telegram DM a reply went to when the channel spells it differently", async () => {
    const PREFIXED = { ...TELEGRAM, senderId: "tg:42" };
    link("alice", SLACK, PREFIXED);
    enable("alice", [
      [SLACK, { enabled: true, categories: agentFinishedOn }],
      [PREFIXED, { enabled: true, categories: agentFinishedOn }],
    ]);
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) =>
      senderId === "tg:42"
        ? { kind: "direct", to: "42" }
        : { kind: "direct", to: `user:${senderId}` },
    );
    mocks.normalizeTarget.mockImplementation((raw: string) =>
      raw.startsWith("user:") ? undefined : `telegram:${raw.replace(/^(?:telegram|tg):/, "")}`,
    );

    await deliver(
      finishedIntent({
        replyOrigin: { channel: "telegram", accountId: "default", to: "telegram:42" },
      }),
    );
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["slack"]);

    mocks.send.mockClear();
    await deliver(
      finishedIntent({
        replyOrigin: { channel: "telegram", accountId: "default", to: "telegram:-1001:topic:7" },
      }),
    );
    expect(
      mocks.send.mock.calls
        .map(([call]) => call.channel)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(["slack", "telegram"]);

    mocks.send.mockClear();
    await deliver(
      finishedIntent({ replyOrigin: { channel: "telegram", accountId: "ops", to: "telegram:42" } }),
    );
    expect(
      mocks.send.mock.calls
        .map(([call]) => call.channel)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(["slack", "telegram"]);
  });

  it("applies each account's session scope to session news, never to mentions", async () => {
    link("alice", SLACK);
    link("bob", TELEGRAM);
    enable("alice", [[SLACK, { enabled: true, categories: { agentFinished: true } }]]);
    enable("bob", [
      [TELEGRAM, { enabled: true, categories: { agentFinished: true, humanMentioned: true } }],
    ]);
    labelSession("Login fix");
    mocks.residentEntry = { owner: { actor: { type: "human", id: "alice" } } };

    await deliver(finishedIntent({ sessionScoped: true }));
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["slack"]);

    mocks.send.mockClear();
    enable("bob", [
      [TELEGRAM, { enabled: true, sessionScope: "all", categories: { agentFinished: true } }],
    ]);
    await deliver(finishedIntent({ sessionScoped: true }));
    expect(
      mocks.send.mock.calls.map(([call]) => call.channel).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["slack", "telegram"]);

    mocks.send.mockClear();
    enable("bob", [[TELEGRAM, { enabled: true, categories: { humanMentioned: true } }]]);
    await deliver(
      finishedIntent({
        category: "human-mentioned",
        recipient: { profileId: "bob", prepare: async () => {}, isCurrent: () => true },
      }),
    );
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);
  });

  it("reaches only the targeted recipient", async () => {
    link("alice", SLACK);
    link("bob", TELEGRAM);
    enable("alice", [[SLACK, { enabled: true, categories: { humanMentioned: true } }]]);
    enable("bob", [[TELEGRAM, { enabled: true, categories: { humanMentioned: true } }]]);

    await deliver(
      finishedIntent({
        category: "human-mentioned",
        recipient: { profileId: "bob", prepare: async () => {}, isCurrent: () => true },
      }),
    );

    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]![0]).toMatchObject({ channel: "telegram" });
  });

  describe("detail levels", () => {
    const readSummary = vi.fn<() => Promise<string | undefined>>();
    const summarized = () =>
      finishedIntent({ labelsSession: true, readSummary: () => readSummary() });

    beforeEach(() => {
      readSummary.mockResolvedValue("Fixed the login redirect. Nothing is needed from you.");
    });

    it("titles with the session label, else the agent's name, never at private", async () => {
      link("alice", SLACK);
      enable("alice", [
        [SLACK, { enabled: true, categories: agentFinishedOn, detailLevel: "identified" }],
      ]);
      const named = {
        ...cfg,
        agents: { entries: { research: { identity: { name: "Caius" } } } },
      } as OpenClawConfig;

      await deliver(finishedIntent({ labelsSession: true }), { getRuntimeConfig: () => named });
      labelSession("Fix login");
      await deliver(finishedIntent({ labelsSession: true }), { getRuntimeConfig: () => named });
      enable("alice", [[SLACK, { enabled: true, categories: agentFinishedOn }]]);
      await deliver(finishedIntent({ labelsSession: true }), { getRuntimeConfig: () => named });

      const [byAgent, bySession, generic] = mocks.send.mock.calls.map(([call]) => call.payloads[0]);
      expect(byAgent.text).toBe(
        "Caius\nFinished its response.\nhttps://claw.example/chat/research/thread%2E1",
      );
      expect(bySession.presentation).toEqual({
        title: "Fix login",
        titleUrl: "https://claw.example/chat/research/thread%2E1",
        blocks: [{ type: "text", text: "Finished its response." }],
      });
      expect(generic.text).toBe(
        "Agent finished\nAn agent completed its response.\nhttps://claw.example/chat/research/thread%2E1",
      );
    });

    it("summarizes once for every detailed recipient and never for private ones", async () => {
      link("alice", SLACK);
      link("bob", TELEGRAM);
      enable("alice", [
        [SLACK, { enabled: true, categories: agentFinishedOn, detailLevel: "detailed" }],
      ]);
      enable("bob", [[TELEGRAM, { enabled: true, categories: agentFinishedOn }]]);
      mocks.send.mockImplementation(async () => ({ status: "sent", results: [], receipt: {} }));

      await deliver(summarized());

      expect(readSummary).toHaveBeenCalledTimes(1);
      const byChannel = Object.fromEntries(
        mocks.send.mock.calls.map(([call]) => [call.channel, call.payloads[0].text]),
      );
      expect(byChannel).toEqual({
        slack:
          "research\nFixed the login redirect. Nothing is needed from you.\nhttps://claw.example/chat/research/thread%2E1",
        telegram:
          "Agent finished\nAn agent completed its response.\nhttps://claw.example/chat/research/thread%2E1",
      });
    });

    it("skips the summary when only private and identified recipients remain", async () => {
      link("alice", SLACK);
      enable("alice", [
        [SLACK, { enabled: true, categories: agentFinishedOn, detailLevel: "identified" }],
      ]);

      await deliver(summarized());

      expect(readSummary).not.toHaveBeenCalled();
      expect(mocks.send).toHaveBeenCalledOnce();
    });

    it("sends the identified copy when no summary arrives", async () => {
      readSummary.mockResolvedValue(undefined);
      link("alice", SLACK);
      enable("alice", [
        [SLACK, { enabled: true, categories: agentFinishedOn, detailLevel: "detailed" }],
      ]);

      await deliver(summarized());

      expect(readSummary).toHaveBeenCalledTimes(1);
      expect(mocks.send.mock.calls[0]![0].payloads[0].text).toBe(
        "research\nFinished its response.\nhttps://claw.example/chat/research/thread%2E1",
      );
    });

    it("does not summarize for a recipient who lost access", async () => {
      link("alice", SLACK);
      enable("alice", [
        [SLACK, { enabled: true, categories: agentFinishedOn, detailLevel: "detailed" }],
      ]);

      await deliver({ ...summarized(), canReceive: () => false });

      expect(readSummary).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    });
  });

  describe("approvals", () => {
    const record = (overrides: Partial<ExecApprovalRecord> = {}) =>
      ({
        id: "approval-1",
        request: { agentId: "research", sessionKey: "agent:research:thread.1" },
        requestedByProfileId: "alice",
        requestedByDeviceId: "alice-laptop",
        requestedByClientId: "openclaw-control-ui",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        ...overrides,
      }) as unknown as ExecApprovalRecord;

    beforeEach(() => {
      link("alice", SLACK);
      enable("alice", [[SLACK, { enabled: true, categories: { approvalRequested: true } }]]);
    });

    it("sends a request alert with the approval link", async () => {
      const destination = createChannelNotificationDestination({ getRuntimeConfig: () => cfg });

      expect(await destination.handleApprovalRequested(record(), "exec")).toBe(true);
      expect(mocks.send.mock.calls[0]![0].payloads[0].text).toBe(
        "Approval requested\nReview this request in OpenClaw.\nhttps://claw.example/approve/approval-1",
      );
    });

    it("alerts only the requesting person unless the role is administrative", async () => {
      link("bob", TELEGRAM);
      enable("bob", [[TELEGRAM, { enabled: true, categories: { approvalRequested: true } }]]);
      const destination = createChannelNotificationDestination({ getRuntimeConfig: () => cfg });

      expect(await destination.handleApprovalRequested(record(), "exec")).toBe(true);
      expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["slack"]);

      mocks.send.mockClear();
      expect(
        await destination.handleApprovalRequested(
          record({ approvalReviewerDeviceIds: ["reviewer-phone"] } as Partial<ExecApprovalRecord>),
          "exec",
        ),
      ).toBe(false);

      const admins = {
        ...cfg,
        gateway: {
          ...cfg.gateway,
          roles: {
            default: "admin",
            definitions: {
              admin: {
                sessions: { others: "write" },
                agents: "*",
                scopes: ["operator.read", "operator.approvals", "operator.admin"],
              },
            },
          },
        },
      } as unknown as OpenClawConfig;
      const adminDestination = createChannelNotificationDestination({
        getRuntimeConfig: () => admins,
      });
      expect(await adminDestination.handleApprovalRequested(record(), "exec")).toBe(true);
      expect(
        mocks.send.mock.calls
          .map(([call]) => call.channel)
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(["slack", "telegram"]);
    });

    it("skips a DM that approval forwarding already targets", async () => {
      const forwarding = (exec: Record<string, unknown>) =>
        ({ ...cfg, approvals: { exec: { enabled: true, ...exec } } }) as OpenClawConfig;
      const send = async (exec: Record<string, unknown>) =>
        createChannelNotificationDestination({
          getRuntimeConfig: () => forwarding(exec),
        }).handleApprovalRequested(record(), "exec");

      expect(await send({ mode: "targets", targets: [{ channel: "slack", to: "U1" }] })).toBe(
        false,
      );
      expect(
        await send({ mode: "both", targets: [{ channel: "slack", to: "team:T1:user:U1" }] }),
      ).toBe(false);
      expect(mocks.send).not.toHaveBeenCalled();
      expect(await send({ targets: [{ channel: "slack", to: "U1" }] })).toBe(true);
      expect(
        await send({
          mode: "targets",
          agentFilter: ["ops"],
          targets: [{ channel: "slack", to: "U1" }],
        }),
      ).toBe(true);
    });

    it("skips an account whose native approval handler delivers approvals", async () => {
      mocks.nativeRoute.mockReturnValue(true);
      const destination = createChannelNotificationDestination({ getRuntimeConfig: () => cfg });

      expect(await destination.handleApprovalRequested(record(), "plugin")).toBe(false);
      expect(mocks.nativeRoute).toHaveBeenCalledWith(undefined, {
        approvalKind: "plugin",
        channel: "slack",
        accountId: "work",
      });
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it("skips the chat the request came from and resolved requests", async () => {
      const destination = createChannelNotificationDestination({ getRuntimeConfig: () => cfg });
      const fromSlack = record({
        request: {
          agentId: "research",
          turnSourceChannel: "slack",
          turnSourceAccountId: "work",
        },
      } as Partial<ExecApprovalRecord>);

      expect(await destination.handleApprovalRequested(fromSlack, "exec")).toBe(false);
      expect(
        await destination.handleApprovalRequested(record({ resolvedAtMs: Date.now() }), "exec"),
      ).toBe(false);
      expect(mocks.send).not.toHaveBeenCalled();
    });
  });

  it("reads account defaults from the Web Push user preferences", async () => {
    link("alice", SLACK);
    enable("alice", [[SLACK, { enabled: true }]]);
    mocks.preferences.set(
      WEB_PUSH_USER_PREFERENCES_KEY,
      new Map([["alice", { categories: { agentFinished: true }, detailLevel: "identified" }]]),
    );

    await deliver(finishedIntent());

    expect(mocks.send.mock.calls[0]![0].payloads[0].text).toContain(
      "An agent completed its response.",
    );
    expect(mocks.send.mock.calls[0]![0].payloads[0].text).not.toContain("research:");
  });

  describe("OpenClaw ID owner alerts", () => {
    const browserRequest = {
      kind: "browser-request",
      id: "browser:member:request-1",
      accountId: "member",
      browser: "Safari on iOS",
      name: "Josh",
      email: "josh@example.test",
    } as const;
    const ownerIntent = (
      item: Parameters<typeof openclawIdAttentionIntent>[0]["item"] = browserRequest,
      state: { owner?: boolean; current?: boolean } = {},
    ) =>
      openclawIdAttentionIntent({
        item,
        ownerProfileId: "alice",
        isOwnerCurrent: () => state.owner !== false,
        isCurrent: () => state.current !== false,
      });

    beforeEach(() => {
      link("alice", SLACK);
      link("bob", TELEGRAM);
      enable("alice", [[SLACK, { enabled: true }]]);
      enable("bob", [[TELEGRAM, { enabled: true }]]);
    });

    it("alerts only the claw owner's person, with private copy and the approval link", async () => {
      await deliver(ownerIntent());

      expect(mocks.send).toHaveBeenCalledOnce();
      expect(mocks.send.mock.calls[0]![0]).toMatchObject({
        channel: "slack",
        payloads: [
          {
            text: "Browser sign-in waiting for approval\nOpenClaw ID needs your approval.\nhttps://claw.example/?openclawId=approve-browser",
          },
        ],
      });
    });

    it("ignores the agent filter, which owner alerts are not about", async () => {
      mocks.preferences.set(
        WEB_PUSH_USER_PREFERENCES_KEY,
        new Map([["alice", { agentIds: ["research"] }]]),
      );

      await deliver(ownerIntent());

      expect(mocks.send).toHaveBeenCalledOnce();
    });

    it.each([
      {
        item: browserRequest,
        title: "OpenClaw ID: Review browser sign-in requests",
        body: "Josh (josh@example.test) is asking to sign in from Safari on iOS.",
        url: "https://claw.example/?openclawId=approve-browser",
      },
      {
        item: {
          kind: "member-join",
          id: "member:synthetic:1",
          name: "Fixture Rowan",
          email: "fixture.rowan@example.test",
        },
        title: "OpenClaw ID: Review join requests in Remote access",
        body: "Fixture Rowan (fixture.rowan@example.test) is asking to join.",
        url: "https://claw.example/access",
      },
      {
        item: { kind: "node-join", id: "node:synthetic:1", name: "Fixture Ash Node" },
        title: "OpenClaw ID: Review join requests in Remote access",
        body: "Fixture Ash Node is asking to join as a node.",
        url: "https://claw.example/access",
      },
    ] as const)(
      "labels identified $item.kind copy with its review queue",
      async ({ item, title, body, url }) => {
        enable("alice", [[SLACK, { enabled: true, detailLevel: "identified" }]]);

        await deliver(ownerIntent(item));

        expect(mocks.send).toHaveBeenCalledOnce();
        expect(mocks.send.mock.calls[0]![0].payloads[0]).toEqual({
          text: [title, body, url].join("\n"),
          presentation: { title, titleUrl: url, blocks: [{ type: "text", text: body }] },
          presentationTextMode: "fallback",
        });
      },
    );

    it.each([
      ["keys_missing", "Remote access is off: a key file is missing."],
      ["key_mismatch", "Remote access is off: a key file doesn't match."],
      ["binding_superseded", "Newer keys are in use for this claw."],
    ] as const)(
      "points %s recovery to the local account menu without changing private copy",
      async (reason, cause) => {
        const matrix = {
          channelId: "matrix",
          accountId: "default",
          senderId: "@owner:example.test",
        };
        link("alice", matrix);
        const titleUrl = "https://claw.example/?openclawId=move-keys";
        for (const detailLevel of ["private", "identified", "detailed"]) {
          enable("alice", [[matrix, { enabled: true, detailLevel }]]);
          mocks.send.mockClear();

          await deliver(ownerIntent({ kind: "keys", id: `keys:claw:${reason}`, reason }));

          const title =
            detailLevel === "private" ? "OpenClaw ID remote access needs attention" : "OpenClaw ID";
          const body =
            detailLevel === "private"
              ? "OpenClaw ID needs your attention."
              : `${cause} On the computer running OpenClaw, open the Control UI and choose “Move to new keys” from the account menu.`;
          expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              channel: "matrix",
              payloads: [
                {
                  text: `${title}\n${body}\n${titleUrl}`,
                  presentation: { title, titleUrl, blocks: [{ type: "text", text: body }] },
                  presentationTextMode: "fallback",
                },
              ],
            }),
          );
        }
      },
    );

    it("fails closed once the owner account changed or the request is gone", async () => {
      await deliver(ownerIntent(browserRequest, { owner: false }));
      await deliver(ownerIntent(browserRequest, { current: false }));
      await deliver(
        openclawIdAttentionIntent({
          item: browserRequest,
          ownerProfileId: undefined,
          isOwnerCurrent: () => true,
          isCurrent: () => true,
        }),
      );

      expect(mocks.send).not.toHaveBeenCalled();
    });

    it("sends account security alerts by default and honours the category switch", async () => {
      const recoveryUse = {
        kind: "recovery-use",
        id: "recovery:claw:3:iroh:peer",
        accountId: "member",
        peerKey: "iroh:peer",
        memberName: "Josh",
        deviceLabel: "Firefox on Linux",
      } as const;
      enable("alice", [[SLACK, { enabled: true, detailLevel: "detailed" }]]);

      await deliver(ownerIntent(recoveryUse));
      expect(mocks.send.mock.calls[0]![0].payloads[0].text).toBe(
        "OpenClaw ID\nJosh used a recovery kit to set up Firefox on Linux.\nhttps://claw.example/access?member=member&device=iroh%3Apeer",
      );

      mocks.send.mockClear();
      enable("alice", [[SLACK, { enabled: true, categories: { accountSecurity: false } }]]);
      await deliver(ownerIntent(recoveryUse));
      expect(mocks.send).not.toHaveBeenCalled();
    });
  });

  it("delivers scheduled-task-finished to opted-in chat apps while matching confirmed DM threads", async () => {
    link("alice", SLACK, TELEGRAM);
    enable("alice", [
      [
        SLACK,
        { enabled: true, categories: { scheduledTaskFinished: true }, detailLevel: "identified" },
      ],
      [TELEGRAM, { enabled: true, categories: { scheduledTaskFinished: true } }],
    ]);
    mocks.sessions.set("agent:research:main", {
      target: {
        entry: {
          delivery: {
            kind: "external",
            context: { channel: "slack", accountId: "work", to: "user:U1" },
          },
        },
      },
      membership: new Set(),
    });
    const intent: NotificationIntent = {
      category: "scheduled-task-finished",
      title: "Automation finished",
      body: "Check Automations in OpenClaw.",
      identifiedBody: "Daily Briefing finished. Check Automations in OpenClaw.",
      tag: "openclaw-cron-finished-daily-run-1",
      path: "automations?job=daily&run=run-1",
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      requiredScopes: ["operator.read"],
      urgency: "normal",
      canReceive: () => true,
      replyOrigins: [{ channel: "telegram", accountId: "default", to: "user:42" }],
    };

    await deliver(intent);
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["slack"]);
    expect(mocks.send.mock.calls[0]![0].payloads[0].text).toBe(
      "research\nDaily Briefing finished. Check Automations in OpenClaw.\nhttps://claw.example/automations?job=daily&run=run-1",
    );

    mocks.send.mockClear();
    await deliver({
      ...intent,
      replyOrigins: [
        { channel: "telegram", accountId: "default", to: "user:42", threadId: "topic-7" },
      ],
    });
    expect(
      mocks.send.mock.calls
        .map(([call]) => call.channel)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(["slack", "telegram"]);

    mocks.send.mockClear();
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) =>
      senderId === "42"
        ? { kind: "direct", to: "user:42", threadId: "topic-7" }
        : { kind: "direct", to: `user:${senderId}` },
    );
    await deliver({
      ...intent,
      replyOrigins: [
        { channel: "telegram", accountId: "default", to: "user:42", threadId: "topic-7" },
      ],
    });
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["slack"]);

    mocks.send.mockClear();
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) => ({
      kind: "direct",
      to: `user:${senderId}`,
    }));
    enable("alice", [[SLACK, { enabled: true }]]);
    await deliver({ ...intent, replyOrigins: undefined });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("deduplicates Slack DM channel receipts against linked user targets while retaining thread matching", async () => {
    link("alice", SLACK, TELEGRAM);
    enable("alice", [
      [
        SLACK,
        { enabled: true, categories: { scheduledTaskFinished: true }, detailLevel: "identified" },
      ],
      [TELEGRAM, { enabled: true, categories: { scheduledTaskFinished: true } }],
    ]);
    mocks.normalizeTarget.mockImplementation((raw: string) => {
      const trimmed = raw.trim();
      if (/^team:/i.test(trimmed)) {
        return trimmed.toLowerCase();
      }
      if (/^user:/i.test(trimmed)) {
        return `user:${trimmed.slice(5).toLowerCase()}`;
      }
      if (/^channel:/i.test(trimmed)) {
        return `channel:${trimmed.slice(8).toLowerCase()}`;
      }
      if (/^[UW][A-Z0-9]+$/.test(trimmed)) {
        return `user:${trimmed.toLowerCase()}`;
      }
      return `channel:${trimmed.toLowerCase()}`;
    });
    mocks.resolveOutboundSessionRoute.mockImplementation(
      async ({ target, threadId }: { target: string; threadId?: string | number | null }) => {
        const normalizedThread =
          threadId === undefined || threadId === null ? undefined : String(threadId);
        const directRoute = (peerId: string, to: string) => ({
          sessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
          baseSessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
          chatType: "direct" as const,
          peer: { kind: "direct" as const, id: peerId },
          from: `slack:${peerId}`,
          to,
          ...(normalizedThread ? { threadId: normalizedThread } : {}),
        });
        const map: Record<string, ReturnType<typeof directRoute> | null> = {
          D123: directRoute("U1", "user:U1"),
          "channel:D123": directRoute("U1", "user:U1"),
          "user:U1": directRoute("U1", "user:U1"),
          "team:T1:user:U1": directRoute("team:T1:user:U1", "team:T1:user:U1"),
          "team:T2:channel:D123": directRoute("team:T2:user:U1", "team:T2:user:U1"),
          D999: directRoute("U9", "user:U9"),
          D0NOUSER: null,
        };
        if (target === "C123") {
          return {
            sessionKey: "agent:research:slack:channel:c123",
            baseSessionKey: "agent:research:slack:channel:c123",
            chatType: "channel" as const,
            peer: { kind: "channel" as const, id: "C123" },
            from: "slack:channel:C123",
            to: "channel:C123",
            ...(normalizedThread ? { threadId: normalizedThread } : {}),
          };
        }
        return map[target] ?? null;
      },
    );
    const intent: NotificationIntent = {
      category: "scheduled-task-finished",
      title: "Automation finished",
      body: "Check Automations in OpenClaw.",
      identifiedBody: "Daily Briefing finished. Check Automations in OpenClaw.",
      tag: "openclaw-cron-finished-slack-dm-1",
      path: "automations?job=daily&run=run-1",
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      requiredScopes: ["operator.read"],
      urgency: "normal",
      canReceive: () => true,
    };

    await deliver({
      ...intent,
      replyOrigins: [{ channel: "slack", accountId: "work", to: "D123" }],
    });
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);
    expect(mocks.resolveOutboundSessionRoute).toHaveBeenCalledWith({
      cfg,
      agentId: "research",
      accountId: "work",
      target: "D123",
    });

    mocks.send.mockClear();
    mocks.resolveOutboundSessionRoute.mockClear();
    await deliver({
      ...intent,
      replyOrigins: [
        { channel: "slack", accountId: "work", to: "D123", threadId: "1712345678.000100" },
      ],
    });
    expect(
      mocks.send.mock.calls
        .map(([call]) => call.channel)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(["slack", "telegram"]);
    expect(mocks.resolveOutboundSessionRoute).not.toHaveBeenCalled();

    mocks.send.mockClear();
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) =>
      senderId === "U1"
        ? { kind: "direct", to: "user:U1", threadId: "1712345678.000100" }
        : { kind: "direct", to: `user:${senderId}` },
    );
    await deliver({
      ...intent,
      replyOrigins: [
        { channel: "slack", accountId: "work", to: "D123", threadId: "1712345678.000100" },
      ],
    });
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);

    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) => ({
      kind: "direct",
      to: `user:${senderId}`,
    }));
    for (const nonMatchingTo of ["D999", "C123", "D0NOUSER"]) {
      mocks.send.mockClear();
      await deliver({
        ...intent,
        replyOrigins: [{ channel: "slack", accountId: "work", to: nonMatchingTo }],
      });
      expect(
        mocks.send.mock.calls
          .map(([call]) => call.channel)
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(["slack", "telegram"]);
    }

    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) => ({
      kind: "direct",
      to: senderId.startsWith("team:") ? senderId : `team:T1:user:${senderId}`,
    }));
    mocks.send.mockClear();
    await deliver({
      ...intent,
      replyOrigins: [{ channel: "slack", accountId: "work", to: "D123" }],
    });
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);

    mocks.send.mockClear();
    await deliver({
      ...intent,
      replyOrigins: [{ channel: "slack", accountId: "work", to: "team:T2:channel:D123" }],
    });
    expect(
      mocks.send.mock.calls
        .map(([call]) => call.channel)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(["slack", "telegram"]);
  });

  it("deduplicates Slack Enterprise announcements projected from bare DM channel receipts", async () => {
    const { sendCronAnnouncePayloadStrict } = await import("../cron/delivery.js");
    const enterpriseSlackT1 = {
      channelId: "slack",
      accountId: "enterprise",
      senderId: "team:T1:user:U1",
    };
    const enterpriseSlackT2 = {
      channelId: "slack",
      accountId: "enterprise",
      senderId: "team:T2:user:U1",
    };
    link("alice", enterpriseSlackT1, enterpriseSlackT2);
    enable("alice", [
      [
        enterpriseSlackT1,
        {
          enabled: true,
          categories: { scheduledTaskFinished: true },
          detailLevel: "private",
        },
      ],
      [
        enterpriseSlackT2,
        {
          enabled: true,
          categories: { scheduledTaskFinished: true },
          detailLevel: "private",
        },
      ],
    ]);
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) => ({
      kind: "direct",
      to: senderId,
    }));
    mocks.normalizeTarget.mockImplementation((raw: string) => raw.trim().toLowerCase());
    mocks.resolveOutboundSessionRoute.mockImplementation(async ({ target }: { target: string }) => {
      if (!target.startsWith("team:")) {
        throw new Error("unsupported_enterprise_slack_delivery");
      }
      const match = /^team:(T\d+):(channel|user):([DU]\d+)$/i.exec(target.trim());
      if (!match?.[1] || !match[2] || !match[3]) {
        return null;
      }
      const teamId = match[1].toUpperCase();
      const kind = match[2].toLowerCase();
      const id = match[3].toUpperCase();
      const peerId =
        kind === "channel" && id === "D123"
          ? `team:${teamId}:user:U1`
          : `team:${teamId}:user:${id}`;
      return {
        sessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
        baseSessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
        chatType: "direct" as const,
        peer: { kind: "direct" as const, id: peerId },
        from: `slack:${peerId}`,
        to: peerId,
      };
    });

    const receipts: Array<{
      channel: string;
      accountId?: string;
      to?: string;
      threadId?: string | number;
    }> = [];
    mocks.send.mockImplementationOnce(
      async (
        params: { onDeliveryResult?: (result: unknown) => void },
        _target?: unknown,
        _queueContext?: unknown,
        _sessionGeneration?: unknown,
        _admittedReasoning?: unknown,
        onConfirmed?: (confirmed: boolean) => void,
      ) => {
        const part = {
          platformMessageId: "1700.1",
          kind: "text" as const,
          index: 0,
          raw: {
            channel: "slack",
            messageId: "1700.1",
            channelId: "D123",
            target: { kind: "channel" as const, id: "team:T1:channel:D123" },
          },
        };
        params.onDeliveryResult?.({
          channel: "slack",
          messageId: "1700.1",
          target: { kind: "channel", id: "D123" },
          receipt: {
            primaryPlatformMessageId: "1700.1",
            platformMessageIds: ["1700.1"],
            parts: [part],
            sentAt: Date.now(),
          },
        });
        onConfirmed?.(true);
        return { status: "sent", results: [], payloadOutcomes: [] };
      },
    );
    const announced = await sendCronAnnouncePayloadStrict({
      deps: {},
      cfg,
      agentId: "research",
      jobId: "enterprise-daily",
      target: { channel: "slack", accountId: "enterprise", to: "team:T1:user:U1" },
      payload: { text: "Enterprise daily report ready." },
      abortSignal: new AbortController().signal,
      onDeliveryReceipt: (receipt) => receipts.push(receipt),
    });
    expect(announced.status).toBe("sent");
    expect(receipts).toEqual([
      expect.objectContaining({
        channel: "slack",
        accountId: "enterprise",
        to: "team:T1:channel:D123",
      }),
    ]);

    mocks.send.mockClear();
    await deliver({
      category: "scheduled-task-finished",
      title: "Automation finished",
      body: "Check Automations in OpenClaw.",
      identifiedBody: "Enterprise Daily finished. Check Automations in OpenClaw.",
      tag: "openclaw-cron-finished-slack-enterprise-1",
      path: "automations?job=enterprise-daily&run=run-1",
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      requiredScopes: ["operator.read"],
      urgency: "normal",
      canReceive: () => true,
      replyOrigins: receipts.map((receipt) => ({
        channel: receipt.channel,
        accountId: receipt.accountId,
        to: receipt.to,
      })),
    });

    expect(mocks.send.mock.calls.map(([call]) => call.to)).toEqual(["team:T2:user:U1"]);
    expect(mocks.resolveOutboundSessionRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "enterprise",
        target: "team:T1:channel:D123",
      }),
    );
  });

  it("delivers unrelated channels immediately while a Slack DM duplicate lookup is pending", async () => {
    link("alice", SLACK, TELEGRAM);
    enable("alice", [
      [
        SLACK,
        {
          enabled: true,
          categories: { scheduledTaskFinished: true, agentFinished: true },
          detailLevel: "detailed",
        },
      ],
      [
        TELEGRAM,
        {
          enabled: true,
          categories: { scheduledTaskFinished: true, agentFinished: true },
          detailLevel: "private",
        },
      ],
    ]);
    mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) => ({
      kind: "direct",
      to: senderId === "42" ? "42" : `user:${senderId}`,
    }));
    const directRoute = (peerId: string) => ({
      sessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
      baseSessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
      chatType: "direct" as const,
      peer: { kind: "direct" as const, id: peerId },
      from: `slack:${peerId}`,
      to: `user:${peerId}`,
    });

    const firstLookupStarted = createDeferred<void>();
    const firstLookupGate = createDeferred<ReturnType<typeof directRoute> | null>();
    mocks.resolveOutboundSessionRoute.mockImplementation(async ({ target }: { target: string }) => {
      if (target === "D123") {
        firstLookupStarted.resolve();
        return await firstLookupGate.promise;
      }
      if (target === "user:U1") {
        return directRoute("U1");
      }
      return null;
    });
    const destination = createChannelNotificationDestination({
      getRuntimeConfig: () => cfg,
    });
    const skippedSummary = vi.fn(async () => "Should not summarize for duplicate Slack only.");
    const firstDelivery = destination.deliver({
      category: "scheduled-task-finished",
      title: "Automation finished",
      body: "Check Automations in OpenClaw.",
      identifiedBody: "Daily Briefing finished. Check Automations in OpenClaw.",
      tag: "openclaw-cron-finished-nonblocking-1",
      path: "automations?job=daily&run=run-1",
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      requiredScopes: ["operator.read"],
      urgency: "normal",
      canReceive: () => true,
      readSummary: skippedSummary,
      replyOrigins: [{ channel: "slack", accountId: "work", to: "D123" }],
    });

    await firstLookupStarted.promise;
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);
    expect(skippedSummary).not.toHaveBeenCalled();

    firstLookupGate.resolve(directRoute("U1"));
    await firstDelivery;
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);
    expect(skippedSummary).not.toHaveBeenCalled();

    mocks.send.mockClear();
    enable("alice", [
      [
        SLACK,
        {
          enabled: true,
          categories: { scheduledTaskFinished: true, agentFinished: true },
          detailLevel: "detailed",
        },
      ],
      [
        TELEGRAM,
        {
          enabled: true,
          categories: { scheduledTaskFinished: true, agentFinished: true },
          detailLevel: "detailed",
        },
      ],
    ]);
    const secondLookupStarted = createDeferred<void>();
    const secondLookupGate = createDeferred<ReturnType<typeof directRoute> | null>();
    mocks.resolveOutboundSessionRoute.mockImplementation(async ({ target }: { target: string }) => {
      if (target === "D999") {
        secondLookupStarted.resolve();
        return await secondLookupGate.promise;
      }
      if (target === "user:U1") {
        return directRoute("U1");
      }
      return null;
    });
    const sharedSummary = vi.fn(async () => "Finished the report.");
    const secondDelivery = destination.deliver({
      category: "scheduled-task-finished",
      title: "Automation finished",
      body: "Check Automations in OpenClaw.",
      identifiedBody: "Daily Briefing finished. Check Automations in OpenClaw.",
      tag: "openclaw-cron-finished-nonblocking-2",
      path: "automations?job=daily&run=run-2",
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      requiredScopes: ["operator.read"],
      urgency: "normal",
      canReceive: () => true,
      readSummary: sharedSummary,
      replyOrigins: [{ channel: "slack", accountId: "work", to: "D999" }],
    });

    await secondLookupStarted.promise;
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);
    expect(sharedSummary).toHaveBeenCalledTimes(1);

    secondLookupGate.resolve(directRoute("U9"));
    await secondDelivery;
    expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram", "slack"]);
    expect(sharedSummary).toHaveBeenCalledTimes(1);

    mocks.send.mockClear();
    mocks.resolveOutboundSessionRoute.mockClear();
    mocks.resolveOutboundSessionRoute.mockResolvedValue(directRoute("U1"));
    await deliver(
      finishedIntent({
        replyOrigin: { channel: "slack", accountId: "work", to: "D123" },
      }),
    );
    expect(mocks.resolveOutboundSessionRoute).not.toHaveBeenCalled();
    expect(
      mocks.send.mock.calls
        .map(([call]) => call.channel)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(["slack", "telegram"]);
  });

  it("preserves legacy interactive Agent finished deduplication for threaded plugin direct targets", async () => {
    link("alice", SLACK);
    enable("alice", [
      [
        SLACK,
        {
          enabled: true,
          categories: { agentFinished: true, scheduledTaskFinished: true },
          detailLevel: "identified",
        },
      ],
    ]);
    mocks.resolveDirectTarget.mockReturnValue({
      kind: "direct",
      to: "user:U1",
      threadId: "42",
    });

    await deliver(
      finishedIntent({
        replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" },
      }),
    );
    expect(mocks.send).not.toHaveBeenCalled();

    const cronBaseIntent = {
      category: "scheduled-task-finished" as const,
      title: "Automation finished",
      body: "Check Automations in OpenClaw.",
      identifiedBody: "Daily Briefing finished. Check Automations in OpenClaw.",
      tag: "openclaw-cron-finished-threaded-target",
      path: "automations?job=daily&run=run-1",
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      requiredScopes: ["operator.read"],
      urgency: "normal" as const,
      canReceive: () => true,
    };

    await deliver({
      ...cronBaseIntent,
      replyOrigins: [{ channel: "slack", accountId: "work", to: "user:U1" }],
    });
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]?.[0]).toMatchObject({
      channel: "slack",
      to: "user:U1",
      threadId: "42",
    });

    mocks.send.mockClear();
    await deliver({
      ...cronBaseIntent,
      replyOrigins: [{ channel: "slack", accountId: "work", to: "user:U1", threadId: "42" }],
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("re-authorizes deferred cron chat notifications at the publication boundary after alias lookup", async () => {
    const directRoute = (peerId: string) => ({
      sessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
      baseSessionKey: `agent:research:slack:direct:${peerId.toLowerCase()}`,
      chatType: "direct" as const,
      peer: { kind: "direct" as const, id: peerId },
      from: `slack:${peerId}`,
      to: `user:${peerId}`,
    });
    const runDeferredCase = async (
      mutateWhileLookupPending: (state: { allowReceive: { value: boolean } }) => void,
    ) => {
      mocks.send.mockClear();
      mocks.links.clear();
      mocks.linkOwners.clear();
      mocks.preferences.clear();
      link("alice", SLACK, TELEGRAM);
      enable("alice", [
        [
          SLACK,
          {
            enabled: true,
            categories: { scheduledTaskFinished: true },
            detailLevel: "identified",
          },
        ],
        [
          TELEGRAM,
          {
            enabled: true,
            categories: { scheduledTaskFinished: true },
            detailLevel: "private",
          },
        ],
      ]);
      mocks.resolveDirectTarget.mockImplementation(({ senderId }: { senderId: string }) => ({
        kind: "direct",
        to: senderId === "42" ? "42" : `user:${senderId}`,
      }));
      const lookupStarted = createDeferred<void>();
      const lookupGate = createDeferred<ReturnType<typeof directRoute> | null>();
      mocks.resolveOutboundSessionRoute.mockImplementation(
        async ({ target }: { target: string }) => {
          if (target === "D999") {
            lookupStarted.resolve();
            return await lookupGate.promise;
          }
          if (target === "user:U1") {
            return directRoute("U1");
          }
          return null;
        },
      );
      const allowReceive = { value: true };
      const destination = createChannelNotificationDestination({
        getRuntimeConfig: () => cfg,
      });
      const pending = destination.deliver({
        category: "scheduled-task-finished",
        title: "Automation finished",
        body: "Check Automations in OpenClaw.",
        identifiedBody: "Secret Briefing finished. Check Automations in OpenClaw.",
        tag: "openclaw-cron-finished-deferred-auth",
        path: "automations?job=secret&run=run-1",
        agentId: "research",
        sessionKeys: ["agent:research:main"],
        requiredScopes: ["operator.read"],
        urgency: "normal",
        canReceive: () => allowReceive.value,
        replyOrigins: [{ channel: "slack", accountId: "work", to: "D999" }],
      });
      await lookupStarted.promise;
      await vi.waitFor(() => {
        expect(mocks.send.mock.calls.map(([call]) => call.channel)).toEqual(["telegram"]);
      });
      mutateWhileLookupPending({ allowReceive });
      lookupGate.resolve(directRoute("U9"));
      await pending;
      return mocks.send.mock.calls.map(([call]) => ({
        channel: call.channel,
        text: call.payloads[0]?.text,
      }));
    };

    const unlinkedCalls = await runDeferredCase(() => {
      mocks.linkOwners.delete(JSON.stringify([SLACK.channelId, SLACK.accountId, SLACK.senderId]));
    });
    expect(unlinkedCalls.map((call) => call.channel)).toEqual(["telegram"]);

    const revokedAccessCalls = await runDeferredCase(({ allowReceive }) => {
      allowReceive.value = false;
    });
    expect(revokedAccessCalls.map((call) => call.channel)).toEqual(["telegram"]);

    const disabledCategoryCalls = await runDeferredCase(() => {
      enable("alice", [
        [
          SLACK,
          {
            enabled: true,
            categories: { scheduledTaskFinished: false },
            detailLevel: "identified",
          },
        ],
      ]);
    });
    expect(disabledCategoryCalls.map((call) => call.channel)).toEqual(["telegram"]);

    const downgradedCopyCalls = await runDeferredCase(() => {
      enable("alice", [
        [
          SLACK,
          {
            enabled: true,
            categories: { scheduledTaskFinished: true },
            detailLevel: "private",
          },
        ],
      ]);
    });
    expect(downgradedCopyCalls.map((call) => call.channel)).toEqual(["telegram", "slack"]);
    const slackCall = downgradedCopyCalls.find((call) => call.channel === "slack");
    expect(slackCall?.text).toContain("Automation finished");
    expect(slackCall?.text).not.toContain("Secret Briefing");
  });

  it("routes retired deleted isolated one-shots to automations activity and keeps surviving shared chats linked", async () => {
    const { resolveEventNotificationIntent } = await import("./notification-intent.js");
    link("alice", SLACK);
    enable("alice", [
      [
        SLACK,
        { enabled: true, categories: { scheduledTaskFinished: true }, detailLevel: "identified" },
      ],
    ]);
    const retiredOneShot = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "oneshot-iso",
        runId: "run-iso-1",
        sessionKey: "agent:research:cron:oneshot-iso:run:sess-retired",
        sessionId: "sess-retired",
        job: { name: "One-Shot Cleanup", agentId: "research" },
      },
      {
        agentId: "research",
        sessionKeys: ["agent:research:cron:oneshot-iso:run:sess-retired"],
        cronNotification: { hasOutput: true, jobDeleted: true },
      },
    )!;

    mocks.sessions.set("agent:research:cron:oneshot-iso:run:sess-retired", {
      target: null,
      membership: new Set(),
    });
    mocks.sessions.set("agent:research:cron:oneshot-iso", {
      target: null,
      membership: new Set(),
    });
    await deliver(retiredOneShot);
    expect(mocks.send).not.toHaveBeenCalled();

    const viewerDestination = createChannelNotificationDestination({
      getRuntimeConfig: () => ({
        gateway: {
          publicOrigin: "https://claw.example",
          roles: {
            default: "reader",
            definitions: {
              reader: {
                sessions: { others: "view" },
                agents: "*",
                scopes: ["operator.read"],
              },
            },
          },
        },
      }),
    });
    await viewerDestination.deliver(retiredOneShot);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]![0].payloads[0]).toMatchObject({
      text: "research\nOne-Shot Cleanup finished. Check Automations in OpenClaw.\nhttps://claw.example/automations?activity",
      presentation: {
        title: "research",
        titleUrl: "https://claw.example/automations?activity",
        blocks: [
          { type: "text", text: "One-Shot Cleanup finished. Check Automations in OpenClaw." },
        ],
      },
      presentationTextMode: "fallback",
    });

    mocks.send.mockClear();
    const unlinkedDestination = createChannelNotificationDestination({
      getRuntimeConfig: () => ({
        gateway: {
          roles: {
            default: "reader",
            definitions: {
              reader: {
                sessions: { others: "view" },
                agents: "*",
                scopes: ["operator.read"],
              },
            },
          },
        },
      }),
    });
    await unlinkedDestination.deliver(retiredOneShot);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]![0].payloads[0]).toEqual({
      text: "research\nOne-Shot Cleanup finished. Check Automations in OpenClaw.",
      presentation: {
        title: "research",
        blocks: [
          { type: "text", text: "One-Shot Cleanup finished. Check Automations in OpenClaw." },
        ],
      },
      presentationTextMode: "fallback",
    });

    mocks.send.mockClear();
    const sharedOneShot = resolveEventNotificationIntent(
      "cron",
      {
        action: "finished",
        status: "ok",
        deliveryStatus: "not-requested",
        jobId: "oneshot-shared",
        runId: "run-shared-1",
        sessionKey: "agent:research:shared-thread",
        sessionId: "sess-shared-1",
        job: { name: "Shared One-Shot", agentId: "research" },
      },
      {
        agentId: "research",
        sessionKeys: ["agent:research:shared-thread"],
        cronNotification: { hasOutput: true, jobDeleted: true },
      },
    )!;
    mocks.sessions.set("agent:research:shared-thread", {
      target: {
        agentId: "research",
        storePath: "/tmp/sessions.json",
        storeKey: "agent:research:shared-thread",
        canonicalKey: "agent:research:shared-thread",
        entry: { sessionId: "sess-shared-1", visibility: "shared" },
      } as never,
      membership: new Set(["alice"]),
    });
    const invitedDestination = createChannelNotificationDestination({
      getRuntimeConfig: () => ({
        gateway: {
          publicOrigin: "https://claw.example",
          roles: {
            default: "invitedMember",
            definitions: {
              invitedMember: {
                sessions: { others: "invited" },
                agents: "*",
                scopes: ["operator.read"],
              },
            },
          },
        },
      }),
    });
    await invitedDestination.deliver(retiredOneShot);
    expect(mocks.send).not.toHaveBeenCalled();

    await invitedDestination.deliver(sharedOneShot);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]![0].payloads[0]).toMatchObject({
      text: "research\nShared One-Shot finished. Check Automations in OpenClaw.\nhttps://claw.example/chat/research/shared-thread",
      presentation: {
        title: "research",
        titleUrl: "https://claw.example/chat/research/shared-thread",
      },
    });
  });
});
