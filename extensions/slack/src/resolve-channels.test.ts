import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { resolveSlackGroupToolPolicy } from "./group-policy.js";
import { resolveSlackChannelConfig } from "./monitor/channel-config.js";
import { resolveSlackChannelAllowlist } from "./resolve-channels.js";
import { slackSetupWizard } from "./setup-surface.js";

const { list, createClient } = vi.hoisted(() => ({
  list: vi.fn(),
  createClient: vi.fn(),
}));

// mock-isolation: channel lookup uses the fixture client instead of real Slack network clients.
vi.mock("./client.js", () => ({ createSlackLookupClient: createClient }));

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

async function configureChannels(
  cfg: OpenClawConfig,
  entries: string[],
  options: {
    accountId?: string;
    credentialValues?: { botToken?: string; userToken?: string };
    note?: (message: string, title?: string) => Promise<void>;
  } = {},
) {
  const accountId = options.accountId ?? "default";
  const access = slackSetupWizard.groupAccess!;
  const resolved = await access.resolveAllowlist!({
    cfg,
    accountId,
    credentialValues: options.credentialValues ?? {},
    entries,
    prompter: { note: options.note ?? (async () => {}) },
  });
  return access.applyAllowlist!({
    cfg: access.setPolicy({ cfg, accountId, policy: "allowlist" }),
    accountId,
    resolved,
  });
}

beforeEach(() => {
  list.mockReset();
  createClient.mockReset().mockReturnValue({ conversations: { list } });
});

it.each([
  { lookup: "resolved", explicitDefault: false },
  { lookup: "resolved", explicitDefault: true },
  { lookup: "failed", explicitDefault: false },
  { lookup: "missing", explicitDefault: false },
])(
  "preserves authored setup policy with $lookup lookup and explicit default=$explicitDefault",
  async ({ lookup: outcome, explicitDefault }) => {
    const authored = {
      "#general": {
        requireMention: false,
        users: ["U12345678"],
        systemPrompt: "Named rule",
        toolsBySender: { "id:U12345678": { allow: ["exec"] } },
      },
      C01234567: { systemPrompt: "ID rule", tools: { deny: ["exec"] } },
      "#quiet": { enabled: false, users: ["U456"] },
      "*": { requireMention: true },
    };
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          botToken: "xoxb-test",
          groupPolicy: "open",
          ...(explicitDefault
            ? {
                channels: { CROOT: { users: ["UROOT"] } },
                accounts: { default: { channels: authored }, work: {} },
              }
            : { channels: authored }),
        },
      },
    };
    const before = structuredClone(cfg);
    if (outcome === "failed") {
      list.mockRejectedValue(new Error("lookup unavailable"));
    } else {
      list.mockResolvedValue({
        channels:
          outcome === "missing"
            ? []
            : [
                channel("C01234567", "general"),
                channel("CQUIET001", "quiet"),
                channel("CNEW00001", "new"),
              ],
      });
    }
    const save = () =>
      configureChannels(
        cfg,
        outcome === "resolved"
          ? ["#general", "C01234567", "quiet", "#new", "*"]
          : outcome === "missing"
            ? ["C01234567", "*"]
            : ["C01234567", "CQUIET001", "CNEW00001", "*"],
      );
    if (outcome === "failed") {
      await expect(save()).rejects.toThrow("Channel access changes were not saved");
    } else if (outcome === "missing") {
      expect((await save()).channels?.slack?.channels).toEqual({
        C01234567: authored.C01234567,
        "#quiet": authored["#quiet"],
        "*": authored["*"],
      });
      expect(list).not.toHaveBeenCalled();
    } else {
      const next = await save();
      const slack = next.channels?.slack;
      expect(explicitDefault ? slack?.accounts?.default?.channels : slack?.channels).toEqual({
        ...authored,
        CNEW00001: { enabled: true },
      });
      expect(
        resolveSlackGroupToolPolicy({ cfg: next, groupId: "C01234567", senderId: "U12345678" }),
      ).toEqual({ deny: ["exec"] });
      if (explicitDefault) {
        expect(slack?.channels).toEqual(before.channels?.slack?.channels);
        expect(slack?.groupPolicy).toBe("allowlist");
        expect(slack?.accounts?.work).toEqual({});
        expect(slack?.accounts?.default?.groupPolicy).toBe("allowlist");
      }
    }
    expect(cfg).toEqual(before);
  },
);

it.each(["Default", "Work"])("keeps access edits under the stored %s account key", async (key) => {
  const accountId = key.toLowerCase();
  const rule = { users: ["U12345678"], tools: { deny: ["exec"] } };
  const account = {
    botToken: "xoxb-account",
    appToken: "xapp-account",
    channels: { C01234567: rule },
  };
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        defaultAccount: accountId,
        groupPolicy: "open",
        botToken: "xoxb-root",
        appToken: "xapp-root",
        accounts: { [key]: account, sibling: {} },
      },
    },
  };
  const next = await configureChannels(cfg, ["C01234567", "CNEW00001"], { accountId });
  expect(next.channels?.slack?.accounts?.[key]).toMatchObject({
    ...account,
    groupPolicy: "allowlist",
    channels: { C01234567: rule, CNEW00001: { enabled: true } },
  });
  expect(next.channels?.slack?.accounts?.[accountId]).toBeUndefined();
  expect(next.channels?.slack?.accounts?.sibling).toEqual({});
  expect(next.channels?.slack?.channels).toBeUndefined();
  expect(next.channels?.slack?.groupPolicy).toBe(key === "Default" ? "allowlist" : "open");
  expect(
    resolveSlackGroupToolPolicy({
      cfg: next,
      accountId,
      groupId: "C01234567",
      senderId: "U12345678",
    }),
  ).toEqual({ deny: ["exec"] });
});

it.each([undefined, "xoxp-staged"])(
  "uses the account read credential for channel verification (staged=%s)",
  async (userToken) => {
    const expectedToken = userToken ?? "xoxp-saved";
    const rule = { users: ["U12345678"], tools: { deny: ["exec"] } };
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          botToken: "xoxb-test",
          userToken: "xoxp-saved",
          channels: { "#private": rule },
        },
      },
    };
    createClient.mockImplementation((token: string) => ({
      conversations: {
        list: async () => ({
          channels: token === expectedToken ? [channel("C01234567", "private")] : [],
        }),
      },
    }));
    const next = await configureChannels(cfg, ["#private", "CNEW00001"], {
      credentialValues: { botToken: "xoxb-staged", userToken },
    });
    expect(createClient).toHaveBeenCalledWith(expectedToken);
    expect(next.channels?.slack?.channels).toEqual({
      "#private": rule,
      CNEW00001: { enabled: true },
    });
  },
);

it("carries a sole enabled name rule to its selected stable ID", async () => {
  const rule = {
    enabled: true,
    requireMention: false,
    users: ["U12345678"],
    systemPrompt: "Keep the channel instructions.",
    tools: { deny: ["exec"] },
    toolsBySender: { "id:U12345678": { allow: ["read"] } },
  };
  const cfg: OpenClawConfig = {
    channels: { slack: { botToken: "xoxb-test", channels: { "#general": rule } } },
  };
  list.mockResolvedValue({ channels: [channel("C01234567", "general")] });
  const next = await configureChannels(cfg, ["C01234567"]);
  expect(next.channels?.slack?.channels).toEqual({ C01234567: rule });
  expect(
    resolveSlackChannelConfig({ channelId: "C01234567", channels: next.channels?.slack?.channels }),
  ).toMatchObject({ allowed: true, users: ["u12345678"], requireMention: false });
});

it("explains missing Slack scopes when refusing an existing named allowlist edit", async () => {
  const cfg: OpenClawConfig = {
    channels: {
      slack: { botToken: "xoxb-test", channels: { "#general": { users: ["U12345678"] } } },
    },
  };
  const before = structuredClone(cfg);
  const note = vi.fn(async (_message: string) => {});
  list.mockRejectedValue(
    Object.assign(new Error("An API error occurred: missing_scope"), {
      data: { error: "missing_scope", needed: "groups:read" },
    }),
  );
  await expect(configureChannels(cfg, ["#general", "CNEW00001"], { note })).rejects.toThrow(
    "Channel access changes were not saved",
  );
  const diagnostic = note.mock.calls.map(([message]) => message).join("\n");
  expect(diagnostic).toContain("missing_scope");
  expect(diagnostic).toContain("groups:read");
  expect(diagnostic).toMatch(/grant.*read permissions/i);
  expect(diagnostic).toMatch(/reinstall/i);
  expect(diagnostic).not.toContain("keeping entries as typed");
  expect(cfg).toEqual(before);
});

it("refuses an unresolved name replacing a restricted channel ID", async () => {
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        botToken: "xoxb-test",
        dangerouslyAllowNameMatching: true,
        channels: { C01234567: { users: ["U12345678"], requireMention: false } },
      },
    },
  };
  const before = structuredClone(cfg);
  list.mockResolvedValue({ channels: [] });
  await expect(configureChannels(cfg, ["#general"])).rejects.toThrow("#general");
  expect(cfg).toEqual(before);
});

it.each([
  ["C01234567", "team:T11111111:channel:C01234567"],
  ["team:T11111111:channel:C01234567", "C01234567"],
])("carries the saved rule when changing scope from %s to %s", async (existing, selected) => {
  const rule = {
    users: ["U12345678"],
    systemPrompt: "Keep these instructions.",
    tools: { deny: ["exec"] },
  };
  const cfg: OpenClawConfig = { channels: { slack: { channels: { [existing]: rule } } } };
  const channels = (await configureChannels(cfg, [selected])).channels?.slack?.channels;
  expect(channels).toEqual({ [selected]: rule });
  expect(
    resolveSlackChannelConfig({
      teamId: "T22222222",
      channelId: "C01234567",
      allowUnscoped: true,
      channels,
    })?.allowed,
  ).toBe(selected === "C01234567");
});

it.each([true, false])(
  "refuses a workspace change with overlapping rules (alias enabled=%s)",
  async (enabled) => {
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          channels: {
            C01234567: { enabled: true, tools: { deny: ["exec"] } },
            "channel:C01234567": {
              enabled,
              toolsBySender: { "id:U12345678": { allow: ["exec"] } },
            },
          },
        },
      },
    };
    const before = structuredClone(cfg);
    await expect(configureChannels(cfg, ["team:T11111111:channel:C01234567"])).rejects.toThrow(
      "Several saved rules",
    );
    expect(cfg).toEqual(before);
  },
);

it("refuses a new alias that would discard an overlapping workspace rule", async () => {
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        botToken: "xoxb-test",
        channels: {
          C01234567: {},
          "team:T11111111:channel:C01234567": {
            users: ["U12345678"],
            tools: { deny: ["exec"] },
          },
        },
      },
    },
  };
  const before = structuredClone(cfg);
  list.mockResolvedValue({ channels: [channel("C01234567", "general")] });
  await expect(configureChannels(cfg, ["#general"])).rejects.toThrow("Several saved rules");
  expect(cfg).toEqual(before);
});

it.each([[], ["CNEW00001"], ["general", "CNEW00001"]].map((extra) => ({ extra })))(
  "honors an exact alias removal with additions $extra",
  async ({ extra }) => {
    const rule = { users: ["U12345678"] };
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          botToken: "xoxb-test",
          channels: {
            C01234567: { users: ["U87654321"] },
            "#general": rule,
          },
        },
      },
    };
    const before = structuredClone(cfg);
    list.mockResolvedValue({
      channels: [channel("C01234567", "general"), channel("CNEW00001", "new")],
    });
    const result = configureChannels(cfg, ["#general", ...extra]);
    if (extra.includes("general")) {
      await expect(result).rejects.toThrow("Several saved rules");
    } else {
      expect((await result).channels?.slack?.channels).toEqual({
        "#general": rule,
        ...(extra.length ? { CNEW00001: { enabled: true } } : {}),
      });
    }
    expect(cfg).toEqual(before);
  },
);

it.each<[string, string, boolean]>([
  ["C01234567", "team:T11111111:channel:C01234567", false],
  ["team:T11111111:channel:C01234567", "C01234567", false],
  ["team:T11111111:channel:C01234567", "team:T22222222:channel:C01234567", true],
])("keeps saved scope %s when selecting %s", async (existing, selected, addsScope) => {
  const rule = { enabled: false, users: ["U12345678"] };
  const cfg: OpenClawConfig = { channels: { slack: { channels: { [existing]: rule } } } };
  const channels = (await configureChannels(cfg, [selected, "CNEW00001"])).channels?.slack
    ?.channels;
  expect(channels).toEqual({
    [existing]: rule,
    ...(addsScope ? { [selected]: { enabled: true } } : {}),
    CNEW00001: { enabled: true },
  });
  const allowed = (teamId: string) =>
    resolveSlackChannelConfig({
      teamId,
      channelId: "C01234567",
      allowUnscoped: true,
      channels,
    })?.allowed;
  expect(allowed("T11111111")).toBe(false);
  expect(allowed("T22222222")).toBe(addsScope);
});

it.each(["xoxb-test", ""])(
  "resolves stable channel ids without listing, token=%j",
  async (token) => {
    const res = await resolveSlackChannelAllowlist({
      token,
      entries: ["C01CU3R54A1", "channel:G0AFBKXS3CP", "<#C0AG61APJ3B|general>"],
    });

    expect(res.map((entry) => entry.id)).toEqual(["C01CU3R54A1", "G0AFBKXS3CP", "C0AG61APJ3B"]);
    expect(list).not.toHaveBeenCalled();
  },
);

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
