import { createNonExitingRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listMattermostDirectoryGroups, listMattermostDirectoryPeers } from "./directory.js";

const {
  listMattermostAccountIdsMock,
  resolveMattermostAccountMock,
  createMattermostClientMock,
  fetchMattermostMeMock,
} = vi.hoisted(() => {
  return {
    listMattermostAccountIdsMock: vi.fn(),
    resolveMattermostAccountMock: vi.fn(),
    createMattermostClientMock: vi.fn(),
    fetchMattermostMeMock: vi.fn(),
  };
});

vi.mock("./accounts.js", () => {
  return {
    listMattermostAccountIds: listMattermostAccountIdsMock,
    inspectMattermostAccount: resolveMattermostAccountMock,
  };
});

vi.mock("./client.js", async (orig) => {
  return {
    ...(await orig<typeof import("./client.js")>()),
    createMattermostClient: createMattermostClientMock,
    fetchMattermostMe: fetchMattermostMeMock,
  };
});

function mockDefaultAccount() {
  listMattermostAccountIdsMock.mockReturnValue(["default"]);
  resolveMattermostAccountMock.mockReturnValue({
    enabled: true,
    botToken: "token-default",
    baseUrl: "https://chat.example.com",
    config: {},
  });
}

describe("mattermost directory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("finds a group by its full directory or bare ID but not by an ID fragment", async () => {
    const id = "az8x95qhrtgj3fofbm1zc3p9jd";
    mockDefaultAccount();
    fetchMattermostMeMock.mockResolvedValue({ id: "me" });
    createMattermostClientMock.mockReturnValue({
      request: vi.fn().mockResolvedValue([{ id, type: "P", name: "general" }]),
    });
    const find = async (query: string) =>
      (
        await listMattermostDirectoryGroups({
          cfg: {},
          runtime: createNonExitingRuntimeEnv(),
          query,
        })
      ).map((row) => row.id);
    const printed = `channel:${id}`;
    expect(await find(printed)).toEqual([printed]);
    expect(await find(id)).toEqual([printed]);
    expect(await find(id.slice(1, 4))).toEqual([]);
  });

  it("skips an unavailable account while retaining a healthy directory client", async () => {
    const client = {
      token: "token-healthy",
      request: vi.fn().mockResolvedValueOnce([]),
    };
    listMattermostAccountIdsMock.mockReturnValue(["broken", "healthy"]);
    resolveMattermostAccountMock.mockImplementation(({ accountId }) =>
      accountId === "broken"
        ? { enabled: true, botToken: undefined, baseUrl: "https://chat.example.com", config: {} }
        : {
            enabled: true,
            botToken: "token-healthy",
            baseUrl: "https://chat.example.com",
            config: {},
          },
    );
    createMattermostClientMock.mockReturnValue(client);
    fetchMattermostMeMock.mockResolvedValue({ id: "me-1" });

    await expect(
      listMattermostDirectoryGroups({ cfg: {} as never, runtime: {} as never }),
    ).resolves.toEqual([]);
    expect(createMattermostClientMock).toHaveBeenCalledOnce();
  });

  it("uses only the requested account for scoped directory discovery", async () => {
    const personalClient = { token: "token-personal", request: vi.fn().mockResolvedValue([]) };
    listMattermostAccountIdsMock.mockReturnValue(["personal", "finance"]);
    resolveMattermostAccountMock.mockImplementation(({ accountId }) => ({
      enabled: true,
      botToken: `token-${accountId}`,
      baseUrl: "https://chat.example.com",
      config: {},
    }));
    createMattermostClientMock.mockReturnValue(personalClient);
    fetchMattermostMeMock.mockResolvedValue({ id: "me-1" });

    await expect(
      listMattermostDirectoryGroups({
        cfg: {} as never,
        accountId: "personal",
        runtime: {} as never,
      }),
    ).resolves.toEqual([]);
    expect(resolveMattermostAccountMock).toHaveBeenCalledOnce();
    expect(resolveMattermostAccountMock).toHaveBeenCalledWith({
      cfg: {},
      accountId: "personal",
    });
  });

  it("deduplicates channels across enabled accounts and skips failing accounts", async () => {
    const clientA = {
      token: "token-a",
      request: vi.fn().mockResolvedValueOnce([
        { id: "chan-1", type: "O", name: "alerts", display_name: "Alerts" },
        { id: "chan-2", type: "P", name: "ops", display_name: "O\u0308ps" },
        { id: "chan-3", type: "D", name: "dm", display_name: "Direct" },
      ]),
    };
    const clientB = {
      token: "token-b",
      request: vi.fn().mockRejectedValue(new Error("expired token")),
    };
    const clientC = {
      token: "token-c",
      request: vi.fn().mockResolvedValueOnce([
        { id: "chan-2", type: "P", name: "ops", display_name: "O\u0308ps" },
        { id: "chan-4", type: "O", name: "infra", display_name: "Infra" },
      ]),
    };

    listMattermostAccountIdsMock.mockReturnValue(["default", "alerts", "infra"]);
    resolveMattermostAccountMock.mockImplementation(({ accountId }) => {
      if (accountId === "disabled") {
        return { enabled: false, config: {} };
      }
      return {
        enabled: true,
        botToken: `token-${accountId}`,
        baseUrl: "https://chat.example.com",
        config: {},
      };
    });
    createMattermostClientMock
      .mockReturnValueOnce(clientA)
      .mockReturnValueOnce(clientB)
      .mockReturnValueOnce(clientC);
    fetchMattermostMeMock.mockResolvedValue({ id: "me-1" });

    await expect(
      listMattermostDirectoryGroups({
        cfg: {} as never,
        runtime: {} as never,
        query: "  ÖP  ",
      }),
    ).resolves.toEqual([{ kind: "group", id: "channel:chan-2", name: "ops", handle: "O\u0308ps" }]);
  });

  it("labels public O channels as channel and private P channels as group (#95646)", async () => {
    const client = {
      token: "token-default",
      request: vi.fn().mockResolvedValueOnce([
        { id: "pub-1", type: "O", name: "general", display_name: "General" },
        { id: "priv-1", type: "P", name: "secret", display_name: "Secret" },
        { id: "dm-1", type: "D", name: "dm", display_name: "DM" },
      ]),
    };

    mockDefaultAccount();
    createMattermostClientMock.mockReturnValueOnce(client);
    fetchMattermostMeMock.mockResolvedValue({ id: "me-1" });

    await expect(
      listMattermostDirectoryGroups({ cfg: {} as never, runtime: {} as never }),
    ).resolves.toEqual([
      { kind: "channel", id: "channel:pub-1", name: "general", handle: "General" },
      { kind: "group", id: "channel:priv-1", name: "secret", handle: "Secret" },
    ]);
  });

  it.each(["a", ""])("aggregates peers across teams for query '%s'", async (query) => {
    mockDefaultAccount();
    fetchMattermostMeMock.mockResolvedValue({ id: "me" });
    const u = (...xs: string[]) => xs.map((id) => ({ id, user_id: id }));
    const q = [u("e", "x", "s"), u("me", "a"), null, u("a", "z"), u("a", "z")];
    const req = vi.fn(async () => q.shift() ?? Promise.reject(new Error("Mattermost API 403")));
    createMattermostClientMock.mockReturnValue({ request: req });
    const res = await listMattermostDirectoryPeers({ cfg: {}, runtime: {} as never, query });
    expect(res.map((p) => p.id)).toEqual(["user:a", "user:z"]);
  });

  it("paginates team members before resolving peer directory users in batches", async () => {
    const firstPageMembers = Array.from({ length: 200 }, (_, index) => ({
      user_id: `user-${index + 1}`,
    }));
    const client = {
      token: "token-default",
      request: vi
        .fn()
        .mockResolvedValueOnce([{ id: "team-1" }])
        .mockResolvedValueOnce(firstPageMembers)
        .mockResolvedValueOnce([{ user_id: "user-201" }, { user_id: "user-202" }])
        .mockResolvedValueOnce([{ id: "user-1", username: "alice" }])
        .mockResolvedValueOnce([
          { id: "user-201", username: "zara" },
          { id: "user-202", username: "yuki" },
        ]),
    };

    mockDefaultAccount();
    createMattermostClientMock.mockReturnValue(client);
    fetchMattermostMeMock.mockResolvedValue({ id: "me-1" });

    await expect(
      listMattermostDirectoryPeers({
        cfg: {} as never,
        runtime: {} as never,
      }),
    ).resolves.toEqual([
      { kind: "user", id: "user:user-1", name: "alice", handle: undefined },
      { kind: "user", id: "user:user-201", name: "zara", handle: undefined },
      { kind: "user", id: "user:user-202", name: "yuki", handle: undefined },
    ]);

    expect(client.request).toHaveBeenNthCalledWith(2, "/teams/team-1/members?page=0&per_page=200");
    expect(client.request).toHaveBeenNthCalledWith(3, "/teams/team-1/members?page=1&per_page=200");
    expect(client.request).toHaveBeenNthCalledWith(4, "/users/ids", {
      method: "POST",
      body: JSON.stringify(firstPageMembers.map((member) => member.user_id)),
    });
    expect(client.request).toHaveBeenNthCalledWith(5, "/users/ids", {
      method: "POST",
      body: JSON.stringify(["user-201", "user-202"]),
    });
  });

  it("uses user search when a query is present and applies limits", async () => {
    const client = {
      token: "token-default",
      request: vi
        .fn()
        .mockResolvedValueOnce([{ id: "team-1" }])
        .mockResolvedValueOnce([
          { id: "user-1", username: "alice", first_name: "Alice", last_name: "Ng" },
          { id: "user-2", username: "alex", nickname: "Lex" },
        ]),
    };

    mockDefaultAccount();
    createMattermostClientMock.mockReturnValue(client);
    fetchMattermostMeMock.mockResolvedValue({ id: "me-1" });

    await expect(
      listMattermostDirectoryPeers({
        cfg: {} as never,
        runtime: {} as never,
        query: "  A\u0301LI  ",
        limit: 1,
      }),
    ).resolves.toEqual([{ kind: "user", id: "user:user-1", name: "alice", handle: "Alice Ng" }]);

    expect(client.request).toHaveBeenNthCalledWith(2, "/users/search", {
      method: "POST",
      body: JSON.stringify({ term: "a\u0301li", team_id: "team-1" }),
    });
  });
});
