import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createQueuedWizardPrompter,
  createSetupWizardAdapter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import { slackSetupPlugin } from "./channel.setup.js";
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
  options: { token?: string; entries?: string } = {},
) {
  list.mockResolvedValue({
    channels: [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")],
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
  expect(result.cfg.channels?.slack?.groupPolicy).toBe("disabled");
  expect(result.cfg.channels?.slack?.channels).toEqual({ CROOT0001: { enabled: true } });
  expect(result.cfg.channels?.slack?.accounts?.default?.groupPolicy).toBe("allowlist");
});

it("keeps private-room rules on the bot-resolved ID after a wizard edit", async () => {
  const rule = {
    requireMention: false,
    users: ["UOWNER001"],
    systemPrompt: "Private instructions.",
    tools: { deny: ["exec"] },
  };
  createClient.mockImplementation((token: string) => ({
    conversations: {
      list: token.startsWith("xoxp-") ? async () => ({ channels: [] }) : list,
    },
  }));
  const result = await configureChannels({
    channels: {
      slack: {
        enabled: true,
        defaultAccount: "default",
        botToken: "xoxb-test",
        appToken: "xapp-test",
        userToken: "xoxp-partial",
        groupPolicy: "allowlist",
        channels: { "#staff": rule },
      },
    },
  });
  expect(result.cfg.channels?.slack?.channels).toEqual({
    CMAIN0001: rule,
    CNEW00001: { enabled: true },
  });
});

it.each(["workspace-b", "grid", "rotated"])(
  "keeps rules only for the same installation when reconnecting to %s",
  async (destination) => {
    const rule = { enabled: true, systemPrompt: "Workspace A only.", tools: { deny: ["exec"] } };
    const quiet = { enabled: false, systemPrompt: "Hidden workspace A rule." };
    const qualified = "team:T22222222:channel:CSTAFFB01";
    createClient.mockImplementation((token: string) => ({
      auth: {
        test: async () =>
          token === "xoxb-grid"
            ? { ok: true, is_enterprise_install: true, enterprise_id: "E11111111" }
            : {
                ok: true,
                team_id: token === "xoxb-workspace-b" ? "T22222222" : "T11111111",
              },
      },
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
      destination === "rotated"
        ? { "#quiet": quiet, CMAIN0001: rule, CNEW00001: { enabled: true } }
        : destination === "grid"
          ? { [qualified]: { enabled: true } }
          : { CSTAFFB01: { enabled: true }, CNEW00001: { enabled: true } },
    );
  },
);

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
