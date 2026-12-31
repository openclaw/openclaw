import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { assertEnterpriseSlackPolicyConfig } from "./monitor/enterprise-install.js";
import { resolveSlackChannelAllowlist } from "./resolve-channels.js";
import { slackSetupWizard } from "./setup-surface.js";

const { list, authTest, createClient } = vi.hoisted(() => ({
  list: vi.fn(),
  authTest: vi.fn(),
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

beforeEach(() => {
  list.mockReset();
  authTest.mockReset().mockResolvedValue({ team_id: "T11111111" });
  createClient.mockReset().mockReturnValue({ conversations: { list }, auth: { test: authTest } });
});

async function configureChannels(
  cfg: OpenClawConfig,
  entries: string[],
  accountId = "default",
  credentialValues: { botToken?: string } = {},
  initialCfg?: OpenClawConfig,
) {
  const access = slackSetupWizard.groupAccess!;
  const resolved = await access.resolveAllowlist!({
    cfg,
    accountId,
    credentialValues,
    initialCfg,
    entries,
    prompter: { note: async () => {} },
  });
  return access.applyAllowlist!({
    cfg: access.setPolicy({ cfg, accountId, policy: "allowlist" }),
    accountId,
    resolved,
  });
}

it("keeps saved rules and explicit disables when channel names resolve", async () => {
  const rule = {
    requireMention: false,
    users: ["UOWNER001"],
    systemPrompt: "Keep the channel instructions.",
    tools: { deny: ["exec"] },
    toolsBySender: { "id:UOWNER001": { allow: ["read"] } },
    skills: ["search"],
  };
  const disabled = { enabled: false, users: ["UQUIET001"] };
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        groupPolicy: "open",
        accounts: {
          Work: {
            botToken: "xoxb-test",
            appToken: "xapp-test",
            userToken: "xoxp-read",
            channels: structuredClone({
              "#general": rule,
              "#quiet": disabled,
              "*": { requireMention: true },
            }),
          },
        },
      },
    },
  };
  const before = structuredClone(cfg);
  list.mockResolvedValue({
    channels: [channel("C01234567", "general"), channel("CQUIET001", "quiet")],
  });
  createClient.mockImplementation((token: string) => ({
    conversations: { list: token === "xoxp-read" ? list : async () => ({ channels: [] }) },
    auth: { test: authTest },
  }));
  const next = await configureChannels(cfg, ["C01234567", "CNEW00001", "*"], "work");
  expect(createClient).toHaveBeenCalledWith("xoxp-read");
  expect(next.channels?.slack?.accounts?.Work?.channels).toEqual({
    C01234567: rule,
    "#quiet": disabled,
    "*": { requireMention: true },
    CNEW00001: { enabled: true },
  });
  expect(next.channels?.slack?.accounts?.Work).toMatchObject({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    userToken: "xoxp-read",
    groupPolicy: "allowlist",
  });
  expect(next.channels?.slack?.accounts?.work).toBeUndefined();
  expect(next.channels?.slack?.groupPolicy).toBe("open");
  expect(cfg).toEqual(before);
});

it("refuses failed or ambiguous channel edits with a reason and unchanged config", async () => {
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        botToken: "xoxb-test",
        channels: {
          C01234567: { users: ["UOWNER001"], tools: { deny: ["exec"] } },
          "channel:C01234567": { enabled: false },
          "team:T11111111:channel:C01234567": { users: ["UOTHER001"] },
        },
      },
    },
  };
  const before = structuredClone(cfg);
  list.mockRejectedValue(
    Object.assign(new Error("An API error occurred: missing_scope"), {
      data: { error: "missing_scope", needed: "groups:read" },
    }),
  );
  const failure = await configureChannels(cfg, ["#general"]).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  const diagnostic = String(failure);
  expect(diagnostic).toMatch(/#general.*Channel access changes were not saved/);
  expect(diagnostic).toContain("missing_scope");
  expect(diagnostic).toContain("groups:read");
  expect(diagnostic).toMatch(/grant.*read permissions.*reinstall/i);
  expect(diagnostic).not.toContain("keeping entries as typed");
  expect(cfg).toEqual(before);

  const empty = structuredClone(cfg);
  empty.channels!.slack!.channels = {};
  const emptyBefore = structuredClone(empty);
  authTest.mockRejectedValue(new Error("invalid_auth"));
  await expect(configureChannels(empty, ["#general"])).rejects.toThrow(
    /Channel access changes were not saved/,
  );
  expect(empty).toEqual(emptyBefore);

  authTest.mockResolvedValue({ team_id: "T11111111" });
  list.mockResolvedValue({ channels: [channel("C01234567", "general")] });
  await expect(configureChannels(cfg, ["#general"])).rejects.toThrow(
    /Several saved rules.*Channel access changes were not saved/,
  );
  expect(cfg).toEqual(before);
});

it("refuses unsafe Grid edits before saving without rejecting workspace bare IDs", async () => {
  const key = "team:T11111111:channel:C01234567";
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        accounts: {
          default: {
            botToken: "xoxb-grid",
            userToken: "xoxp-workspace",
            channels: { [key]: { users: ["UOWNER001"] } },
          },
        },
      },
    },
  };
  const before = structuredClone(cfg);
  assertEnterpriseSlackPolicyConfig({
    config: cfg.channels!.slack!.accounts!.default!,
    accountId: "default",
  });
  createClient.mockImplementation((token: string) => ({
    auth: { test: token === "xoxb-grid" ? authTest : async () => ({ team_id: "T11111111" }) },
    conversations: { list },
  }));
  authTest.mockResolvedValue({ is_enterprise_install: true, enterprise_id: "E11111111" });
  await expect(
    configureChannels(cfg, [key, "CNEW00001"], "default", {
      botToken: "xoxb-workspace",
    }),
  ).rejects.toThrow(/workspace.*Channel access changes were not saved/);
  expect(cfg).toEqual(before);

  const qualified = await configureChannels(
    cfg,
    [key, "team:T22222222:channel:CNEW00001"],
    "default",
  );
  expect(qualified.channels?.slack?.accounts?.default?.channels).toEqual({
    [key]: { users: ["UOWNER001"] },
    "team:T22222222:channel:CNEW00001": { enabled: true },
  });
  authTest.mockResolvedValue({ team_id: "T11111111" });
  const workspace = await configureChannels(cfg, [key, "CNEW00001"], "default");
  expect(workspace.channels?.slack?.accounts?.default?.channels?.CNEW00001).toEqual({
    enabled: true,
  });

  const shared: OpenClawConfig = {
    channels: {
      slack: {
        botToken: "xoxb-workspace",
        channels: cfg.channels!.slack!.accounts!.default!.channels,
        accounts: { org: { botToken: "xoxb-grid" } },
      },
    },
  };
  const sharedBefore = structuredClone(shared);
  authTest.mockResolvedValue({ is_enterprise_install: true, enterprise_id: "E11111111" });
  await expect(configureChannels(shared, [key, "CNEW00001"])).rejects.toThrow(
    /org.*Enterprise Grid/,
  );
  expect(shared).toEqual(sharedBefore);

  authTest.mockRejectedValue(new Error("invalid_auth"));
  await expect(configureChannels(cfg, [key, "CNEW00001"], "default")).rejects.toThrow(
    /Channel access changes were not saved/,
  );
  const empty = structuredClone(cfg);
  empty.channels!.slack!.accounts!.default!.channels = {};
  const emptyBefore = structuredClone(empty);
  await expect(configureChannels(empty, ["CNEW00001"], "default")).rejects.toThrow(
    /Channel access changes were not saved/,
  );
  expect(empty).toEqual(emptyBefore);
  expect(cfg).toEqual(before);
  expect(
    (await configureChannels(cfg, [key], "default")).channels?.slack?.accounts?.default?.channels,
  ).toEqual(before.channels?.slack?.accounts?.default?.channels);
});

it("keeps another workspace’s rule separate from a bare channel addition", async () => {
  const key = "team:T11111111:channel:C01234567";
  authTest.mockResolvedValue({ team_id: "T22222222" });
  for (const enabled of [true, false]) {
    const rule = { enabled, users: ["UOWNER001"], systemPrompt: "Workspace A only." };
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          accounts: { work: { botToken: "xoxb-workspace", channels: { [key]: rule } } },
        },
      },
    };
    const before = structuredClone(cfg);
    const next = await configureChannels(cfg, [key, "C01234567"], "work");
    expect(next.channels?.slack?.accounts?.work?.channels).toEqual({
      [key]: rule,
      C01234567: { enabled: true },
    });
    expect(cfg).toEqual(before);
  }
});

it("preserves inherited restrictions when qualifying sibling workspace channels", async () => {
  const rule = { users: ["UOWNER001"], systemPrompt: "Staff instructions." };
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        channels: { "#staff": rule, "#quiet": { enabled: false } },
        accounts: { default: { botToken: "xoxb-a" }, sibling: { botToken: "xoxb-b" } },
      },
    },
  };
  const before = structuredClone(cfg);
  createClient.mockImplementation((token: string) => ({
    conversations: {
      list: async () => ({
        channels:
          token === "xoxb-b"
            ? [channel("CSTAFFB01", "staff"), channel("CQUIETB01", "quiet")]
            : [channel("CMAIN0001", "staff"), channel("CQUIETA01", "quiet")],
      }),
    },
    auth: { test: async () => ({ team_id: token === "xoxb-b" ? "T22222222" : "T11111111" }) },
  }));
  const next = await configureChannels(cfg, [
    "#staff",
    "team:T22222222:channel:CSTAFFB01",
    "team:T22222222:channel:CQUIETB01",
  ]);
  expect(next.channels?.slack?.channels).toEqual(before.channels?.slack?.channels);
  expect(cfg).toEqual(before);
  const scoped = structuredClone(cfg);
  scoped.channels!.slack!.channels = { "team:T11111111:channel:CMAIN0001": rule };
  const scopedBefore = structuredClone(scoped);
  await expect(configureChannels(scoped, ["CMAIN0001"])).rejects.toThrow(
    /shared across workspaces/,
  );
  expect(scoped).toEqual(scopedBefore);
});

it("preserves valid workspace sender names when qualifying the same channel", async () => {
  const rule = { users: ["alice"], systemPrompt: "Keep the instructions." };
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        accounts: {
          work: {
            botToken: "xoxb-workspace",
            dangerouslyAllowNameMatching: true,
            channels: { CMAIN0001: rule },
          },
        },
      },
    },
  };
  const before = structuredClone(cfg);
  const qualified = "team:T11111111:channel:CMAIN0001";
  for (const input of [qualified, qualified.toLowerCase()]) {
    const next = await configureChannels(cfg, [input], "work");
    expect(next.channels?.slack?.accounts?.work?.channels).toEqual({ [qualified]: rule });
    expect(cfg).toEqual(before);
  }
});

it("uses working bot lookup when optional read access is revoked", async () => {
  const rule = { users: ["UOWNER001"], systemPrompt: "Keep the instructions." };
  const cfg: OpenClawConfig = {
    channels: {
      slack: {
        botToken: "xoxb-working",
        userToken: "xoxp-revoked",
        channels: { CMAIN0001: rule },
      },
    },
  };
  const before = structuredClone(cfg);
  createClient.mockImplementation((token: string) => ({
    auth: {
      test: async () => {
        if (token === "xoxb-revoked") {
          throw new Error("invalid_auth");
        }
        return { team_id: "T11111111" };
      },
    },
    conversations: {
      list: async () => {
        if (token === "xoxp-revoked") {
          throw new Error("invalid_auth");
        }
        return { channels: [channel("CMAIN0001", "staff"), channel("CNEW00001", "new-room")] };
      },
    },
  }));
  const next = await configureChannels(cfg, ["CMAIN0001", "#new-room"]);
  expect(next.channels?.slack?.channels).toEqual({
    CMAIN0001: rule,
    CNEW00001: { enabled: true },
  });
  expect(cfg).toEqual(before);
  const initial = structuredClone(cfg);
  initial.channels!.slack!.botToken = "xoxb-revoked";
  const aliased = await configureChannels(cfg, ["#staff", "#new-room"], "default", {}, initial);
  expect(aliased.channels?.slack?.channels).toEqual(next.channels?.slack?.channels);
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
