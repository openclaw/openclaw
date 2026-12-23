import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { buildAgentPeerSessionKey, resolveThreadSessionKeys } from "../../routing/session-key.js";
import { getHistoryLimitFromSessionKey, limitHistoryTurns } from "./history.js";

describe("Slack threaded DM history", () => {
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        historyLimit: 9,
        dmHistoryLimit: 4,
        dms: { u123: { historyLimit: 1 } },
        accounts: { work: { dmHistoryLimit: 5, dms: { u123: { historyLimit: 1 } } } },
      },
    },
  };
  const messages = ["first", "second", "third"].flatMap((content) => [
    { role: "user", content },
    { role: "assistant", content: `reply to ${content}` },
  ]);

  it.each([
    ["default", false],
    ["default", true],
    ["work", false],
    ["work", true],
  ] as const)("uses the DM cap for account %s, routed %s", (accountId, routed) => {
    const baseSessionKey = buildAgentPeerSessionKey({
      agentId: "main",
      channel: "slack",
      accountId,
      peerKind: "direct",
      peerId: "U123",
      dmScope: accountId === "work" ? "per-account-channel-peer" : "per-channel-peer",
    });
    const { sessionKey } = resolveThreadSessionKeys({
      baseSessionKey,
      threadId: "1900000000.123456",
    });
    const limit = getHistoryLimitFromSessionKey(
      sessionKey,
      cfg,
      routed ? { accountId, peerId: "U123", chatType: "direct" } : undefined,
    );
    expect(limit).toBe(1);
    expect(limitHistoryTurns(messages, limit)).toEqual(messages.slice(-2));
  });

  it.each([
    ["direct:u123", 1],
    ["direct:u123:thread:100", 1],
    ["direct:u456:thread:1900000000.123456", 4],
    ["channel:c123:thread:1900000000.123456", 9],
    ["group:g123:thread:1900000000.123456", 9],
    ["direct:u123:topic:1900000000.123456", 4],
    ["direct:u123:thread:1900000000.", 4],
    ["direct:u123:thread:.123456", 4],
  ] as const)("preserves neighbouring session %s", (suffix, expected) => {
    expect(getHistoryLimitFromSessionKey(`agent:main:slack:${suffix}`, cfg)).toBe(expected);
  });

  it.each(["slack", "telegram"])("preserves exact linked identities for %s", (channel) => {
    const canonical = "alice:thread:1.2";
    const linked: OpenClawConfig = {
      session: { identityLinks: { [canonical]: [`${channel}:U123`] } },
      channels: {
        [channel]: {
          dmHistoryLimit: 4,
          dms: { alice: { historyLimit: 2 }, [canonical]: { historyLimit: 1 } },
        },
      },
    };
    const baseSessionKey = buildAgentPeerSessionKey({
      agentId: "main",
      channel,
      peerKind: "direct",
      peerId: "U123",
      dmScope: "per-channel-peer",
      identityLinks: linked.session?.identityLinks,
    });
    expect(getHistoryLimitFromSessionKey(baseSessionKey, linked)).toBe(1);
    const threaded = resolveThreadSessionKeys({ baseSessionKey, threadId: "1900000000.123456" });
    expect(getHistoryLimitFromSessionKey(threaded.sessionKey, linked)).toBe(1);
  });

  it.each([
    "slack",
    "telegram",
    "discord",
    "matrix",
    "signal",
    "mattermost",
    "msteams",
    "googlechat",
  ])(
    "recognizes decimal thread IDs for %s without treating decimal topics as threads",
    (channel) => {
      const config: OpenClawConfig = {
        channels: { [channel]: { dmHistoryLimit: 4, dms: { u123: { historyLimit: 1 } } } },
      };
      const base = `agent:main:${channel}:direct:u123`;
      expect(getHistoryLimitFromSessionKey(`${base}:thread:123.456`, config)).toBe(1);
      expect(getHistoryLimitFromSessionKey(`${base}:thread:123`, config)).toBe(1);
      expect(getHistoryLimitFromSessionKey(`${base}:topic:123`, config)).toBe(1);
      expect(getHistoryLimitFromSessionKey(`${base}:topic:123.456`, config)).toBe(4);
    },
  );

  it.each(["alice:thread:100", "alice:topic:100", "alice:thread:text", "ALICE:THREAD:1.2"])(
    "preserves main's linked identity handling for %s",
    (canonical) => {
      const config: OpenClawConfig = {
        session: { identityLinks: { [canonical]: ["telegram:U123"] } },
        channels: {
          telegram: {
            dmHistoryLimit: 4,
            dms: { [canonical]: { historyLimit: 1 }, alice: { historyLimit: 2 } },
          },
        },
      };
      const base = buildAgentPeerSessionKey({
        agentId: "main",
        channel: "telegram",
        peerKind: "direct",
        peerId: "U123",
        dmScope: "per-channel-peer",
        identityLinks: config.session?.identityLinks,
      });
      const integerIdentity = canonical.endsWith(":100");
      expect(getHistoryLimitFromSessionKey(base, config)).toBe(integerIdentity ? 2 : 1);
      expect(getHistoryLimitFromSessionKey(base, config, { peerId: "U123" })).toBe(1);
      expect(getHistoryLimitFromSessionKey(`${base}:thread:123.456`, config)).toBe(1);
    },
  );

  it("keeps an explicit empty decimal-thread entry as a whole-entry override", () => {
    const config: OpenClawConfig = {
      channels: {
        slack: { dmHistoryLimit: 4, dms: { u123: { historyLimit: 1 }, "u123:thread:1.2": {} } },
      },
    };
    const key = "agent:main:slack:direct:u123:thread:1.2";
    expect(getHistoryLimitFromSessionKey(key, config)).toBe(4);
    expect(getHistoryLimitFromSessionKey(key, config, { peerId: "U123" })).toBe(1);
  });

  it.each([0, 7])("keeps an exact thread override of %s ahead of its parent", (historyLimit) => {
    const key = "agent:main:slack:direct:u123:thread:1900000000.123456";
    const exact: OpenClawConfig = {
      channels: {
        slack: {
          ...cfg.channels?.slack,
          dms: { u123: { historyLimit: 1 }, "u123:thread:1900000000.123456": { historyLimit } },
        },
      },
    };
    expect(getHistoryLimitFromSessionKey(key, exact)).toBe(historyLimit);
    expect(getHistoryLimitFromSessionKey(key, exact, { peerId: "U123" })).toBe(1);
  });
});
