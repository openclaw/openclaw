import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, expect, it, vi } from "vitest";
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

beforeEach(() => {
  list.mockReset();
  createClient.mockReset().mockReturnValue({ conversations: { list } });
});

async function configureChannels(
  cfg: OpenClawConfig,
  entries: string[],
  accountId = "default",
  note: (message: string, title?: string) => Promise<void> = async () => {},
) {
  const access = slackSetupWizard.groupAccess!;
  const resolved = await access.resolveAllowlist!({
    cfg,
    accountId,
    credentialValues: {},
    entries,
    prompter: { note },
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
  const note = vi.fn(async (_message: string) => {});
  list.mockRejectedValue(
    Object.assign(new Error("An API error occurred: missing_scope"), {
      data: { error: "missing_scope", needed: "groups:read" },
    }),
  );
  await expect(configureChannels(cfg, ["#general"], "default", note)).rejects.toThrow(
    /#general.*Channel access changes were not saved/,
  );
  const diagnostic = note.mock.calls.map(([message]) => message).join("\n");
  expect(diagnostic).toContain("missing_scope");
  expect(diagnostic).toContain("groups:read");
  expect(diagnostic).toMatch(/grant.*read permissions.*reinstall/i);
  expect(diagnostic).not.toContain("keeping entries as typed");
  expect(cfg).toEqual(before);

  list.mockResolvedValue({ channels: [channel("C01234567", "general")] });
  await expect(configureChannels(cfg, ["#general"])).rejects.toThrow(
    /Several saved rules.*Channel access changes were not saved/,
  );
  expect(cfg).toEqual(before);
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
