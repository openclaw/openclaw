import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import {
  resolveWhatsAppGroupRequireMention,
  resolveWhatsAppGroupSystemPrompt,
  resolveWhatsAppGroupToolPolicy,
} from "./group-policy.js";

describe("whatsapp group policy", () => {
  it("resolves exact, wildcard, and unconfigured policies", () => {
    const cfg = {
      channels: {
        whatsapp: {
          groups: {
            "1203630@g.us": {
              requireMention: false,
              tools: { deny: ["exec"] },
            },
            "*": {
              requireMention: true,
              tools: { allow: ["message.send"] },
            },
          },
        },
      },
    } as OpenClawConfig;

    expect(resolveWhatsAppGroupRequireMention({ cfg, groupId: "1203630@g.us" })).toBe(false);
    expect(resolveWhatsAppGroupRequireMention({ cfg, groupId: "other@g.us" })).toBe(true);
    expect(resolveWhatsAppGroupToolPolicy({ cfg, groupId: "1203630@g.us" })).toEqual({
      deny: ["exec"],
    });
    expect(resolveWhatsAppGroupToolPolicy({ cfg, groupId: "other@g.us" })).toEqual({
      allow: ["message.send"],
    });
    expect(resolveWhatsAppGroupRequireMention({ cfg: {}, groupId: "other@g.us" })).toBe(true);
    expect(resolveWhatsAppGroupToolPolicy({ cfg: {}, groupId: "other@g.us" })).toBeUndefined();
  });

  it("uses account groups and preserves the single-account empty fallback", () => {
    const overrideCfg = {
      channels: {
        whatsapp: {
          groups: { "1203630@g.us": { requireMention: false } },
          accounts: {
            work: { groups: { "1203630@g.us": { requireMention: true } } },
          },
        },
      },
    } as OpenClawConfig;
    const fallbackCfg = {
      channels: {
        whatsapp: {
          groups: { "1203630@g.us": { requireMention: false } },
          accounts: { work: { groups: {} } },
        },
      },
    } as OpenClawConfig;

    expect(
      resolveWhatsAppGroupRequireMention({
        cfg: overrideCfg,
        accountId: "work",
        groupId: "1203630@g.us",
      }),
    ).toBe(true);
    expect(
      resolveWhatsAppGroupRequireMention({
        cfg: fallbackCfg,
        accountId: "work",
        groupId: "1203630@g.us",
      }),
    ).toBe(false);
  });

  it("prefers sender-scoped tools", () => {
    const cfg = {
      channels: {
        whatsapp: {
          groups: {
            "1203630@g.us": {
              tools: { deny: ["exec"] },
              toolsBySender: { "channel:whatsapp:alice": { allow: ["message.send"] } },
            },
          },
        },
      },
    } as OpenClawConfig;

    expect(
      resolveWhatsAppGroupToolPolicy({
        cfg,
        groupId: "1203630@g.us",
        senderId: "alice",
      }),
    ).toEqual({ allow: ["message.send"] });
  });
});

describe.each([
  { chatType: "group", map: "groups", otherMap: "direct", chat: "1203630@g.us" },
  { chatType: "direct", map: "direct", otherMap: "groups", chat: "+15550000001" },
] as const)("whatsapp $chatType system prompt", ({ chatType, map, otherMap, chat }) => {
  const wildcard = { "*": { systemPrompt: "wildcard" } };
  const resolve = (whatsapp: object, accountId?: string, groupId: string | undefined = chat) =>
    resolveWhatsAppGroupSystemPrompt({
      cfg: { channels: { whatsapp } } as OpenClawConfig,
      accountId,
      chatType,
      groupId,
    });

  it.each<[string, Record<string, { systemPrompt?: string | null }> | undefined, string?]>([
    ["a trimmed specific entry", { [chat]: { systemPrompt: "  chosen  " }, ...wildcard }, "chosen"],
    [
      "the wildcard for an unlisted chat",
      { other: { systemPrompt: "other" }, ...wildcard },
      "wildcard",
    ],
    ["the wildcard for an entry without a prompt", { [chat]: {}, ...wildcard }, "wildcard"],
    ["the wildcard for a null prompt", { [chat]: { systemPrompt: null }, ...wildcard }, "wildcard"],
    ["nothing for an empty prompt", { [chat]: { systemPrompt: "" }, ...wildcard }],
    ["nothing for a blank prompt", { [chat]: { systemPrompt: "   " }, ...wildcard }],
    ["nothing for another chat's entry", { other: { systemPrompt: "other" } }],
    ["nothing without a map", undefined],
  ])("selects %s", (_name, entries, expected) => {
    const unrelated = { "*": { systemPrompt: "wrong conversation kind" } };
    expect(resolve({ [map]: entries, [otherMap]: unrelated })).toBe(expected);
  });

  it("selects nothing without a chat, even with a wildcard", () => {
    expect(resolve({ [map]: wildcard }, undefined, "")).toBeUndefined();
  });

  it("uses the account's own map, the shared map and the default account", () => {
    const whatsapp = {
      defaultAccount: "work",
      [map]: { "*": { systemPrompt: "shared" } },
      accounts: {
        work: { [map]: { [chat]: { systemPrompt: "work" } } },
        home: {},
        muted: { [map]: { other: { systemPrompt: "other" } } },
      },
    };
    expect(resolve(whatsapp, "work")).toBe("work");
    expect(resolve(whatsapp)).toBe("work");
    expect(resolve(whatsapp, "home")).toBe("shared");
    expect(resolve(whatsapp, "muted")).toBeUndefined();
  });
});

it("finds a direct chat's prompt from its phone JID and ignores other chat types", () => {
  const cfg = {
    channels: { whatsapp: { direct: { "+15550000001": { systemPrompt: "chosen" } } } },
  } as OpenClawConfig;
  const resolve = (chatType: string, groupId?: string) =>
    resolveWhatsAppGroupSystemPrompt({ cfg, chatType, groupId });
  expect(resolve("direct", "15550000001@s.whatsapp.net")).toBe("chosen");
  expect(resolve("channel", "+15550000001")).toBeUndefined();
});
