import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { SignalAccountConfig } from "../../../config/types.signal.js";
import { maybeRepairGroupAllowFromFallback } from "./allowfrom-fallback-migration.js";
import { maybeRepairAllowlistPolicyAllowFrom } from "./allowlist-policy-repair.js";
import { maybeRepairOpenPolicyAllowFrom } from "./open-policy-allowfrom.js";

const { readChannelAllowFromStoreMock } = vi.hoisted(() => ({
  readChannelAllowFromStoreMock: vi.fn(),
}));

vi.mock("../../../pairing/pairing-store.js", () => ({
  readChannelAllowFromStore: readChannelAllowFromStoreMock,
}));

vi.mock("../channel-capabilities.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../channel-capabilities.js")>();
  return {
    ...actual,
    getDoctorChannelCapabilities: (channelName?: string) => ({
      dmAllowFromMode: channelName === "matrix" ? "nestedOnly" : "topOnly",
      groupModel: "sender",
      groupAllowFromFallbackToAllowFrom: true,
      warnOnEmptyGroupSenderAllowlist: true,
    }),
  };
});

describe("doctor allowlist-policy repair", () => {
  beforeEach(() => {
    readChannelAllowFromStoreMock.mockReset();
  });

  it.each(["@alice:example.org,@eve:example.org", " ", 222])(
    "does not replace a value outside a list: %j",
    async (text) => {
      readChannelAllowFromStoreMock.mockResolvedValue(["@bob:example.org"]);
      const dm = { policy: "allowlist", allowFrom: text };
      const config = { channels: { matrix: { accounts: { bot2: { dm } } } } } as never;

      expect(await maybeRepairAllowlistPolicyAllowFrom(config)).toEqual({ config, changes: [] });
    },
  );

  it.each([
    ["inherited policy", [], {}, true],
    ["inherited allowlist", ["root-sender"], { dmPolicy: "allowlist" }, false],
    ["explicit empty allowlist", ["root-sender"], { allowFrom: [] }, true],
    ["explicit pairing override", [], { dmPolicy: "pairing" }, false],
  ] satisfies Array<[string, string[], SignalAccountConfig, boolean]>)(
    "resolves %s before recovering account senders",
    async (_name, rootAllowFrom, account, recovered) => {
      readChannelAllowFromStoreMock.mockImplementation(
        async (_channel: string, _env: NodeJS.ProcessEnv, accountId: string) =>
          accountId === "work" ? ["account-sender"] : [],
      );
      const cfg: OpenClawConfig = {
        channels: {
          signal: {
            dmPolicy: "allowlist",
            allowFrom: rootAllowFrom,
            accounts: { work: account },
          },
        },
      };

      const result = await maybeRepairAllowlistPolicyAllowFrom(cfg);

      expect(result.config.channels?.signal).toEqual({
        dmPolicy: "allowlist",
        allowFrom: rootAllowFrom,
        accounts: { work: recovered ? { ...account, allowFrom: ["account-sender"] } : account },
      });
      expect(result.changes).toEqual(
        recovered
          ? [
              '- channels.signal.accounts.work.allowFrom: restored 1 sender entry from pairing store (dmPolicy="allowlist").',
            ]
          : [],
      );
    },
  );

  it("restores matrix dm allowFrom from the pairing store into the nested path", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["@alice:example.org"]);

    const result = await maybeRepairAllowlistPolicyAllowFrom({
      channels: {
        matrix: { dm: { policy: "allowlist" } },
      },
    });

    expect(result.changes).toEqual([
      '- channels.matrix.dm.allowFrom: restored 1 sender entry from pairing store (dmPolicy="allowlist").',
    ]);
    expect(result.config.channels?.matrix?.allowFrom).toBeUndefined();
    expect(result.config.channels?.matrix?.dm?.allowFrom).toEqual(["@alice:example.org"]);
  });

  it("leaves the open DM wildcard for the open-policy repair without granting group access", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["999"]);
    const telegram = {
      dmPolicy: "allowlist",
      allowFrom: [],
      accounts: { bot2: { dmPolicy: "open", allowFrom: "*" } },
    };
    const result = await maybeRepairAllowlistPolicyAllowFrom({
      channels: { telegram },
    } as unknown as OpenClawConfig);
    const opened = maybeRepairOpenPolicyAllowFrom(result.config);
    const migrated = maybeRepairGroupAllowFromFallback(opened.config);
    expect(migrated.config.channels?.telegram?.accounts?.bot2).toEqual({
      dmPolicy: "open",
      allowFrom: ["*"],
    });
    expect(migrated.config.channels?.telegram?.groupAllowFrom).toEqual([]);
    expect((await maybeRepairAllowlistPolicyAllowFrom(migrated.config)).changes).toEqual([]);
  });

  it.each(["222", 222])(
    "keeps a scalar account sender %s when recovering parent DMs",
    async (sender) => {
      readChannelAllowFromStoreMock.mockResolvedValue(["999"]);
      const telegram = {
        dmPolicy: "allowlist",
        allowFrom: [],
        accounts: { bot2: { allowFrom: sender } },
      };
      const cfg = { channels: { telegram } } as unknown as OpenClawConfig;
      const result = await maybeRepairAllowlistPolicyAllowFrom(cfg);
      expect(result.config.channels?.telegram).toMatchObject({
        allowFrom: ["999"],
        groupAllowFrom: [],
        accounts: { bot2: { allowFrom: sender, groupAllowFrom: [sender] } },
      });
      expect(result.changes.join("\n")).not.toContain("999");
    },
  );

  it.each([
    ["one account", {}, {}, []],
    ["an unusable group list", { groupAllowFrom: false }, {}, []],
    ["a blank group list", { groupAllowFrom: " " }, {}, []],
    [
      "an account with its own allowFrom",
      { accounts: { bot2: { allowFrom: ["222"] } } },
      { accounts: { bot2: { allowFrom: ["222"], groupAllowFrom: ["222"] } } },
      [
        "- channels.telegram.accounts.bot2.groupAllowFrom: set from its allowFrom to keep group access. To remove someone later, delete them from both lists, and have the owner send /allowlist remove dm <ID> --store --channel telegram --account bot2 (needs commands.config: true and configWrites not turned off), or Doctor can add them again. If that empties this list, everyone in a group listed by ID can write to the bot, unless your group settings limit that. To prevent that, keep at least one ID in it.",
      ],
    ],
    [
      "an account with an unusable group list",
      { accounts: { bot2: { allowFrom: ["222"], groupAllowFrom: false } } },
      { accounts: { bot2: { allowFrom: ["222"], groupAllowFrom: ["222"] } } },
      [
        "- channels.telegram.accounts.bot2.groupAllowFrom: set from its allowFrom to keep group access. To remove someone later, delete them from both lists, and have the owner send /allowlist remove dm <ID> --store --channel telegram --account bot2 (needs commands.config: true and configWrites not turned off), or Doctor can add them again. If that empties this list, everyone in a group listed by ID can write to the bot, unless your group settings limit that. To prevent that, keep at least one ID in it.",
      ],
    ],
  ])(
    "keeps Telegram group access when it adds paired people: %s",
    async (_name, extra, kept, copied) => {
      readChannelAllowFromStoreMock.mockResolvedValue(["999"]);
      const telegram = { dmPolicy: "allowlist", allowFrom: [], ...extra };
      const cfg = { channels: { telegram } } as unknown as OpenClawConfig;

      const result = await maybeRepairAllowlistPolicyAllowFrom(cfg);

      expect(result.config.channels?.telegram).toEqual({
        dmPolicy: "allowlist",
        allowFrom: ["999"],
        groupAllowFrom: [],
        ...kept,
      });
      expect(result.changes).toEqual([
        '- channels.telegram.allowFrom: restored 1 sender entry from pairing store (dmPolicy="allowlist"). Restored senders can now also use native commands in groups, unless your command or group settings block them. To remove someone, delete their ID here, and have the owner send /allowlist remove dm <ID> --store --channel telegram --account default (needs commands.config: true and configWrites not turned off). Without that command, their saved pairing stays: Doctor can add them again, and private chats with their own dmPolicy "pairing" still let them in. Before you empty this list, restrict accounts with dmPolicy "open" or "*" in their own allowFrom, or they can let everyone in.',
        ...copied,
        "- channels.telegram.groupAllowFrom: set to [] to keep group access as it was. As before, everyone in a group listed by ID can write to the bot, unless your group settings limit that. People you add to allowFrom later can't write in groups through it; add them to groupAllowFrom for that.",
      ]);
      expect(await maybeRepairAllowlistPolicyAllowFrom(result.config)).toEqual({
        config: result.config,
        changes: [],
      });
    },
  );

  it.each([
    ["the channel's is unusable", ["111"], false, ["222"], ["222"]],
    ["its own is unusable", [], undefined, false, []],
    ["its own is null", [], undefined, null, []],
  ])(
    "gives a Telegram account the right group list when %s",
    async (_name, allowFrom, groupAllowFrom, own, expected) => {
      readChannelAllowFromStoreMock.mockResolvedValue(["999"]);
      const bot2 = { allowFrom: [], groupAllowFrom: own };
      const telegram = { dmPolicy: "allowlist", allowFrom, groupAllowFrom, accounts: { bot2 } };
      const cfg = { channels: { telegram } } as unknown as OpenClawConfig;

      const result = await maybeRepairAllowlistPolicyAllowFrom(cfg);

      expect(result.config.channels?.telegram?.accounts?.bot2).toEqual({
        allowFrom: ["999"],
        groupAllowFrom: expected,
      });
      const replaced = result.changes.filter((change) => change.includes("replaced with []"));
      expect(replaced).toHaveLength(own ? 0 : 1);
    },
  );

  it("skips disabled channel and account entries", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["alice"]);

    const cfg: OpenClawConfig = {
      channels: {
        telegram: { enabled: false, dmPolicy: "allowlist" },
        signal: { accounts: { disabled: { enabled: false, dmPolicy: "allowlist" } } },
      },
    };

    const expected = { config: structuredClone(cfg), changes: [] };
    expect(await maybeRepairAllowlistPolicyAllowFrom(cfg)).toEqual(expected);
    expect(readChannelAllowFromStoreMock).not.toHaveBeenCalled();
  });
});
