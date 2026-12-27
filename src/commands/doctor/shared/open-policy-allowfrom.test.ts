import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { GoogleChatConfigSchema } from "../../../config/zod-schema.providers-googlechat.js";
import {
  collectOpenPolicyAllowFromWarnings,
  maybeRepairOpenPolicyAllowFrom,
} from "./open-policy-allowfrom.js";

describe("doctor open-policy allowFrom repair", () => {
  it("repairs top-level googlechat allowFrom", () => {
    const result = maybeRepairOpenPolicyAllowFrom({
      channels: {
        googlechat: {
          dmPolicy: "open",
        },
      },
    });

    expect(result.changes).toEqual([
      '- channels.googlechat.allowFrom: set to ["*"] (required by dmPolicy="open")',
    ]);
    expect(result.config.channels?.googlechat?.allowFrom).toEqual(["*"]);
    expect(GoogleChatConfigSchema.safeParse(result.config.channels?.googlechat).success).toBe(true);
  });

  it("repairs per-account open dmPolicy without allowFrom", () => {
    const result = maybeRepairOpenPolicyAllowFrom({
      channels: {
        discord: {
          accounts: {
            work: {
              dmPolicy: "open",
            },
          },
        },
      },
    });

    expect(result.config.channels?.discord?.accounts?.work?.allowFrom).toEqual(["*"]);
  });

  it("does not widen QQBot chat access while allowFrom protects native approvals", () => {
    const config = {
      channels: {
        qqbot: {
          dmPolicy: "open",
          allowFrom: ["openclaw:approval-disabled"],
          accounts: {
            work: {
              dmPolicy: "open",
              allowFrom: ["OPERATOR"],
            },
          },
        },
      },
    } as unknown as OpenClawConfig;

    const first = maybeRepairOpenPolicyAllowFrom(config);
    const second = maybeRepairOpenPolicyAllowFrom(first.config);

    expect(first).toEqual({ config, changes: [] });
    expect(second).toEqual({ config, changes: [] });
  });

  it.each([
    ["main account", { dmPolicy: "open", allowFrom: ["111"] }, ["channels.telegram"]],
    [
      "second account",
      { accounts: { work: { dmPolicy: "open", allowFrom: ["accessGroup:staff"] } } },
      ["channels.telegram.accounts.work"],
    ],
    [
      "inherited list",
      { dmPolicy: "allowlist", allowFrom: ["111"], accounts: { work: { dmPolicy: "open" } } },
      ["channels.telegram.accounts.work"],
    ],
    [
      "account wildcard ignored by the channel",
      { allowFrom: ["111"], accounts: { work: { dmPolicy: "open", allowFrom: ["*"] } } },
      ["channels.telegram.accounts.work"],
    ],
    [
      "inherited policy",
      { dmPolicy: "open", allowFrom: ["*"], accounts: { work: { allowFrom: ["not-an-id"] } } },
      ["channels.telegram.accounts.work"],
    ],
  ] satisfies Array<[string, NonNullable<OpenClawConfig["channels"]>["telegram"], string[]]>)(
    "only warns when open DMs are limited by a list: %s",
    (_name, telegram, prefixes) => {
      const config: OpenClawConfig = { channels: { telegram } };

      const result = maybeRepairOpenPolicyAllowFrom(config);

      expect(result).toEqual({
        config,
        changes: [],
        warnings: prefixes.map((prefix) => expect.stringContaining(`${prefix}.dmPolicy is "open"`)),
      });
      const text = result.warnings?.join("\n");
      expect(text).toContain('add "*"');
      expect(text).toContain('to "allowlist"');
      expect(text).toContain("may also widen group access");
      expect(text).not.toMatch(/111|staff|not-an-id|pairing/);
    },
  );

  it("names the nested policy key", () => {
    const config: OpenClawConfig = {
      channels: { matrix: { dm: { policy: "open", allowFrom: ["@a:example.org"] } } },
    };
    const result = maybeRepairOpenPolicyAllowFrom(config);
    expect(result.config).toEqual(config);
    expect(result.warnings).toEqual([
      expect.stringContaining('channels.matrix.dm.policy is "open"'),
    ]);
  });

  it.each([
    { matrix: { enabled: false, dm: { policy: "open", allowFrom: ["@a:example.org"] } } },
    { matrix: { dm: { enabled: false, policy: "open", allowFrom: ["@a:example.org"] } } },
    {
      telegram: {
        accounts: { work: { enabled: false, dmPolicy: "open" as const, allowFrom: ["111"] } },
      },
    },
  ] satisfies OpenClawConfig["channels"][])(
    "keeps the list of a disabled scope quietly",
    (channels) => {
      const config: OpenClawConfig = { channels };
      expect(maybeRepairOpenPolicyAllowFrom(config)).toEqual({ config, changes: [] });
    },
  );

  it.each([
    [["maintainer"], true],
    [undefined, false],
  ])("mentions Discord roles that allowlist would admit: %s", (dmAllowRoles, mentioned) => {
    const work = { dmPolicy: "open" as const, allowFrom: ["111"], dmAllowRoles };
    const config: OpenClawConfig = { channels: { discord: { accounts: { work } } } };

    const text = maybeRepairOpenPolicyAllowFrom(config).warnings?.join("\n") ?? "";

    expect(text).toContain('channels.discord.accounts.work.dmPolicy to "allowlist"');
    expect(text.includes("channels.discord.accounts.work.dmAllowRoles")).toBe(mentioned);
  });

  it("turns a text wildcard into a list", () => {
    const config = { channels: { matrix: { dm: { policy: "open", allowFrom: "*" } } } } as never;

    expect(maybeRepairOpenPolicyAllowFrom(config).config.channels?.matrix?.dm).toEqual({
      policy: "open",
      allowFrom: ["*"],
    });
  });

  it.each(["@alice:example.org,@bob:example.org", " ", 222])(
    "keeps a value outside a list in an account: %j",
    (text) => {
      const dm = { policy: "open", allowFrom: text };
      const config = { channels: { matrix: { accounts: { bot2: { dm } } } } } as never;

      expect(maybeRepairOpenPolicyAllowFrom(config)).toEqual({ config, changes: [] });
    },
  );

  it.each([{ allowFrom: [] }, {}])("still opens an empty or missing list", (list) => {
    const first = maybeRepairOpenPolicyAllowFrom({
      channels: { telegram: { dmPolicy: "open", ...list } },
    });
    expect(first.config.channels?.telegram?.allowFrom).toEqual(["*"]);
    expect(maybeRepairOpenPolicyAllowFrom(first.config).changes).toEqual([]);
  });

  it("formats open-policy wildcard warnings", () => {
    const warnings = collectOpenPolicyAllowFromWarnings({
      changes: ['- channels.signal.allowFrom: set to ["*"] (required by dmPolicy="open")'],
      doctorFixCommand: "openclaw doctor --fix",
    });

    expect(warnings).toEqual([
      '- channels.signal.allowFrom: set to ["*"] (required by dmPolicy="open")',
      '- Run "openclaw doctor --fix" to add missing allowFrom wildcards.',
    ]);
  });
});
