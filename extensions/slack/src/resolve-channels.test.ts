import type { OpenClawConfig, SlackChannelConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createQueuedWizardPrompter,
  createSetupWizardAdapter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import { mergeSlackAccountConfig } from "./accounts.js";
import { mergeSlackBoundChannelEntries } from "./channel-policy-state.js";
import { slackSetupPlugin } from "./channel.setup.js";
import { resolveSlackUserAllowed } from "./monitor/allow-list.js";
import { resolveSlackChannelConfig } from "./monitor/channel-config.js";
import { assertEnterpriseSlackPolicyConfig } from "./monitor/enterprise-install.js";
import { resolveSlackChannelAllowlist } from "./resolve-channels.js";
import { slackSetupWizard } from "./setup-surface.js";

const { list, createClient } = vi.hoisted(() => ({
  list: vi.fn(),
  createClient: vi.fn(),
}));

// mock-isolation: channel lookup uses the fixture client instead of real Slack network clients.
vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createSlackLookupClient: createClient,
}));

function channel(id: string, name: string) {
  return { id, name, is_archived: false };
}
function lookup(entries: string[], channels: ReturnType<typeof channel>[] = []) {
  list.mockResolvedValue({ channels });
  return resolveSlackChannelAllowlist({
    token: "xoxb-test",
    entries,
    client: { conversations: { list } } as never,
  });
}

beforeEach(() => {
  list.mockReset();
  createClient.mockReset().mockReturnValue({ conversations: { list } });
});

async function configureChannels(
  cfg: OpenClawConfig,
  options: { token?: string; entries?: string; channels?: ReturnType<typeof channel>[] } = {},
) {
  list.mockResolvedValue({
    channels: options.channels ?? [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")],
  });
  const queued = createQueuedWizardPrompter({
    confirmValues: [!options.token, true, true],
    selectValues: ["allowlist"],
    textValues: [...(options.token ? [options.token] : []), options.entries ?? "#staff, #new-room"],
  });
  return runSetupWizardConfigure({
    configure: createSetupWizardAdapter({
      plugin: {
        id: slackSetupPlugin.id,
        meta: slackSetupPlugin.meta,
        capabilities: slackSetupPlugin.capabilities,
        config: {
          listAccountIds: slackSetupPlugin.config.listAccountIds,
          defaultAccountId: slackSetupPlugin.config.defaultAccountId,
          resolveAccount: slackSetupPlugin.config.resolveAccount,
        },
        setupContract: slackSetupPlugin.setupContract,
      },
      wizard: slackSetupWizard,
    }).configure,
    cfg,
    prompter: queued.prompter,
    options: { secretInputMode: "plaintext" as const },
  });
}

it.each([true, false])("keeps sibling access disabled (local policy: %s)", async (ownsPolicy) => {
  const result = await configureChannels({
    channels: {
      slack: {
        enabled: true,
        defaultAccount: "default",
        groupPolicy: "disabled",
        channels: { CROOT0001: { enabled: true } },
        accounts: {
          default: {
            botToken: "xoxb-test",
            appToken: "xapp-test",
            ...(ownsPolicy ? { groupPolicy: "allowlist" as const } : {}),
            channels: { "#staff": { enabled: true, systemPrompt: "Account A only." } },
          },
          sibling: { botToken: "xoxb-sibling", appToken: "xapp-sibling" },
        },
      },
    },
  });
  expect(mergeSlackAccountConfig(result.cfg, "default").groupPolicy).toBe(
    ownsPolicy ? "allowlist" : "disabled",
  );
  const sibling = mergeSlackAccountConfig(result.cfg, "sibling");
  expect(sibling.groupPolicy !== "disabled" && sibling.channels?.CROOT0001?.enabled === true).toBe(
    false,
  );
});

it.each([true, false])("keeps resolved room rules (quiet enabled: %s)", async (quietEnabled) => {
  const main = {
    requireMention: false,
    users: ["UOWNER001"],
    systemPrompt: "Private instructions.",
    tools: { deny: ["exec"] },
  };
  const quiet = {
    enabled: quietEnabled,
    users: ["UOWNER001"],
    systemPrompt: "Quiet instructions.",
  };
  createClient.mockImplementation((token: string) => ({
    conversations: {
      list: token.startsWith("xoxp-") ? async () => ({ channels: [] }) : list,
    },
  }));
  const result = await configureChannels(
    {
      channels: {
        slack: {
          enabled: true,
          defaultAccount: "default",
          botToken: "xoxb-test",
          appToken: "xapp-test",
          userToken: "xoxp-partial",
          groupPolicy: "allowlist",
          channels: { "#main": main, "#quiet": quiet },
        },
      },
    },
    {
      entries: quietEnabled ? "#main, #quiet, #new-room" : "#main, #new-room",
      channels: [
        channel("CMAIN0001", "main"),
        channel("CQUIETA01", "quiet"),
        channel("CNEW00001", "new-room"),
      ],
    },
  );
  expect(result.cfg.channels?.slack?.channels).toEqual({
    CMAIN0001: {
      requireMention: false,
      users: ["UOWNER001"],
      systemPrompt: "Private instructions.",
      tools: { deny: ["exec"] },
    },
    CQUIETA01: { enabled: quietEnabled, users: ["UOWNER001"], systemPrompt: "Quiet instructions." },
    CNEW00001: { enabled: true },
  });
});

it.each(["workspace-b", "grid", "rotated"])(
  "starts fresh when the credential changes to %s",
  async (destination) => {
    const rule = { enabled: true, systemPrompt: "Workspace A only.", tools: { deny: ["exec"] } };
    const quiet = { enabled: false, systemPrompt: "Hidden workspace A rule." };
    const qualified = "team:T22222222:channel:CSTAFFB01";
    createClient.mockImplementation((token: string) => ({
      conversations: {
        list: async () => ({
          channels: [
            channel(token === "xoxb-workspace-b" ? "CSTAFFB01" : "CMAIN0001", "staff"),
            channel("CNEW00001", "new-room"),
          ],
        }),
      },
    }));
    const result = await configureChannels(
      {
        channels: {
          slack: {
            enabled: true,
            mode: "http",
            botToken: "xoxb-test",
            signingSecret: "test-signing-secret",
            groupPolicy: "allowlist",
            channels: { "#staff": rule, "#quiet": quiet },
          },
        },
      },
      { token: `xoxb-${destination}`, entries: destination === "grid" ? qualified : undefined },
    );
    expect(result.cfg.channels?.slack?.channels).toEqual(
      destination === "grid"
        ? { [qualified]: { enabled: true } }
        : {
            [destination === "workspace-b" ? "CSTAFFB01" : "CMAIN0001"]: { enabled: true },
            CNEW00001: { enabled: true },
          },
    );
  },
);

it("keeps private account rules out of a sibling workspace after a wizard edit", async () => {
  const result = await configureChannels({
    channels: {
      slack: {
        groupPolicy: "allowlist",
        channels: { CROOT0001: { enabled: true } },
        accounts: {
          default: {
            botToken: "xoxb-test",
            appToken: "xapp-test",
            channels: { "#staff": { systemPrompt: "Account A only." } },
          },
          sibling: { botToken: "xoxb-sibling", appToken: "xapp-sibling" },
        },
      },
    },
  });
  expect(
    resolveSlackChannelConfig({
      teamId: "T22222222",
      channelId: "CMAIN0001",
      channelName: "other-room",
      allowUnscoped: true,
      channels: mergeSlackAccountConfig(result.cfg, "sibling").channels,
    })?.systemPrompt,
  ).toBeUndefined();
});

it.each<{
  name: string;
  channels: Record<string, SlackChannelConfig>;
  entries: string;
  lookup: ReturnType<typeof channel>[];
  expected: Record<string, SlackChannelConfig>;
  allowed: boolean;
  owned?: boolean;
  teamId?: string;
  restricted?: boolean;
  rootPolicy?: "allowlist" | "disabled";
}>([
  {
    name: "unresolved aliases",
    channels: { "#staff": { enabled: true, users: ["UOWNER001"] }, staff: { enabled: false } },
    entries: "#staff, #new-room",
    lookup: [channel("CNEW00001", "new-room")],
    expected: { CNEW00001: { enabled: true }, "#staff": { enabled: true } },
    allowed: true,
  },
  {
    name: "resolved hidden alias",
    channels: { staff: { enabled: false }, "#staff": { enabled: true, users: ["UOWNER001"] } },
    entries: "#staff, #new-room",
    lookup: [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")],
    expected: { CMAIN0001: { enabled: true }, CNEW00001: { enabled: true } },
    allowed: true,
  },
  {
    name: "duplicate resolved aliases",
    channels: {
      "#staff": { users: ["UOWNER001"], requireMention: false },
      staff: { systemPrompt: "Keep this.", requireMention: true },
    },
    entries: "staff, #staff, #new-room",
    lookup: [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")],
    expected: { CMAIN0001: { enabled: true }, CNEW00001: { enabled: true } },
    allowed: true,
  },
  {
    name: "omitted enabled alias",
    channels: {
      "#staff": { enabled: true, users: ["UOWNER001"] },
      staff: { enabled: true, tools: { deny: ["exec"] } },
    },
    entries: "#staff, #new-room",
    lookup: [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")],
    expected: { CMAIN0001: { enabled: true }, CNEW00001: { enabled: true } },
    allowed: true,
  },
  {
    name: "disabled ID alias",
    channels: {
      CMAIN0001: { enabled: false, systemPrompt: "ID rule." },
      "#staff": { users: ["UOWNER001"] },
    },
    entries: "#staff, #new-room",
    lookup: [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")],
    expected: { CMAIN0001: { enabled: true }, CNEW00001: { enabled: true } },
    allowed: true,
  },
  {
    name: "disabled wildcard defaults",
    channels: {
      "#staff": { enabled: true },
      "*": {
        enabled: false,
        requireMention: false,
        users: ["UOWNER001"],
        systemPrompt: "Wildcard rule.",
      },
    },
    entries: "#staff, #new-room",
    lookup: [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")],
    expected: { CMAIN0001: { enabled: true }, CNEW00001: { enabled: true } },
    allowed: true,
  },
  {
    name: "account-owned qualified map with inherited disabled policy",
    channels: { "team:T11111111:channel:CMAIN0001": { enabled: true, users: ["UOWNER001"] } },
    entries: "team:T11111111:channel:CMAIN0001, team:T11111111:channel:CNEW00001",
    lookup: [],
    expected: { "team:T11111111:channel:CMAIN0001": { enabled: true, users: ["UOWNER001"] } },
    owned: true,
    teamId: "T11111111",
    rootPolicy: "disabled",
    allowed: false,
    restricted: true,
  },
  {
    name: "qualified shadowed disable",
    channels: {
      "team:T11111111:channel:CMAIN0001": { systemPrompt: "Active rule." },
      "TEAM:T11111111:CHANNEL:CMAIN0001": { enabled: false },
    },
    entries: "team:T11111111:channel:CMAIN0001, team:T11111111:channel:CNEW00001",
    lookup: [],
    expected: {
      "team:T11111111:channel:CMAIN0001": { enabled: true },
      "team:T11111111:channel:CNEW00001": { enabled: true },
    },
    teamId: "T11111111",
    allowed: true,
  },
  {
    name: "account-owned qualified duplicate",
    channels: {
      "team:T11111111:channel:CMAIN0001": { enabled: true },
      "TEAM:T11111111:CHANNEL:CMAIN0001": { users: ["UOUTSIDE1"] },
      "*": { enabled: false, users: ["UOWNER001"] },
    },
    entries:
      "team:T11111111:channel:CMAIN0001, TEAM:T11111111:CHANNEL:CMAIN0001, team:T11111111:channel:CNEW00001",
    lookup: [],
    expected: {
      "team:T11111111:channel:CMAIN0001": { enabled: true },
      "TEAM:T11111111:CHANNEL:CMAIN0001": { users: ["UOUTSIDE1"] },
      "*": { enabled: false, users: ["UOWNER001"] },
    },
    owned: true,
    teamId: "T11111111",
    allowed: true,
    restricted: true,
  },
  {
    name: "account-owned shadowed selector",
    channels: {
      "TEAM:T11111111:CHANNEL:CMAIN0001": { enabled: true, users: ["UOUTSIDE1"] },
      "*": { enabled: false, users: ["UOWNER001"] },
    },
    entries: "TEAM:T11111111:CHANNEL:CMAIN0001, team:T11111111:channel:CNEW00001",
    lookup: [],
    expected: {
      "TEAM:T11111111:CHANNEL:CMAIN0001": { enabled: true, users: ["UOUTSIDE1"] },
      "*": { enabled: false, users: ["UOWNER001"] },
    },
    owned: true,
    teamId: "T11111111",
    allowed: false,
    restricted: true,
  },
])(
  "matches main for $name",
  async ({
    channels,
    entries,
    lookup: lookupChannels,
    expected,
    allowed,
    owned,
    teamId,
    restricted,
    rootPolicy,
  }) => {
    const account = { botToken: "xoxb-test", appToken: "xapp-test", channels };
    const result = await configureChannels(
      {
        channels: {
          slack: owned
            ? { groupPolicy: rootPolicy, accounts: { default: account } }
            : { ...account, groupPolicy: rootPolicy },
        },
      },
      { entries, channels: lookupChannels },
    );
    const configured = mergeSlackAccountConfig(result.cfg, "default");
    const saved = configured.channels;
    expect(saved).toEqual(expected);
    expect(Object.keys(saved ?? {})).toEqual(Object.keys(expected));
    const bindings = new Map(
      Object.keys(saved ?? {})
        .filter((key) => key === "#staff" || key === "staff")
        .map((key) => [key, "CMAIN0001"]),
    );
    const policy = resolveSlackChannelConfig({
      teamId,
      allowUnscoped: !teamId,
      channelId: "CMAIN0001",
      channelName: "staff",
      channels: mergeSlackBoundChannelEntries(saved, bindings),
    });
    expect(policy?.allowed === true && configured.groupPolicy !== "disabled").toBe(allowed);
    expect(policy?.requireMention).toBe(true);
    expect(configured.groupPolicy).toBe(rootPolicy ?? "allowlist");
    expect(resolveSlackUserAllowed({ allowList: policy?.users, userId: "UOWNER001" })).toBe(true);
    expect(resolveSlackUserAllowed({ allowList: policy?.users, userId: "UOUTSIDE1" })).toBe(
      !restricted,
    );
  },
);

it("keeps main's account-owned qualified map when replacing the credential", async () => {
  const result = await configureChannels(
    {
      channels: {
        slack: {
          groupPolicy: "allowlist",
          accounts: {
            default: {
              mode: "http",
              botToken: "xoxb-grid",
              signingSecret: "test-signing-secret",
              channels: {
                "team:T11111111:channel:CMAIN0001": { systemPrompt: "Grid instructions." },
              },
            },
          },
        },
      },
    },
    { token: "xoxb-workspace" },
  );
  expect(mergeSlackAccountConfig(result.cfg, "default").channels).toEqual({
    "team:T11111111:channel:CMAIN0001": { systemPrompt: "Grid instructions." },
  });
});

it("keeps an empty Grid map valid after setup", async () => {
  const result = await configureChannels(
    {
      channels: {
        slack: {
          groupPolicy: "allowlist",
          accounts: {
            default: {
              mode: "http",
              botToken: "xoxb-grid",
              signingSecret: "test-signing-secret",
              channels: {},
            },
          },
        },
      },
    },
    { entries: "CNEW00001" },
  );
  const config = mergeSlackAccountConfig(result.cfg, "default");
  expect(() => assertEnterpriseSlackPolicyConfig({ config, accountId: "default" })).not.toThrow();
  expect(config.channels).toEqual({});
});

it("keeps stable selections independent of hidden name lookup", async () => {
  const deniedList = vi.fn().mockRejectedValue(new Error("missing_scope"));
  createClient.mockReturnValue({ conversations: { list: deniedList } });
  const result = await configureChannels(
    {
      channels: {
        slack: {
          botToken: "xoxb-test",
          appToken: "xapp-test",
          channels: {
            CMAIN0001: { users: ["UOWNER001"] },
            "#quiet": { enabled: false, systemPrompt: "Hidden rule." },
          },
        },
      },
    },
    { entries: "CMAIN0001, <#CNEW00001|new-room>" },
  );
  expect(result.cfg.channels?.slack?.channels).toEqual({
    CMAIN0001: { enabled: true },
    CNEW00001: { enabled: true },
  });
  expect(deniedList).not.toHaveBeenCalled();
});

it("keeps plain ID rules when retaining an existing secret reference", async () => {
  const result = await configureChannels(
    {
      channels: {
        slack: {
          botToken: { source: "store", provider: "default", id: "slack-test-bot" },
          appToken: "xapp-test",
          channels: {
            CMAIN0001: { users: ["UOWNER001"], systemPrompt: "Keep this rule." },
            CQUIETA01: { enabled: false, systemPrompt: "Keep this disabled rule." },
          },
        },
      },
    },
    { entries: "CMAIN0001, CNEW00001" },
  );
  expect(result.cfg.channels?.slack?.botToken).toEqual({
    source: "store",
    provider: "default",
    id: "slack-test-bot",
  });
  expect(result.cfg.channels?.slack?.channels).toEqual({
    CMAIN0001: { users: ["UOWNER001"], systemPrompt: "Keep this rule." },
    CQUIETA01: { enabled: false, systemPrompt: "Keep this disabled rule." },
    CNEW00001: { enabled: true },
  });
  expect(list).not.toHaveBeenCalled();
});

it("returns stable channel ids without listing a workspace", async () => {
  const res = await lookup(["C01CU3R54A1", "channel:G0AFBKXS3CP", "<#C0AG61APJ3B|general>"]);

  expect(res.map((entry) => entry.id)).toEqual(["C01CU3R54A1", "G0AFBKXS3CP", "C0AG61APJ3B"]);
  expect(list).not.toHaveBeenCalled();
});

it("does not misclassify a bare channel name starting with c/g as an id (#155820)", async () => {
  const res = await lookup(
    ["general", "c0ag61apj3b", "#c0ag61apj3b"],
    [channel("C0AG61APJ3B", "general"), channel("C01234567", "c0ag61apj3b")],
  );

  expect(list).toHaveBeenCalledOnce();
  expect(res[0]).toEqual({
    input: "general",
    resolved: true,
    id: "C0AG61APJ3B",
    name: "general",
    archived: false,
  });
  expect(res[1]).toMatchObject({ resolved: true, id: "C0AG61APJ3B" });
  expect(res[2]).toMatchObject({ resolved: true, id: "C01234567" });
});

it("keeps folded letter-second ids as ids when a namesake channel exists", async () => {
  const res = await lookup(
    ["general", "ca1234567", "channel:ga1234567", "#ca1234567"],
    [channel("C0AG61APJ3B", "general"), channel("C09876543", "ca1234567")],
  );

  expect(res.map((entry) => entry.id)).toEqual([
    "C0AG61APJ3B",
    "CA1234567",
    "GA1234567",
    "C09876543",
  ]);
});

it.each(["D0AFBKXS3CP", "", " \t\n "])(
  "keeps %j unresolved instead of accepting it as a channel id",
  async (input) => {
    const res = await lookup([input]);

    expect(res[0]?.resolved).toBe(false);
  },
);

it.each(["team:T11111111:user:U01234567", "team:T11111111:channel:%ZZ"])(
  "keeps qualified target ordering and lookup boundaries for %s",
  async (input) => {
    list.mockResolvedValue({ channels: [] });
    const first = "team:T22222222:channel:C01234567";
    const last = "team:T33333333:channel:C01234567";

    const result = await resolveSlackChannelAllowlist({
      token: "lookup-fixture",
      entries: [first, input, last],
    });

    expect(result).toEqual([
      { input: first, resolved: true, id: first },
      { input, resolved: false },
      { input: last, resolved: true, id: last },
    ]);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
  },
);
