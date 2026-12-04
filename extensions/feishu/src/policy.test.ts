import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { beforeEach, describe, expect, it } from "vitest";
import { FeishuConfigSchema } from "./config-schema.js";
import {
  hasExplicitFeishuGroupConfig,
  resolveFeishuDmIngressAccess,
  resolveFeishuGroupConversationIngressAccess,
  resolveFeishuGroupSenderActivationIngressAccess,
  resolveFeishuGroupToolPolicy,
  resolveFeishuReplyPolicy,
} from "./policy.js";
import { setFeishuRuntime } from "./runtime.js";

beforeEach(() => {
  setFeishuRuntime(createPluginRuntimeMock());
});

function createCfg(feishu: Record<string, unknown>): OpenClawConfig {
  return { channels: { feishu } } as OpenClawConfig;
}

type FeishuIngressResult = Awaited<ReturnType<typeof resolveFeishuDmIngressAccess>>;

function matchedSenderClaims(result: FeishuIngressResult, list: "dm" | "group") {
  return (result.state.allowlists[list].match.matchedPairs ?? []).map((pair) => [
    pair.opaqueSubjectId,
    pair.subjectAuthentication,
  ]);
}

describe("Feishu policy", () => {
  it.each([
    ["ou_sender", "on_sender", "verified"],
    ["", "ou_sender", "asserted"],
    [" ", "ou_sender", "asserted"],
  ] as const)(
    "preserves legacy sender matching without verifying alternate IDs: %j",
    async (senderOpenId, senderUserId, subjectAuthentication) => {
      const access = await resolveFeishuDmIngressAccess({
        cfg: createCfg({}),
        accountId: "default",
        dmPolicy: "allowlist",
        allowFrom: ["ou_sender"],
        senderOpenId,
        senderUserId,
        conversationId: "oc_dm",
        mayPair: false,
      });

      expect(access.senderAccess.allowed).toBe(true);
      expect(access.state.allowlists.dm.match.matchedPairs).toMatchObject([
        { subjectAuthentication },
      ]);
    },
  );
  it.each([
    [{}, false],
    [{ requireMention: true }, true],
    [{ groups: { oc_1: { requireMention: true } } }, true],
  ])("resolves open-group mention policy %j", (config, requireMention) => {
    expect(
      resolveFeishuReplyPolicy({
        cfg: createCfg({ groupPolicy: "open", ...config }),
        groupPolicy: "open",
        groupId: "oc_1",
      }),
    ).toEqual({ requireMention });
  });
  it("keeps wildcard fields hidden by a matched whole group entry", () => {
    const cfg = createCfg({
      groups: {
        "*": { tools: { allow: ["wildcard"] } },
        OC_EXACT: { requireMention: true },
      },
    });

    expect(resolveFeishuGroupToolPolicy({ cfg, groupId: "oc_exact" })).toBeUndefined();
    expect(resolveFeishuGroupToolPolicy({ cfg, groupId: "oc_missing" })).toEqual({
      allow: ["wildcard"],
    });
  });
  it("matches direct and case-insensitive group ids", () => {
    const cfg = FeishuConfigSchema.parse({ groups: { OC_UPPER: { requireMention: true } } });

    expect(hasExplicitFeishuGroupConfig({ cfg, groupId: "OC_UPPER" })).toBe(true);
    expect(hasExplicitFeishuGroupConfig({ cfg, groupId: "oc_upper" })).toBe(true);
  });
  it.each([
    ["user:oc_group_123", "oc_group_123", undefined, "block"],
    ["on_user_123", "ou_other", "on_user_123", "allow"],
  ] as const)(
    "matches sender identities without crossing user/chat namespaces: %s",
    async (allowed, senderOpenId, senderUserId, decision) => {
      expect(
        (
          await resolveFeishuGroupSenderActivationIngressAccess({
            cfg: createCfg({}),
            accountId: "default",
            chatId: "oc_group",
            allowFrom: [allowed],
            senderOpenId,
            senderUserId,
            requireMention: false,
            mentionedBot: true,
          })
        ).senderAccess.decision,
      ).toBe(decision);
    },
  );

  it("claims a verified stable id for the open_id on a direct message event", async () => {
    const result = await resolveFeishuDmIngressAccess({
      cfg: createCfg({}),
      accountId: "default",
      dmPolicy: "allowlist",
      allowFrom: ["ou_sender"],
      senderOpenId: "ou_sender",
      senderUserId: "u_sender",
      conversationId: "ou_sender",
      mayPair: false,
    });

    expect(result.senderAccess.decision).toBe("allow");
    expect(matchedSenderClaims(result, "dm")).toEqual([["feishu-id", "verified"]]);
    expect(result.state.allowlists.dm.match.matchedEntryIds).toEqual(["feishu-entry-1"]);
  });
  it.each([
    ["an event without open_id falls back to user_id", "u_sender", "u_sender", "u_sender"],
    ["the primary id is not an open_id", "u_sender", undefined, "u_sender"],
  ] as const)(
    "keeps the asserted claim when %s",
    async (_name, senderOpenId, senderUserId, allowed) => {
      const result = await resolveFeishuDmIngressAccess({
        cfg: createCfg({}),
        accountId: "default",
        dmPolicy: "allowlist",
        allowFrom: [allowed],
        senderOpenId,
        senderUserId,
        conversationId: senderOpenId,
        mayPair: false,
      });

      expect(result.senderAccess.decision).toBe("allow");
      expect(matchedSenderClaims(result, "dm").map(([, claim]) => claim)).toEqual(
        expect.arrayContaining(["asserted"]),
      );
      expect(matchedSenderClaims(result, "dm").map(([, claim]) => claim)).not.toContain("verified");
    },
  );
  it("keeps the user_id alias asserted next to a verified open_id", async () => {
    const result = await resolveFeishuDmIngressAccess({
      cfg: createCfg({}),
      accountId: "default",
      dmPolicy: "allowlist",
      allowFrom: ["u_sender"],
      senderOpenId: "ou_sender",
      senderUserId: "u_sender",
      conversationId: "ou_sender",
      mayPair: false,
    });

    expect(result.senderAccess.decision).toBe("allow");
    expect(matchedSenderClaims(result, "dm")).toEqual([["feishu-alt-id", "asserted"]]);
  });
  it("still blocks a direct sender outside the allowlist", async () => {
    const result = await resolveFeishuDmIngressAccess({
      cfg: createCfg({}),
      accountId: "default",
      dmPolicy: "allowlist",
      allowFrom: ["ou_owner"],
      senderOpenId: "ou_stranger",
      senderUserId: "u_stranger",
      conversationId: "ou_stranger",
      mayPair: false,
    });

    expect(result.senderAccess.decision).toBe("block");
    expect(matchedSenderClaims(result, "dm")).toEqual([]);
  });
  it.each([
    ["a live event sender", undefined, "verified"],
    ["a fetched message sender", "asserted", "asserted"],
  ] as const)("claims %s in a group as %s", async (_name, senderAuthentication, claim) => {
    const result = await resolveFeishuGroupSenderActivationIngressAccess({
      cfg: createCfg({}),
      accountId: "default",
      chatId: "oc_group",
      allowFrom: ["ou_sender"],
      senderOpenId: "ou_sender",
      senderUserId: "u_sender",
      requireMention: false,
      mentionedBot: true,
      ...(senderAuthentication ? { senderAuthentication } : {}),
    });

    expect(result.senderAccess.decision).toBe("allow");
    expect(matchedSenderClaims(result, "group")).toEqual([["feishu-id", claim]]);
  });
  it("does not claim a verified sender for the group conversation subject", async () => {
    const result = await resolveFeishuGroupConversationIngressAccess({
      cfg: createCfg({}),
      accountId: "default",
      chatId: "oc_group",
      groupPolicy: "allowlist",
      groupAllowFrom: ["oc_group"],
    });

    expect(result.ingress.admission).toBe("dispatch");
    expect(matchedSenderClaims(result, "group")).toEqual([["feishu-id", "asserted"]]);
  });
});
