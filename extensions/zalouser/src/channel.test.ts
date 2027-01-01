import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createNonExitingRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// oxfmt-ignore
import {
  checkZaloAuthenticatedMock,
  listZaloFriendsMatchingMock,
  sendZaloReactionMock,
  startZaloQrLoginMock,
  waitForZaloQrLoginMock,
} from "./zalo-js.test-mocks.js";
import {
  listZalouserAccountIds,
  resolveDefaultZalouserAccountId,
  resolveZalouserAccountSync,
} from "./accounts.js";
import { zalouserPlugin } from "./channel.js";

const auth = required(zalouserPlugin.auth);
const groups = required(zalouserPlugin.groups);
const actions = required(zalouserPlugin.actions);
const messaging = required(zalouserPlugin.messaging);
const outbound = required(zalouserPlugin.outbound);
const pairing = required(zalouserPlugin.pairing);
const resolver = required(zalouserPlugin.resolver);
const security = required(zalouserPlugin.security);

it("distinguishes users from groups", () => {
  const inferTargetChatType = required(messaging.inferTargetChatType);
  expect(inferTargetChatType({ to: "user:123" })).toBe("direct");
  expect(inferTargetChatType({ to: "group:456" })).toBe("group");
});

import { createZalouserSendReceipt } from "./send-receipt.js";
import { sendMessageZalouser } from "./send.js";
import { listZaloGroupMembers } from "./zalo-js.js";

vi.mock("./qr-temp-file.js", () => ({
  writeQrDataUrlToTempFile: vi.fn(async () => null),
}));

vi.mock("./send.js", async () => {
  const actual = (await vi.importActual("./send.js")) as Record<string, unknown>;
  return {
    ...actual,
    sendMessageZalouser: vi.fn(async (conversationId: string) => ({
      messageId: "mid-1",
      receipt: createZalouserSendReceipt({ messageId: "mid-1", conversationId }),
    })),
  };
});

const mockSendMessage = vi.mocked(sendMessageZalouser);
const mockSendReaction = sendZaloReactionMock;

function required<T>(value: T | null | undefined): T {
  if (value == null) {
    throw new Error("Expected Zalouser adapter hook");
  }
  return value;
}

function config(
  zalouser: NonNullable<NonNullable<OpenClawConfig["channels"]>["zalouser"]>,
): OpenClawConfig {
  return { channels: { zalouser } };
}

const workConfig = config({
  defaultAccount: "work",
  accounts: { work: { profile: "work-profile" } },
});

function react(
  params: Parameters<NonNullable<typeof actions.handleAction>>[0]["params"],
  toolContext?: Parameters<NonNullable<typeof actions.handleAction>>[0]["toolContext"],
) {
  return required(actions.handleAction)({
    channel: "zalouser",
    action: "react",
    cfg: config({ enabled: true, profile: "default" }),
    params: { messageId: "111", cliMsgId: "222", emoji: "👍", ...params },
    toolContext,
  });
}

it("removes internal tool text while preserving user-visible examples", () => {
  const sanitizeText = required(outbound.sanitizeText);
  const sanitize = (text: string) => sanitizeText({ text, payload: { text } });
  const fenced = ["```xml", '<tool_call>{"name":"exec"}</tool_call>', "```"].join("\n");

  expect(sanitize("Done.\n⚠️ 🛠️ `search repos (agent)` failed")).toBe("Done.");
  expect(sanitize('<tool_call>{"name":"exec"}</tool_call>Message sent.')).toBe("Message sent.");
  expect(sanitize("The personal message was delivered.")).toBe(
    "The personal message was delivered.",
  );
  expect(sanitize(fenced)).toBe(fenced);
  expect(sanitize("⚠️ 🛠️ `search repos (agent)` failed")).toBe("");
});

it("chunks outbound text without requiring Zalouser runtime initialization", () => {
  const chunker = required(outbound.chunker);

  expect(chunker("alpha beta", 5)).toEqual(["alpha", "beta"]);
});

describe("zalouser channel policies", () => {
  beforeEach(() => {
    mockSendReaction.mockClear();
    mockSendReaction.mockResolvedValue(undefined);
  });

  it("normalizes dm allowlist entries after trimming channel prefixes", () => {
    const resolveDmPolicy = required(security.resolveDmPolicy);

    const cfg = config({ dmPolicy: "allowlist", allowFrom: ["  zlu:123456  "] });
    const result = required(resolveDmPolicy({ cfg, account: resolveZalouserAccountSync({ cfg }) }));

    expect(result).toMatchObject({ policy: "allowlist", allowFrom: ["  zlu:123456  "] });
    expect(result.normalizeEntry?.("  zlu:123456  ")).toBe("123456");
  });

  it("normalizes pairing allowlist entries after trimming channel prefixes", () => {
    const normalizeAllowEntry = required(pairing.normalizeAllowEntry);

    expect(normalizeAllowEntry("  zlu:123456  ")).toBe("123456");
    expect(normalizeAllowEntry("  zalouser:654321  ")).toBe("654321");
  });

  it("resolves requireMention from group config", () => {
    const resolveRequireMention = required(groups.resolveRequireMention);
    const requireMention = resolveRequireMention({
      cfg: config({ groups: { "123": { requireMention: false } } }),
      accountId: "default",
      groupId: "123",
      groupChannel: "123",
    });
    expect(requireMention).toBe(false);
  });

  it("falls back to wildcard group policy", () => {
    expect(
      required(groups.resolveToolPolicy)({
        cfg: config({ groups: { "*": { tools: { deny: ["system.run"] } } } }),
        accountId: "default",
        groupId: "missing",
        groupChannel: "missing",
      }),
    ).toEqual({ deny: ["system.run"] });
  });

  it.each([
    ["alone", {}],
    ["before a wildcard", { "*": { requireMention: true, tools: { allow: ["exec"] } } }],
  ])("resolves the stable group alias %s", (_name, wildcard) => {
    const params = {
      cfg: config({
        groups: {
          ...wildcard,
          "group:123": { requireMention: false, tools: { deny: ["group:runtime"] } },
        },
      }),
      accountId: "default",
      groupId: "123",
      groupChannel: "Team",
    };

    expect(required(groups.resolveToolPolicy)(params)).toEqual({ deny: ["group:runtime"] });
    expect(required(groups.resolveRequireMention)(params)).toBe(false);
  });

  it("keeps bare IDs ahead of aliases and name matching opt-in", () => {
    const params = {
      cfg: config({
        groups: {
          "123": { requireMention: false, tools: { allow: ["session_status"] } },
          "group:123": { requireMention: true, tools: { deny: ["session_status"] } },
          Team: { tools: { allow: ["exec"] } },
        },
      }),
      accountId: "default",
      groupId: "123",
      groupChannel: "Team",
    };
    expect(required(groups.resolveToolPolicy)(params)).toEqual({ allow: ["session_status"] });
    expect(required(groups.resolveRequireMention)(params)).toBe(false);
    expect(required(groups.resolveToolPolicy)({ ...params, groupId: "missing" })).toBeUndefined();
    expect(
      required(groups.resolveToolPolicy)({
        ...params,
        groupId: "missing",
        cfg: config({
          ...params.cfg.channels?.zalouser,
          dangerouslyAllowNameMatching: true,
        }),
      }),
    ).toEqual({ allow: ["exec"] });
  });

  it.each([
    ["123:456:789", undefined, undefined],
    ["123:456:", "123:456", undefined],
    ["123:", "solo", undefined],
    [":456", "123:456", "456"],
    ["123:   ", "solo", undefined],
    ["123:456", "solo", "789"],
    ["earlier", "123:456", undefined],
  ] as const)(
    "refuses an unclear reaction target %s and explains how to select one",
    async (messageId, currentMessageId, cliMsgId) => {
      await expect(
        react({ to: "user:123", messageId, cliMsgId }, { currentMessageId }),
      ).rejects.toThrow(
        "Pass the full ID (msgId:cliMsgId) as messageId, or omit messageId to react to the current message.",
      );
      expect(mockSendReaction).not.toHaveBeenCalled();
    },
  );

  it("reacts to the current message when the selection is omitted", async () => {
    await react(
      { to: "user:123", messageId: undefined, cliMsgId: undefined },
      { currentMessageId: "123:456" },
    );
    expect(mockSendReaction).toHaveBeenCalledWith(
      expect.objectContaining({ msgId: "123", cliMsgId: "456" }),
    );
  });

  it.each([
    ["explicit thread id", { threadId: "123456" }, "123456", false],
    ["prefixed direct target", { chatId: "zlu:user:user-456" }, "user-456", false],
    [
      "explicit direct override",
      { to: "group:override-789", isGroup: false },
      "override-789",
      false,
    ],
    ["ambient group", {}, "ambient-group", true],
  ] as const)(
    "routes %s reactions through the canonical target owner",
    async (_name, params, threadId, isGroup) => {
      const result = await react(params, {
        currentChannelProvider: "zalouser",
        currentChannelId: "ambient-group",
        currentChatType: "group",
      });

      expect(mockSendReaction).toHaveBeenCalledWith({
        cfg: config({ enabled: true, profile: "default" }),
        profile: "default",
        threadId,
        isGroup,
        msgId: "111",
        cliMsgId: "222",
        emoji: "👍",
        remove: false,
      });
      expect(result).toEqual({
        content: [{ type: "text", text: "Reacted 👍 on 111" }],
        details: { messageId: "111", cliMsgId: "222", threadId },
      });
    },
  );

  it("does not borrow group routing from another channel with the same conversation id", async () => {
    await react(
      { to: "shared-conversation" },
      {
        currentChannelProvider: "slack",
        currentChannelId: "shared-conversation",
        currentChatType: "group",
      },
    );

    expect(mockSendReaction).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "shared-conversation", isGroup: false }),
    );
  });

  it("honors the selected Zalouser account during discovery", () => {
    expect(actions.describeMessageTool?.({ cfg: config({ enabled: true }) })?.actions).toEqual([
      "react",
    ]);
    const cfg = config({
      enabled: true,
      profile: "default",
      accounts: {
        default: { enabled: false, profile: "default" },
        work: { enabled: true, profile: "work" },
      },
    });

    expect(actions?.describeMessageTool?.({ cfg, accountId: "default" })).toBeNull();
    expect(actions?.describeMessageTool?.({ cfg, accountId: "work" })?.actions).toEqual(["react"]);
  });
});

describe("zalouser account adapter routing", () => {
  beforeEach(() => {
    listZaloFriendsMatchingMock.mockReset();
    startZaloQrLoginMock.mockReset();
    waitForZaloQrLoginMock.mockReset();
  });

  it("uses the configured default account for omitted target lookup", async () => {
    const resolveTargets = required(resolver.resolveTargets);

    listZaloFriendsMatchingMock.mockResolvedValue([
      { userId: "42", displayName: "Work User" } as never,
    ]);

    const result = await resolveTargets({
      cfg: workConfig,
      inputs: ["Work User"],
      kind: "user",
      runtime: createNonExitingRuntimeEnv(),
    });

    expect(listZaloFriendsMatchingMock).toHaveBeenCalledWith("work-profile", "Work User", {
      cfg: workConfig,
    });
    expect(result).toEqual([
      {
        input: "Work User",
        resolved: true,
        id: "42",
        name: "Work User",
        note: undefined,
      },
    ]);
  });

  it("uses the configured default account for omitted qr login", async () => {
    const login = required(auth.login);

    startZaloQrLoginMock.mockResolvedValue({
      message: "qr ready",
      qrDataUrl: "data:image/png;base64,abc",
    } as never);
    waitForZaloQrLoginMock.mockResolvedValue({
      connected: true,
      userId: "u-1",
      displayName: "Work User",
    } as never);

    const cfg = {
      ...workConfig,
      timeouts: { "plugin.zalouser.qr-start": 8_500, "plugin.zalouser.qr-wait": 190_000 },
    };
    await login({
      cfg,
      runtime: createNonExitingRuntimeEnv(),
    });

    expect(startZaloQrLoginMock).toHaveBeenCalledWith({
      profile: "work-profile",
      cfg,
      timeoutMs: 8_500,
    });
    expect(waitForZaloQrLoginMock).toHaveBeenCalledWith({
      profile: "work-profile",
      cfg,
      timeoutMs: 190_000,
    });
  });
});

it("sends the approval from the approved account", async () => {
  const pairingCfg = config({
    defaultAccount: "alpha",
    accounts: { alpha: { profile: "alpha-profile" }, beta: { profile: "beta-profile" } },
  });
  checkZaloAuthenticatedMock.mockClear();
  checkZaloAuthenticatedMock.mockResolvedValue(true);
  mockSendMessage.mockClear();
  const notifyApproval = required(zalouserPlugin.pairing?.notifyApproval);

  await notifyApproval({
    cfg: pairingCfg,
    id: "paired-user",
    accountId: "beta",
  });

  expect(checkZaloAuthenticatedMock).toHaveBeenCalledTimes(1);
  expect(checkZaloAuthenticatedMock.mock.calls[0]?.[0]).toBe("beta-profile");
  expect(mockSendMessage).toHaveBeenCalledExactlyOnceWith(
    "paired-user",
    expect.any(String),
    expect.objectContaining({ profile: "beta-profile" }),
  );
});

describe("zalouserPlugin messaging target normalization", () => {
  it("normalizes user/group aliases to canonical targets", () => {
    const normalize = required(zalouserPlugin.messaging?.normalizeTarget);
    expect(normalize("zlu:g:30003")).toBe("group:30003");
    expect(normalize("zalouser:u:20002")).toBe("user:20002");
    expect(normalize("zlu:g-30003")).toBe("group:g-30003");
    expect(normalize("zalouser:u-20002")).toBe("user:u-20002");
    expect(normalize("20002")).toBe("20002");
  });

  it("treats canonical and provider-native user/group targets as ids", () => {
    const looksLikeId = required(zalouserPlugin.messaging?.targetResolver?.looksLikeId);
    expect(looksLikeId("user:20002")).toBe(true);
    expect(looksLikeId("group:30003")).toBe(true);
    expect(looksLikeId("g-30003")).toBe(true);
    expect(looksLikeId("u-20002")).toBe(true);
    expect(looksLikeId("Alice Nguyen")).toBe(false);
  });
});

it.each([
  ["group:1471383327500481391", "1471383327500481391"],
  ["1471383327500481391", "1471383327500481391"],
])("resolves directory group %s to %s", async (groupId, expectedId) => {
  vi.mocked(listZaloGroupMembers).mockResolvedValueOnce([]);
  await required(zalouserPlugin.directory?.listGroupMembers)({
    cfg: {},
    accountId: "default",
    groupId,
    runtime: createNonExitingRuntimeEnv(),
  });
  expect(listZaloGroupMembers).toHaveBeenLastCalledWith("default", expectedId, {});
});

describe("zalouser account resolution", () => {
  beforeEach(() => {
    vi.stubEnv("ZALOUSER_PROFILE", undefined);
    vi.stubEnv("ZCA_PROFILE", undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("preserves top-level default account when named accounts are configured", () => {
    const cfg = config({
      profile: "personal",
      accounts: { work: { enabled: false } },
    });

    expect(listZalouserAccountIds(cfg)).toEqual(["default", "work"]);
    expect(resolveDefaultZalouserAccountId(cfg)).toBe("default");
    expect(resolveZalouserAccountSync({ cfg }).profile).toBe("personal");
  });

  it("resolves sync account by merging base + account config", () => {
    const cfg = config({
      enabled: true,
      dmPolicy: "pairing",
      accounts: {
        work: {
          enabled: false,
          name: "Work",
          dmPolicy: "allowlist",
          allowFrom: ["123"],
        },
      },
    });

    const resolved = resolveZalouserAccountSync({ cfg, accountId: "work" });
    expect(resolved).toMatchObject({
      accountId: "work",
      enabled: false,
      name: "Work",
      config: { dmPolicy: "allowlist", allowFrom: ["123"] },
    });
  });

  it.each([
    [undefined, "zalo-env", "zca-env", "zalo-env"],
    [undefined, undefined, "zca-env", "zca-env"],
    [undefined, undefined, undefined, "work"],
    ["explicit-profile", "env-profile", undefined, "explicit-profile"],
  ])("resolves profile %s with environment %s/%s to %s", (profile, primary, fallback, expected) => {
    vi.stubEnv("ZALOUSER_PROFILE", primary);
    vi.stubEnv("ZCA_PROFILE", fallback);
    const cfg = config({ accounts: { work: { profile } } });
    expect(resolveZalouserAccountSync({ cfg, accountId: "work" }).profile).toBe(expected);
  });
});
