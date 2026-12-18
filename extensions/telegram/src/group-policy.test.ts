import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import {
  resolveTelegramGroupRequireMention,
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
