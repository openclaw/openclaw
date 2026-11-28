import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const slack = vi.hoisted(() => ({
  authTest: vi.fn(),
  usersList: vi.fn(),
  connectionsOpen: vi.fn(),
  conversationsList: vi.fn(),
}));

vi.mock("./client.js", () => ({
  createSlackLookupClient: () => ({
    auth: { test: slack.authTest },
    users: { list: slack.usersList },
    apps: { connections: { open: slack.connectionsOpen } },
    conversations: { list: slack.conversationsList },
  }),
}));

const { describeSlackAccounts, lookupSlackChannels, searchSlackMembers, verifySlackCredentials } =
  await import("./admin.js");

const cfg = {
  channels: {
    slack: {
      botToken: "xoxb-root-secret",
      appToken: "xapp-root-secret",
      dmPolicy: "allowlist",
      allowFrom: ["U0OWNER"],
      accounts: {
        work: { botToken: "xoxb-work-secret", mode: "http", signingSecret: "shh" },
      },
    },
  },
} as unknown as OpenClawConfig;

beforeEach(() => {
  for (const mock of Object.values(slack)) {
    mock.mockReset();
  }
});

describe("describeSlackAccounts", () => {
  it("reports where each account's settings live without returning secrets", () => {
    const overview = describeSlackAccounts(cfg);
    const byId = new Map(overview.accounts.map((account) => [account.accountId, account]));

    expect(JSON.stringify(overview)).not.toMatch(/secret|shh/u);
    expect(byId.get("default")?.settings).toMatchObject({ dmPolicy: "allowlist" });
    expect(byId.get("default")).toMatchObject({
      configPath: ["channels", "slack"],
      mode: "socket",
      credentials: { botToken: { source: "config", status: "available" } },
      access: { dmPolicy: "allowlist", allowFrom: ["U0OWNER"] },
    });
    expect(byId.get("work")).toMatchObject({
      configPath: ["channels", "slack", "accounts", "work"],
      mode: "http",
      credentials: { signingSecret: { status: "available" } },
    });
  });
});

describe("searchSlackMembers", () => {
  it("returns matching people and skips bots and deactivated users", async () => {
    slack.usersList.mockResolvedValue({
      members: [
        { id: "U1", name: "ana", real_name: "Ana Lopez" },
        { id: "U2", name: "ana-bot", real_name: "Ana Bot", is_bot: true },
        { id: "U3", name: "anaold", real_name: "Ana Old", deleted: true },
        { id: "U4", name: "ben", real_name: "Ben" },
      ],
    });

    await expect(searchSlackMembers(cfg, { query: "ana" })).resolves.toEqual({
      members: [{ id: "U1", name: "ana", realName: "Ana Lopez" }],
      truncated: false,
    });
  });
});

describe("verifySlackCredentials", () => {
  it("rejects a token pasted into the wrong field before calling Slack", async () => {
    await expect(verifySlackCredentials({ botToken: "xapp-wrong" })).rejects.toThrow(
      "botToken must start with xoxb-",
    );
    expect(slack.authTest).not.toHaveBeenCalled();
  });

  it("reports the workspace and any missing scopes", async () => {
    slack.authTest.mockResolvedValue({
      ok: true,
      team: "Crabs",
      team_id: "T1",
      user: "openclaw",
      user_id: "U9",
      response_metadata: { scopes: ["chat:write"] },
    });

    const result = await verifySlackCredentials({ botToken: "xoxb-ok" });

    expect(result).toMatchObject({ team: { name: "Crabs" }, identity: { name: "openclaw" } });
    expect(result.missingScopes).toContain("users:read");
    expect(result.missingScopes).not.toContain("chat:write");
  });
});

describe("lookupSlackChannels", () => {
  it("finds open channels by name and leaves archived ones out", async () => {
    slack.conversationsList.mockResolvedValue({
      channels: [
        { id: "C1", name: "eng-help", is_member: true, num_members: 12 },
        { id: "C2", name: "eng-old", is_archived: true },
        { id: "G3", name: "eng-private", is_private: true },
      ],
    });

    await expect(lookupSlackChannels(cfg, { query: "#eng" })).resolves.toEqual({
      channels: [
        { id: "C1", name: "eng-help", isPrivate: false, isMember: true, members: 12 },
        { id: "G3", name: "eng-private", isPrivate: true, isMember: false },
      ],
      truncated: false,
    });
  });
});

describe("verifySlackCredentials app token replacement", () => {
  it("checks a lone app-level token and rejects one Slack refuses", async () => {
    slack.connectionsOpen.mockResolvedValueOnce({ ok: true });
    await expect(verifySlackCredentials({ appToken: "xapp-good" })).resolves.toEqual({
      appToken: { ok: true },
    });

    slack.connectionsOpen.mockRejectedValueOnce({ data: { error: "invalid_auth" } });
    await expect(verifySlackCredentials({ appToken: "xapp-bad" })).rejects.toThrow("invalid_auth");
  });
});
