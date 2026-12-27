import { afterEach, describe, expect, it, vi } from "vitest";
import { nextcloudTalkPlugin } from "./channel.js";
import { NextcloudTalkChannelConfigSchema } from "./config-schema.js";
import type { CoreConfig } from "./types.js";

const resolveRoomKind = vi.hoisted(() => vi.fn());
vi.mock("./room-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./room-info.js")>()),
  resolveNextcloudTalkRoomKind: resolveRoomKind,
}));
afterEach(() => resolveRoomKind.mockReset());

const exactRouteConfig = {
  channels: {
    "nextcloud-talk": {
      accounts: { work: { baseUrl: "https://cloud.example.test", botSecret: "test-secret" } },
    },
  },
} satisfies CoreConfig;

function resolveExactRoute(cfg: CoreConfig = exactRouteConfig, target = "nextcloud-talk:room1234") {
  return nextcloudTalkPlugin.messaging!.resolveOutboundSessionRoute!({
    cfg,
    agentId: "main",
    accountId: "work",
    target,
    requireExactSession: true,
  });
}

const secretRef = (id: string) => ({ source: "env", provider: "default", id });

const safeParseNextcloudTalkConfig = (value: unknown) =>
  NextcloudTalkChannelConfigSchema.runtime!.safeParse(value);
const resolveSessionRoute = (target: string) =>
  nextcloudTalkPlugin.messaging!.resolveOutboundSessionRoute!({
    cfg: {},
    agentId: "main",
    accountId: "acct-1",
    target,
  });

describe("nextcloud talk channel core", () => {
  it.each([
    ["44:reaction:ab20ea7273275003362ba906291a4cf0", "44"],
    ["44", "44"],
    [undefined, undefined],
  ])(
    "gives the message tool the native message ID for %s",
    (CurrentMessageId, currentMessageId) => {
      const hasRepliedRef = { value: false };
      const toolContext = nextcloudTalkPlugin.threading?.buildToolContext?.({
        cfg: {},
        context: { To: "nextcloud-talk:room1234", CurrentMessageId },
        hasRepliedRef,
      });
      expect(toolContext).toEqual({
        currentChannelId: "nextcloud-talk:room1234",
        currentMessageId,
        hasRepliedRef,
      });
      expect(toolContext?.hasRepliedRef).toBe(hasRepliedRef);
    },
  );

  it("marks ambiguous room-token session routes as best-effort", () => {
    expect(resolveSessionRoute("nextcloud-talk:room-123")).toEqual({
      sessionKey: "agent:main:nextcloud-talk:group:room-123",
      baseSessionKey: "agent:main:nextcloud-talk:group:room-123",
      recipientSessionExact: false,
      peer: { kind: "group", id: "room-123" },
      chatType: "group",
      from: "nextcloud-talk:room:room-123",
      to: "nextcloud-talk:room-123",
    });
  });

  it("marks an explicitly verified group route exact only when requested", async () => {
    resolveRoomKind.mockResolvedValue("group");
    expect(resolveSessionRoute("nextcloud-talk:room1234")).toMatchObject({
      recipientSessionExact: false,
    });
    expect(resolveRoomKind).not.toHaveBeenCalled();
    await expect(resolveExactRoute()).resolves.toMatchObject({
      sessionKey: "agent:main:nextcloud-talk:group:room1234",
      recipientSessionExact: true,
    });
    expect(resolveRoomKind).toHaveBeenCalledWith({
      account: expect.objectContaining({ accountId: "work" }),
      roomToken: "room1234",
      verifyGroupRoom: true,
    });
  });

  it.each(["direct", undefined])("leaves an unverified room inexact (%s)", async (kind) => {
    resolveRoomKind.mockResolvedValue(kind);
    await expect(resolveExactRoute()).resolves.toMatchObject({ recipientSessionExact: false });
  });

  it("leaves a failed room lookup inexact", async () => {
    resolveRoomKind.mockRejectedValue(new Error("lookup failed"));
    await expect(resolveExactRoute()).resolves.toMatchObject({ recipientSessionExact: false });
  });

  it("does not look up a shared group scope or a target that is not a room token", async () => {
    const sharedScope = { ...exactRouteConfig, session: { groupScope: "main" as const } };
    await expect(resolveExactRoute(sharedScope)).resolves.toMatchObject({
      recipientSessionExact: false,
    });
    await expect(resolveExactRoute(exactRouteConfig, "nextcloud-talk:a/b")).resolves.toMatchObject({
      recipientSessionExact: false,
    });
    expect(resolveRoomKind).not.toHaveBeenCalled();
  });

  it("requires that no other enabled account shares the group session", async () => {
    const multipleAccounts = {
      channels: {
        "nextcloud-talk": {
          accounts: {
            ...exactRouteConfig.channels["nextcloud-talk"].accounts,
            other: { baseUrl: "https://other.example.test", botSecret: "test-secret" },
          },
        },
      },
    } satisfies CoreConfig;
    await expect(resolveExactRoute(multipleAccounts)).resolves.toMatchObject({
      recipientSessionExact: false,
    });
    expect(resolveRoomKind).not.toHaveBeenCalled();

    resolveRoomKind.mockResolvedValue("group");
    await expect(
      resolveExactRoute({
        ...multipleAccounts,
        agents: { list: [{ id: "main" }, { id: "other" }] },
        bindings: [
          { agentId: "main", match: { channel: "nextcloud-talk", accountId: "work" } },
          { agentId: "other", match: { channel: "nextcloud-talk", accountId: "other" } },
        ],
      }),
    ).resolves.toMatchObject({ recipientSessionExact: true });
  });

  it("returns null when the target cannot be normalized to a room id", () => {
    expect(resolveSessionRoute("")).toBeNull();
  });

  it.each([
    {},
    {
      mediaAllowFrom: ["users/alice", "*"],
      mediaMaxMb: 20,
      accounts: { work: { mediaAllowFrom: ["*"], mediaMaxMb: 5 } },
    },
    { reactionNotifications: "all", accounts: { work: { reactionNotifications: "off" } } },
  ])("accepts inbound config %j", (input) => {
    const result = safeParseNextcloudTalkConfig(input);
    if (!result.success) {
      throw new Error(JSON.stringify(result.issues));
    }
    expect(result.data).toMatchObject(input);
    if (!("mediaAllowFrom" in input)) {
      expect(result.data).not.toHaveProperty("mediaAllowFrom");
      expect(result.data).not.toHaveProperty("mediaMaxMb");
    }
  });

  it("rejects an unsupported reaction notification mode", () => {
    expect(safeParseNextcloudTalkConfig({ reactionNotifications: "own" })).toMatchObject({
      success: false,
      issues: [{ path: ["reactionNotifications"] }],
    });
  });

  it.each(["root", "account"])("accepts SecretRef credentials at %s", (scope) => {
    const credentials = {
      baseUrl: "https://cloud.example.com",
      botSecret: secretRef("NEXTCLOUD_TALK_BOT_SECRET"),
      apiUser: "bot",
      apiPassword: secretRef("NEXTCLOUD_TALK_API_PASSWORD"),
    };
    expect(
      safeParseNextcloudTalkConfig(
        scope === "root" ? credentials : { accounts: { main: credentials } },
      ).success,
    ).toBe(true);
  });

  it("normalizes comparisons without rewriting pairing mutation keys", () => {
    const cfg = {
      channels: {
        "nextcloud-talk": {
          dmPolicy: "allowlist",
          allowFrom: ["  nc:User-Id  "],
        },
      },
    } as CoreConfig;

    const result = nextcloudTalkPlugin.security!.resolveDmPolicy!({
      cfg,
      account: nextcloudTalkPlugin.config.resolveAccount(cfg, "default"),
    })!;

    expect(result).toMatchObject({ policy: "allowlist", allowFrom: ["  nc:User-Id  "] });
    expect(result.normalizeEntry?.("  nc:User-Id  ")).toBe("users/user-id");
    expect(result.normalizeEntry?.("  nc:Users/User-Id  ")).toBe("users/user-id");
    expect(
      nextcloudTalkPlugin.config.formatAllowFrom?.({
        cfg,
        accountId: "default",
        allowFrom: ["  nc:User-Id  ", "guests/user-id"],
      }),
    ).toEqual(["users/user-id", "guests/user-id"]);
    expect(nextcloudTalkPlugin.pairing?.normalizeAllowEntry?.("  nextcloud-talk:User-Id  ")).toBe(
      "user-id",
    );
    expect(
      nextcloudTalkPlugin.pairing?.normalizeAllowEntry?.("  nextcloud-talk:users/User-Id  "),
    ).toBe("users/user-id");
  });
});
