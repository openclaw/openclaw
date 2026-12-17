import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MattermostClient } from "./client.js";
import {
  parseMattermostTarget,
  resolveMattermostExplicitChannelTarget,
  resolveMattermostOpaqueTarget,
  type MattermostTarget,
} from "./target-resolution.js";

const {
  resolveMattermostAccount,
  createMattermostClient,
  fetchMattermostUser,
  fetchMattermostChannel,
  normalizeMattermostBaseUrl,
} = vi.hoisted(() => ({
  resolveMattermostAccount: vi.fn(),
  createMattermostClient: vi.fn(),
  fetchMattermostUser: vi.fn(),
  fetchMattermostChannel: vi.fn(),
  normalizeMattermostBaseUrl: vi.fn((value: string | undefined) => value?.trim()),
}));
const fixtureClient = (token = "token", baseUrl = "https://mm.example.com"): MattermostClient => ({
  token,
  baseUrl,
  apiBaseUrl: `${baseUrl}/api/v4`,
  request: vi.fn(),
  fetchImpl: vi.fn(),
});
const directoryConfig = { channels: { mattermost: {} } };
const directoryAccount = (accountId: string, enabled = true) => ({
  accountId,
  enabled,
  baseUrl: "https://mm.example.com",
  botToken: "token",
  config: {},
});

async function expectRepeatedResolution(input: string, kind: "channel" | "group") {
  const params = { input, client: fixtureClient() };
  const expected = { kind, to: `channel:${input}` };
  await expect(resolveMattermostOpaqueTarget(params)).resolves.toEqual(expected);
  await expect(resolveMattermostOpaqueTarget(params)).resolves.toEqual(expected);
}

vi.mock("./accounts.js", () => ({
  resolveMattermostAccount,
}));

vi.mock("./client.js", async () => ({
  parseMattermostApiStatus: (await vi.importActual<typeof import("./client.js")>("./client.js"))
    .parseMattermostApiStatus,
  createMattermostClient,
  fetchMattermostUser,
  fetchMattermostChannel,
  normalizeMattermostBaseUrl,
}));

describe("mattermost target resolution", () => {
  beforeEach(() => {
    resolveMattermostAccount.mockReset();
    createMattermostClient.mockReset();
    fetchMattermostUser.mockReset();
    fetchMattermostChannel.mockReset();
    normalizeMattermostBaseUrl.mockClear();
  });

  it.each<[string, MattermostTarget]>([
    ["abcd1234abcd1234abcd1234ab", { kind: "channel", id: "abcd1234abcd1234abcd1234ab" }],
    ["channel:abcd1234abcd1234abcd1234ab", { kind: "channel", id: "abcd1234abcd1234abcd1234ab" }],
    ["short", { kind: "channel-name", name: "short" }],
    [" CHANNEL: #General ", { kind: "channel-name", name: "General" }],
    [
      "channel:ABCDEFGHIJKLMNOPQRSTUVWXYZ",
      { kind: "channel-name", name: "ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
    ],
    ["channel:##general", { kind: "channel-name", name: "#general" }],
    ["channel:@alice", { kind: "channel-name", name: "@alice" }],
    ["channel:user:abc", { kind: "channel-name", name: "user:abc" }],
    ["channel:mattermost:abc", { kind: "channel-name", name: "mattermost:abc" }],
    ["channel:channel:general", { kind: "channel-name", name: "channel:general" }],
    [" USER: abc ", { kind: "user", id: "abc" }],
    ["mattermost:abc", { kind: "user", id: "abc" }],
    [" @alice ", { kind: "user", username: "alice" }],
  ])("parses target %j without reinterpreting channel names", (input, expected) => {
    expect(parseMattermostTarget(input)).toEqual(expected);
  });

  it.each([
    ["", "Recipient is required"],
    ["#", "Channel name is required"],
    ["@", "Username is required"],
    ["channel: ", "Channel id is required for Mattermost sends"],
    ["channel: # ", "Channel name is required for Mattermost sends"],
    ["user: ", "User id is required for Mattermost sends"],
    ["mattermost: ", "User id is required for Mattermost sends"],
  ])("rejects empty explicit target %j", (input, message) => {
    expect(() => parseMattermostTarget(input)).toThrow(message);
  });

  it("skips explicit targets before account resolution", async () => {
    await expect(
      resolveMattermostOpaqueTarget({ input: "mattermost:chan", cfg: {} }),
    ).resolves.toBeNull();
    expect(resolveMattermostAccount).not.toHaveBeenCalled();
    expect(createMattermostClient).not.toHaveBeenCalled();
  });

  it("does not cache non-404 lookup failures", async () => {
    fetchMattermostUser.mockRejectedValue(new Error("other error"));
    const params = {
      input: "defg1234abcd1234abcd1234ab",
      client: fixtureClient(),
    };

    await expect(resolveMattermostOpaqueTarget(params)).resolves.toMatchObject({ kind: "channel" });
    await expect(resolveMattermostOpaqueTarget(params)).resolves.toMatchObject({ kind: "channel" });
    expect(fetchMattermostUser).toHaveBeenCalledTimes(2);
  });

  it("falls back to channel when the channel lookup fails", async () => {
    fetchMattermostUser.mockRejectedValue(new Error("Mattermost API 404 Not Found"));
    fetchMattermostChannel.mockRejectedValue(new Error("Mattermost API 500"));
    await expectRepeatedResolution("fail1234abcd1234abcd1234ab", "channel");
    expect(fetchMattermostUser).toHaveBeenCalledTimes(2);
    expect(fetchMattermostChannel).toHaveBeenCalledTimes(2);
    fetchMattermostChannel.mockResolvedValue({ type: "P" });
    await expect(
      resolveMattermostOpaqueTarget({
        input: "fail1234abcd1234abcd1234ab",
        client: fixtureClient(),
      }),
    ).resolves.toMatchObject({ kind: "group" });
    expect(fetchMattermostChannel).toHaveBeenCalledTimes(3);
  });

  it("coalesces cold lookups only within the same credential and server", async () => {
    const release = createDeferred<void>();
    const input = "j".repeat(26);
    fetchMattermostUser.mockImplementation(async () => {
      await release.promise;
      return { id: input };
    });
    const client = fixtureClient("joined-token");
    const pending = [
      resolveMattermostOpaqueTarget({ input, client }),
      resolveMattermostOpaqueTarget({ input, client }),
      resolveMattermostOpaqueTarget({ input, client: fixtureClient("other-token") }),
      resolveMattermostOpaqueTarget({
        input,
        client: fixtureClient("joined-token", "https://other.example.com"),
      }),
    ];
    release.resolve();
    expect(fetchMattermostUser).toHaveBeenCalledTimes(3);
    expect(await Promise.all(pending)).toEqual(
      Array.from({ length: 4 }, () => ({ kind: "user", to: `user:${input}` })),
    );
    await expect(resolveMattermostOpaqueTarget({ input, client })).resolves.toEqual({
      kind: "user",
      to: `user:${input}`,
    });
    expect(fetchMattermostUser).toHaveBeenCalledTimes(3);
  });

  it("uses the configured account for directory discovery", async () => {
    createMattermostClient.mockReturnValue(fixtureClient());
    resolveMattermostAccount.mockReturnValue(directoryAccount("acct-1"));
    fetchMattermostUser.mockResolvedValue({ id: "cdef1234abcd1234abcd1234ab" });
    const input = "cdef1234abcd1234abcd1234ab";

    await resolveMattermostOpaqueTarget({
      input,
      cfg: directoryConfig,
      accountId: "acct-1",
    });

    expect(resolveMattermostAccount).toHaveBeenCalledWith({
      cfg: directoryConfig,
      accountId: "acct-1",
    });
  });

  it("rejects disabled accounts before cache or provider access", async () => {
    resolveMattermostAccount.mockReturnValue(directoryAccount("disabled", false));

    await expect(
      resolveMattermostOpaqueTarget({
        input: "disabled12abcd1234abcd1234",
        cfg: directoryConfig,
        accountId: "disabled",
      }),
    ).rejects.toThrow('Mattermost account "disabled" is disabled');

    expect(normalizeMattermostBaseUrl).not.toHaveBeenCalled();
    expect(createMattermostClient).not.toHaveBeenCalled();
    expect(fetchMattermostUser).not.toHaveBeenCalled();
  });
  it.each([
    ["P", "group"],
    ["O", "channel"],
  ] as const)(
    "classifies explicit channel ids of type %s from channel metadata only",
    async (type, kind) => {
      const id = type.toLowerCase().repeat(26);
      fetchMattermostChannel.mockResolvedValue({ id, type });
      const client = fixtureClient(`explicit-${type}`);
      for (const input of [`channel:${id}`, ` group:${id} `]) {
        await expect(resolveMattermostExplicitChannelTarget({ input, client })).resolves.toEqual({
          kind,
          to: `channel:${id}`,
        });
      }
      expect(fetchMattermostChannel).toHaveBeenCalledTimes(1);
      expect(fetchMattermostUser).not.toHaveBeenCalled();
    },
  );

  it.each([
    "user:" + "u".repeat(26),
    "u".repeat(26),
    "channel:town",
    "mattermost:" + "u".repeat(26),
  ])("leaves non-channel-id input %j to the existing resolvers", async (input) => {
    await expect(
      resolveMattermostExplicitChannelTarget({ input, cfg: directoryConfig }),
    ).resolves.toBeNull();
    expect(resolveMattermostAccount).not.toHaveBeenCalled();
    expect(fetchMattermostChannel).not.toHaveBeenCalled();
  });

  it("keeps a warm bare-id user result away from an explicit channel target", async () => {
    const id = "w".repeat(26);
    const client = fixtureClient("warm-user");
    fetchMattermostUser.mockResolvedValue({ id });
    await expect(resolveMattermostOpaqueTarget({ input: id, client })).resolves.toEqual({
      kind: "user",
      to: `user:${id}`,
    });
    fetchMattermostChannel.mockResolvedValue({ id, type: "P" });
    await expect(
      resolveMattermostExplicitChannelTarget({ input: `channel:${id}`, client }),
    ).resolves.toEqual({ kind: "group", to: `channel:${id}` });
  });

  it("returns null and retries when explicit channel metadata is unavailable", async () => {
    const id = "x".repeat(26);
    const client = fixtureClient("explicit-fail");
    fetchMattermostChannel.mockRejectedValueOnce(new Error("Mattermost API 503"));
    await expect(
      resolveMattermostExplicitChannelTarget({ input: `channel:${id}`, client }),
    ).resolves.toBeNull();
    fetchMattermostChannel.mockResolvedValueOnce({ id, type: "P" });
    await expect(
      resolveMattermostExplicitChannelTarget({ input: `channel:${id}`, client }),
    ).resolves.toEqual({ kind: "group", to: `channel:${id}` });
    expect(fetchMattermostChannel).toHaveBeenCalledTimes(2);
    expect(fetchMattermostUser).not.toHaveBeenCalled();
  });
});
