import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import {
  resolveTelegramGroupRequireMention,
  resolveTelegramGroupSystemPrompt,
  resolveTelegramGroupToolPolicy,
} from "./group-policy.js";
import { resolveTelegramToken } from "./token.js";

describe("resolveTelegramGroupRequireMention", () => {
  const cfg = {
    channels: {
      telegram: {
        groups: { "*": { requireMention: true } },
        accounts: {
          Work: {
            groups: {
              "-100123": {
                requireMention: false,
                topics: { "7": { requireMention: true } },
              },
            },
          },
        },
      },
    },
  } as OpenClawConfig;

  it("reads groups from a mixed-case account key", () => {
    expect(resolveTelegramGroupRequireMention({ cfg, groupId: "-100123", accountId: "work" })).toBe(
      false,
    );
    expect(
      resolveTelegramGroupRequireMention({
        cfg,
        groupId: "-100123:topic:7",
        accountId: "work",
      }),
    ).toBe(true);
  });
});

it.each([
  ["ops-team", "Ops Team", "OPS-TEAM"],
  ["ops-team", "ops.team", "Ops Team"],
  ["default", "Default.", "DEFAULT"],
])(
  "applies the tool policy of the account whose credential was selected for %s",
  (accountId, first, second) => {
    const cfg = {
      channels: {
        telegram: {
          groups: { "*": { tools: { allow: ["exec"] } } },
          accounts: {
            [first]: { botToken: "first", groups: { "-1001": { tools: { deny: ["exec"] } } } },
            [second]: { botToken: "second", groups: { "-1001": { tools: { allow: ["exec"] } } } },
          },
        },
      },
    } satisfies OpenClawConfig;
    expect(resolveTelegramToken(cfg, { accountId }).token).toBe("first");
    expect(resolveTelegramGroupToolPolicy({ cfg, accountId, groupId: "-1001" })).toEqual({
      deny: ["exec"],
    });
  },
);

it.each([
  ["group", "-100123", "work", "Group rule"],
  ["topic", "-100123:topic:7", "work", "Group rule\n\nTopic rule"],
  ["topic without its own prompt", "-100123:topic:8", "work", "Group rule"],
  ["another group", "-100999", "work", "Default rule"],
  ["direct chat", "42", "work", "Direct rule"],
  ["direct chat topic", "42:topic:5", "work", "Direct rule\n\nDirect topic rule"],
  ["direct chat without config", "43", "work", undefined],
  ["another account", "-100123", "personal", undefined],
  ["unknown route", undefined, "work", undefined],
] as const)("resolves the configured prompt for a %s", (_name, groupId, accountId, expected) => {
  const cfg: OpenClawConfig = {
    channels: {
      telegram: {
        accounts: {
          work: {
            groups: {
              "-100123": {
                systemPrompt: " Group rule ",
                topics: { "7": { systemPrompt: "Topic rule" }, "8": {} },
              },
              "*": { systemPrompt: "Default rule" },
            },
            direct: {
              "42": {
                systemPrompt: "Direct rule",
                topics: { "5": { systemPrompt: "Direct topic rule" } },
              },
            },
          },
          personal: {},
        },
      },
    },
  };
  expect(resolveTelegramGroupSystemPrompt({ cfg, groupId, accountId })).toBe(expected);
});
