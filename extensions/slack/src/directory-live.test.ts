// Slack tests cover directory live behavior.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listSlackDirectoryGroupsLive, listSlackDirectoryPeersLive } from "./directory-live.js";

const slackClientMocks = vi.hoisted(() => ({
  createSlackLookupClient: vi.fn(),
  usersList: vi.fn(),
  conversationsList: vi.fn(),
}));

vi.mock("./client.js", () => ({
  createSlackLookupClient: slackClientMocks.createSlackLookupClient,
}));

const params = { cfg: { channels: { slack: { botToken: "xoxb-test" } } } };

describe("slack directory live cursor pagination", () => {
  beforeEach(() => {
    slackClientMocks.usersList.mockReset();
    slackClientMocks.conversationsList.mockReset();
    slackClientMocks.createSlackLookupClient.mockReset().mockReturnValue({
      users: { list: slackClientMocks.usersList },
      conversations: { list: slackClientMocks.conversationsList },
    });
  });

  it("paginates canonical peer matches", async () => {
    slackClientMocks.usersList
      .mockResolvedValueOnce({
        members: [{ id: "U1", name: "one", profile: { display_name: "Mu\u0308ller" } }],
        response_metadata: { next_cursor: "cursor-1" },
      })
      .mockResolvedValueOnce({
        members: [{ id: "U2", name: "two", profile: { display_name: "Mu\u0308ller" } }],
        response_metadata: { next_cursor: "" },
      });

    const rows = await listSlackDirectoryPeersLive({ ...params, query: "Müller" });

    expect(rows.map((row) => row.id)).toEqual(["user:U1", "user:U2"]);
    expect(slackClientMocks.usersList).toHaveBeenCalledTimes(2);
  });

  it("fills the cap with valid canonical matches without requesting another page", async () => {
    const name = "Mu\u0308ller";
    slackClientMocks.usersList
      .mockResolvedValueOnce({
        members: [{ name }, { id: "U0", name: "other" }, { id: "U1", name, is_bot: true }],
        response_metadata: { next_cursor: "cursor-1" },
      })
      .mockResolvedValueOnce({ members: [], response_metadata: { next_cursor: "cursor-2" } })
      .mockResolvedValueOnce({
        members: [{ id: "U2", name }],
        response_metadata: { next_cursor: "unused" },
      })
      .mockRejectedValueOnce(new Error("Unexpected suffix request"));

    const rows = await listSlackDirectoryPeersLive({ ...params, query: "Müller", limit: 2 });
    expect(rows.map((row) => [row.id, row.name])).toEqual([
      ["user:U1", name],
      ["user:U2", name],
    ]);
    expect(slackClientMocks.usersList).toHaveBeenCalledTimes(3);
  });

  it("propagates an error from a page still needed to fill the group cap", async () => {
    slackClientMocks.conversationsList
      .mockResolvedValueOnce({
        channels: [{ id: "C1", name: "matching" }, { id: "C2" }],
        response_metadata: { next_cursor: "cursor-1" },
      })
      .mockRejectedValueOnce(new Error("Slack request failed"));

    await expect(listSlackDirectoryGroupsLive({ ...params, limit: 2 })).rejects.toThrow(
      "Slack request failed",
    );
  });

  it("rejects a repeated users.list cursor instead of paginating forever", async () => {
    slackClientMocks.usersList.mockResolvedValue({
      members: [],
      response_metadata: { next_cursor: "cursor-loop" },
    });

    await expect(listSlackDirectoryPeersLive({ ...params, limit: 1 })).rejects.toThrow(
      "Slack cursor pagination repeated a cursor",
    );
    expect(slackClientMocks.usersList).toHaveBeenCalledTimes(2);
  });

  it("rejects a repeated conversations.list cursor instead of paginating forever", async () => {
    slackClientMocks.conversationsList.mockResolvedValue({
      channels: [],
      response_metadata: { next_cursor: "cursor-loop" },
    });

    await expect(listSlackDirectoryGroupsLive(params)).rejects.toThrow(
      "Slack cursor pagination repeated a cursor",
    );
    expect(slackClientMocks.conversationsList).toHaveBeenCalledTimes(2);
  });
});
