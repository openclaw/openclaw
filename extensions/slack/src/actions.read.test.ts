import type { WebClient } from "@slack/web-api";
import { assert, beforeEach, expect, it, vi } from "vitest";
import { downloadSlackFile, readSlackMessages } from "./actions.js";
import { resetSlackUserProfileCache } from "./user-profiles.js";

const createSlackLookupClientMock = vi.hoisted(() => vi.fn());
const resolveSlackMedia = vi.fn<typeof import("./monitor/media.js").resolveSlackMedia>();
vi.mock("./monitor/media.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./monitor/media.js")>()),
  resolveSlackMedia: (...args: Parameters<typeof resolveSlackMedia>) => resolveSlackMedia(...args),
}));
vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createSlackLookupClient: createSlackLookupClientMock,
  getSlackWriteClient: vi.fn(),
}));
function createClient() {
  return {
    conversations: { replies: vi.fn(), history: vi.fn() },
  } as unknown as WebClient & {
    conversations: { replies: ReturnType<typeof vi.fn>; history: ReturnType<typeof vi.fn> };
  };
}
type Bounds = { oldest?: string; latest?: string; inclusive?: boolean; limit?: number };
function threadClient(echoRoot: boolean) {
  const client = createClient();
  const messages = Array.from({ length: 102 }, (_, index) => ({
    ts: "171234." + String(index).padStart(6, "0"),
    text: index === 101 ? "requested reply" : "message " + String(index),
  }));
  client.conversations.replies.mockImplementation(
    ({ oldest, latest, inclusive, limit }: Bounds) => {
      if (echoRoot) {
        return { messages: messages.slice(0, 2), has_more: false };
      }
      const eligible = messages.filter(
        (message) =>
          (!oldest || message.ts > oldest || (inclusive && message.ts === oldest)) &&
          (!latest || message.ts < latest || (inclusive && message.ts === latest)),
      );
      return { messages: eligible.slice(0, limit), has_more: eligible.length > (limit ?? 0) };
    },
  );
  return client;
}

it.each([
  ["excludes the parent before applying the thread page limit", false, false],
  ["reads an exact reply beyond the first thread page", true, false],
  ["keeps explicit reply bounds and drops an echoed root", false, true],
] as const)("%s", async (_name, exact, echoRoot) => {
  const client = threadClient(echoRoot);
  const ts = exact ? "171234.000101" : "171234.000001";
  await expect(
    readSlackMessages("C1", {
      client,
      threadId: "171234.000000",
      ...(exact
        ? { messageId: ts, limit: 20 }
        : {
            after: echoRoot ? "171234.0000001" : "171233.000000",
            before: echoRoot ? "171235.000001" : undefined,
            limit: 1,
          }),
    }),
  ).resolves.toEqual({
    messages: [{ ts, text: exact ? "requested reply" : "message 1" }],
    hasMore: !exact && !echoRoot,
  });
  if (echoRoot) {
    expect(client.conversations.replies.mock.calls[0]?.[0]).toMatchObject({
      oldest: "171234.0000001",
      latest: "171235.000001",
    });
  }
});

function createFileClient(file: Record<string, unknown> = {}) {
  const info = vi.fn(async () => ({ file: {} })).mockResolvedValueOnce({ file: fileInfo(file) });
  return { files: { info } } as unknown as WebClient;
}
const fileMetadata = {
  url_private_download: "https://files.slack-gov.com/files-pri/T1-F123/image.png",
};
function fileInfo(overrides: Record<string, unknown> = {}) {
  return { ...fileMetadata, channels: ["C123"], ...overrides };
}
function privateShare(channel: string, ts: string, thread_ts?: string) {
  return { shares: { private: { [channel]: [{ ts, ...(thread_ts ? { thread_ts } : {}) }] } } };
}
const media = { path: "/tmp/a.png", size: 1, contentType: "image/png", placeholder: "[file]" };
function download(
  client: WebClient,
  overrides: Partial<Parameters<typeof downloadSlackFile>[1]> = {},
) {
  return downloadSlackFile("F123", {
    client,
    token: "xoxb-test",
    maxBytes: 1024,
    channelId: "C123",
    ...overrides,
  });
}

beforeEach(() => {
  resolveSlackMedia.mockReset().mockResolvedValueOnce([media]);
  createSlackLookupClientMock.mockReset();
});

it("uses cfg credentials and the prepared lookup client for fresh scoped metadata", async () => {
  const client = createFileClient({ channels: ["C999"], ims: ["C123"] });
  createSlackLookupClientMock.mockReturnValueOnce(client);
  await expect(
    downloadSlackFile("F123", {
      cfg: { channels: { slack: { accounts: { default: { botToken: "xoxb-from-cfg" } } } } },
      accountId: "default",
      maxBytes: 1024,
      channelId: "C123",
    }),
  ).resolves.toEqual(media);
  expect(client.files.info).toHaveBeenCalledExactlyOnceWith({ file: "F123" });
  expect(createSlackLookupClientMock.mock.calls[0]?.[0]).toBe("xoxb-from-cfg");
  expect(resolveSlackMedia.mock.calls[0]?.[0]).toMatchObject({
    client,
    token: "xoxb-from-cfg",
    maxBytes: 1024,
  });
});

it("reports an admitted oversized file before opening its download", async () => {
  const onOverLimit = vi.fn();
  await expect(download(createFileClient({ size: 1025 }), { onOverLimit })).resolves.toBeNull();
  expect(onOverLimit).toHaveBeenCalledOnce();
  expect(resolveSlackMedia).not.toHaveBeenCalled();
});

it.each([
  ["exact-limit", 1024],
  ["fractional", 1024.5],
  ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
])("downloads a file with %s size metadata under the streaming limit", async (_label, size) => {
  const onOverLimit = vi.fn();
  await expect(download(createFileClient({ size }), { onOverLimit })).resolves.toEqual(media);
  expect(resolveSlackMedia).toHaveBeenCalledOnce();
  expect(onOverLimit).not.toHaveBeenCalled();
});

it("reapplies scope before the byte limit when download metadata is refreshed", async () => {
  const currentThread = privateShare("C123", "111.111");
  const client = createFileClient(currentThread);
  const onOverLimit = vi.fn();
  await expect(download(client, { threadId: "111.111", onOverLimit })).resolves.toEqual(media);
  const isAllowed = resolveSlackMedia.mock.calls[0]?.[0].isRefreshedFileAllowed;
  assert(isAllowed, "Expected refreshed Slack file admission");
  expect(isAllowed(fileInfo(privateShare("C123", "222.222", "111.111")))).toBe(true);
  expect(isAllowed(fileInfo({ ...privateShare("C999", "111.111"), size: 1025 }))).toBe(false);
  expect(isAllowed(fileInfo({ ...privateShare("C123", "222.222"), size: 1025 }))).toBe(false);
  expect(onOverLimit).not.toHaveBeenCalled();
  expect(isAllowed(fileInfo({ ...currentThread, size: 1025 }))).toBe(false);
  expect(onOverLimit).toHaveBeenCalledOnce();
});

it.each<[string, Record<string, unknown>, string?, string?]>([
  ["missing private URL", { url_private_download: undefined }],
  ["wrong channel", { channels: ["C999"] }],
  ["wrong thread", privateShare("C123", "111.111", "111.111"), "222.222"],
  ["shares without timestamps", { channels: undefined, shares: { private: { C123: [{}] } } }],
  ["blank requested channel", {}, undefined, "   "],
])("rejects %s before downloading", async (_name, file, threadId, channelId) => {
  const client = createFileClient({ ...file, size: 1025 });
  const onOverLimit = vi.fn();
  await expect(
    download(client, { threadId, channelId: channelId ?? "C123", onOverLimit }),
  ).resolves.toBeNull();
  expect(onOverLimit).not.toHaveBeenCalled();
  expect(resolveSlackMedia).not.toHaveBeenCalled();
});

it("reads ISO-bounded channel history through the lookup client and preserves table payloads", async () => {
  const client = createClient();
  const token = "test-auth-token";
  const rawText = (text: string) => ({ type: "raw_text", text });
  const blocks = [
    {
      type: "table",
      rows: [
        [rawText("ID"), rawText("Status")],
        [{ type: "raw_number", value: 12345 }, rawText("enabled")],
      ],
    },
  ];
  const attachments = [{ fallback: "[no preview available]", blocks }];
  client.conversations.history.mockResolvedValueOnce({
    messages: [{ ts: "1", text: "  Please check these.  ", attachments }],
    has_more: false,
  });
  createSlackLookupClientMock.mockReturnValueOnce(client);
  const cfg = {
    timeouts: { "plugin.slack.web-api.read": 475 },
    channels: { slack: { enabled: true, botToken: token } },
  };
  const result = await readSlackMessages("C1", {
    token,
    cfg,
    before: "2024-04-05T12:34:56+03:00",
    after: "2024-04-05T12:34:56.789+03:00",
  });
  expect(createSlackLookupClientMock).toHaveBeenCalledWith(
    token,
    { cfg, teamId: undefined },
    undefined,
  );
  expect(client.conversations.history.mock.calls[0]?.[0]).toMatchObject({
    latest: "1712309696",
    oldest: "1712309696.789",
  });
  expect(result.messages[0]?.text).toBe("  Please check these.  \nID\tStatus\n12345\tenabled");
  expect(result.messages[0]?.attachments).toBe(attachments);
  expect(result.hasMore).toBe(false);
});

it.each([
  ["1700000000.000200", "1700000000.000100", "1700000000.000200", "1700000000.000100"],
  [' "1700000000.000200" ', '"1700000000.000100"', "1700000000.000200", "1700000000.000100"],
  [
    '"2024-04-05T12:34:56+03:00"',
    '"2024-04-05T12:34:56.789+03:00"',
    "1712309696",
    "1712309696.789",
  ],
])("applies read bounds %s / %s to history and threads", async (before, after, latest, oldest) => {
  for (const threadId of [undefined, "1699999999.000000"]) {
    const client = createClient();
    const api = threadId ? client.conversations.replies : client.conversations.history;
    api.mockResolvedValueOnce({ messages: [], has_more: false });
    await expect(readSlackMessages("C1", { client, before, after, threadId })).resolves.toEqual({
      messages: [],
      hasMore: false,
    });
    expect(api).toHaveBeenCalledExactlyOnceWith({
      channel: "C1",
      limit: undefined,
      latest,
      oldest,
      ...(threadId ? { ts: threadId } : {}),
    });
  }
});

it.each([
  "2024-02-30T00:00:00.000Z",
  '"2024-02-30T00:00:00.000Z"',
  '""',
  '"   "',
  '"not-a-timestamp"',
  '"1700000000.000100',
  '1700000000.000100"',
  '""1700000000.000100""',
  "'1700000000.000100'",
  '"1700000000.000100junk"',
])("rejects invalid read bound %s before Slack API work", async (bound) => {
  const client = createClient();
  for (const field of ["before", "after"] as const) {
    for (const threadId of [undefined, "1699999999.000000"]) {
      await expect(readSlackMessages("C1", { client, [field]: bound, threadId })).rejects.toThrow(
        `Invalid Slack read ${field} timestamp`,
      );
    }
  }
  expect(client.conversations.history).not.toHaveBeenCalled();
  expect(client.conversations.replies).not.toHaveBeenCalled();
});

it("adds author profile names with one lookup per distinct author and keeps failed authors unchanged", async () => {
  resetSlackUserProfileCache("default");
  const client = createClient();
  const users = {
    U1: {
      name: "ada",
      real_name: "Ada L",
      profile: { display_name: "Ada", real_name: "Ada Lovelace" },
    },
    U3: { name: "grace", profile: { display_name: "", real_name: "" } },
  };
  const info = vi.fn(async ({ user }: { user: string }) => {
    if (user === "U2") {
      throw new Error("missing_scope");
    }
    return { user: users[user as keyof typeof users] };
  });
  Object.assign(client, { users: { info } });
  const ownProfile = { display_name: "Slack Supplied" };
  client.conversations.history.mockResolvedValueOnce({
    messages: [
      { ts: "1", user: "U1", text: "one" },
      { ts: "2", user: "U2", text: "two" },
      { ts: "3", user: "U1", text: "three" },
      { ts: "4", user: "U3", text: "four" },
      { ts: "5", user: "U4", user_profile: ownProfile, text: "five" },
      { ts: "6", bot_id: "B1", text: "six" },
    ],
    has_more: false,
  });
  const { messages } = await readSlackMessages("C1", { client, includeUserProfiles: true });
  expect(info.mock.calls.map(([args]) => args.user)).toEqual(["U1", "U2", "U3"]);
  expect(messages).toEqual([
    {
      ts: "1",
      user: "U1",
      text: "one",
      user_profile: { display_name: "Ada", real_name: "Ada Lovelace", name: "ada" },
    },
    { ts: "2", user: "U2", text: "two" },
    {
      ts: "3",
      user: "U1",
      text: "three",
      user_profile: { display_name: "Ada", real_name: "Ada Lovelace", name: "ada" },
    },
    { ts: "4", user: "U3", text: "four", user_profile: { name: "grace" } },
    { ts: "5", user: "U4", user_profile: ownProfile, text: "five" },
    { ts: "6", bot_id: "B1", text: "six" },
  ]);
});

it("names the users messages mention, sharing lookups with authors and keeping unresolved IDs", async () => {
  resetSlackUserProfileCache("default");
  const client = createClient();
  const info = vi.fn(async ({ user }: { user: string }) => {
    if (user === "U2") {
      throw new Error("user_not_found");
    }
    return { user: { name: `handle-${user}`, profile: { display_name: `Name ${user}` } } };
  });
  Object.assign(client, { users: { info } });
  const text = "<@U1> and <@U2> please review, cc <@U3|old-label>";
  const blocks = [
    {
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements: [{ type: "user", user_id: "U4" }] }],
    },
  ];
  client.conversations.history.mockResolvedValueOnce({
    messages: [
      { ts: "1", user: "U1", text },
      { ts: "2", user: "U5", text: "see above", blocks },
    ],
    has_more: false,
  });
  const result = await readSlackMessages("C1", { client, includeUserProfiles: true });
  expect(info.mock.calls.map(([args]) => args.user).toSorted()).toEqual([
    "U1",
    "U2",
    "U3",
    "U4",
    "U5",
  ]);
  const named = (id: string) => ({ display_name: `Name ${id}`, name: `handle-${id}` });
  expect(result.userProfiles).toEqual({ U1: named("U1"), U3: named("U3"), U4: named("U4") });
  expect(result.messages[0]).toEqual({ ts: "1", user: "U1", text, user_profile: named("U1") });
});

it("skips author lookups unless requested", async () => {
  const client = createClient();
  const info = vi.fn();
  Object.assign(client, { users: { info } });
  client.conversations.history.mockResolvedValueOnce({
    messages: [{ ts: "1", user: "U1", text: "one" }],
    has_more: false,
  });
  await expect(readSlackMessages("C1", { client })).resolves.toEqual({
    messages: [{ ts: "1", user: "U1", text: "one" }],
    hasMore: false,
  });
  expect(info).not.toHaveBeenCalled();
});

it("reuses author lookups across reads for one account, team and token, never across scopes or failures", async () => {
  const info = vi.fn(async ({ user }: { user: string }) => {
    if (user === "U9") {
      throw new Error("ratelimited");
    }
    return { user: { name: `handle-${user}`, profile: { display_name: `Name ${user}` } } };
  });
  const read = async (scope: { accountId: string; teamId?: string; token?: string }) => {
    const client = createClient();
    Object.assign(client, { users: { info } });
    client.conversations.history.mockResolvedValueOnce({
      messages: [
        { ts: "1", user: "U7" },
        { ts: "2", user: "U8" },
        { ts: "3", user: "U9" },
      ],
      has_more: false,
    });
    const { messages } = await readSlackMessages("C1", {
      client,
      ...scope,
      includeUserProfiles: true,
    });
    return messages.map((message) => message.user_profile?.display_name);
  };
  resetSlackUserProfileCache("cache-a");
  resetSlackUserProfileCache("cache-b");
  await expect(read({ accountId: "cache-a" })).resolves.toEqual(["Name U7", "Name U8", undefined]);
  expect(info).toHaveBeenCalledTimes(3);
  await expect(read({ accountId: "cache-a" })).resolves.toEqual(["Name U7", "Name U8", undefined]);
  expect(info).toHaveBeenCalledTimes(4);
  expect(info.mock.calls[3]?.[0]).toEqual({ user: "U9" });
  await read({ accountId: "cache-b" });
  expect(info).toHaveBeenCalledTimes(7);
  await read({ accountId: "cache-a", teamId: "T2" });
  expect(info).toHaveBeenCalledTimes(10);
  await read({ accountId: "cache-a", token: "xoxp-other-workspace" });
  expect(info).toHaveBeenCalledTimes(13);
});
