import type { ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  signalAccountConfig as accountConfig,
  signalJsonServer,
  listenSignalServer as listen,
  type SignalRpcEnvelope,
} from "./signal-rpc.test-support.js";

const signalRpcRequestMock = vi.hoisted(() => vi.fn());
const resolveOutboundAttachmentFromUrlMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => ({ path: "/tmp/image.png", contentType: "image/png" })),
);

vi.mock("./client-adapter.js", () => ({
  signalRpcRequest: (...args: unknown[]) => signalRpcRequestMock(...args),
}));

vi.mock("openclaw/plugin-sdk/media-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/media-runtime")>(
    "openclaw/plugin-sdk/media-runtime",
  );
  return {
    ...actual,
    resolveOutboundAttachmentFromUrl: (...args: unknown[]) =>
      resolveOutboundAttachmentFromUrlMock(...args),
  };
});

const { sendMessageSignal, sendReadReceiptSignal, sendTypingSignal } = await import("./send.js");

const SIGNAL_TEST_CFG = accountConfig("external-native", "http://signal.test");
const QUOTE = {
  replyToId: "1700000000001",
  replyToAuthor: "+15550002222",
  replyToBody: "original",
};
const recipient = "+15551234567";
const send = (text = "hello", options: Partial<Parameters<typeof sendMessageSignal>[2]> = {}) =>
  sendMessageSignal(recipient, text, { cfg: SIGNAL_TEST_CFG, ...options });
function expectSend(params: Record<string, unknown>, options: Record<string, unknown> = {}) {
  expect(signalRpcRequestMock).toHaveBeenCalledWith(
    "send",
    expect.objectContaining(params),
    expect.objectContaining(options),
  );
}

function receiptAt(timestamp: number) {
  return {
    messageId: String(timestamp),
    timestamp,
    receipt: { primaryPlatformMessageId: String(timestamp) },
  };
}

async function realRpc(
  kind: "container" | "external-native",
  respond: (payload: SignalRpcEnvelope, index: number, response: ServerResponse) => void,
) {
  const requests: SignalRpcEnvelope[] = [];
  const server = signalJsonServer((payload, _request, response) => {
    requests.push(payload);
    respond(payload, requests.length, response);
  });
  const cfg = await listen(server, kind);
  vi.doUnmock("./client-adapter.js");
  vi.resetModules();
  const { sendMessageSignal: sendReal } = await import("./send.js");
  return {
    requests,
    send: (to = recipient, options: Partial<Parameters<typeof sendReal>[2]> = {}) =>
      sendReal(to, "hello", { cfg, ...options }),
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}

describe("sendMessageSignal receipts", () => {
  beforeEach(() => {
    signalRpcRequestMock.mockReset();
    resolveOutboundAttachmentFromUrlMock.mockClear();
  });

  it("routes a named container account across send, typing, and receipt RPCs", async () => {
    signalRpcRequestMock.mockResolvedValue({ timestamp: 1234567890 });
    const cfg = accountConfig("container", "http://container:8080", "work");
    await sendMessageSignal("+15551234567", "hello", { cfg, accountId: "work" });
    await sendTypingSignal("+15551234567", { cfg, accountId: "work" });
    await sendReadReceiptSignal("+15551234567", 1234567890, { cfg, accountId: "work" });
    expect(signalRpcRequestMock).toHaveBeenCalledTimes(3);
    for (const call of signalRpcRequestMock.mock.calls) {
      expect(call[2]).toMatchObject({
        baseUrl: "http://container:8080",
        transportKind: "container",
      });
    }
  });

  const local = (url: string) => ({ kind: "external-native" as const, url });
  const number = "+15550001111";

  it.each([
    ["a remote default", { account: number, transport: local("http://signal.test") }, "default"],
    [
      "only a named account",
      { accounts: { work: { account: number, transport: local("http://signal.test") } } },
      "work",
    ],
    [
      "another host on the same port",
      { account: number, transport: local("http://localhost:8080") },
      "default",
    ],
    [
      "another path on the same port",
      { account: number, transport: local("http://127.0.0.1:8080/signal") },
      "default",
    ],
    [
      "a container on the same port",
      { account: number, transport: { kind: "container" as const, url: "http://127.0.0.1:8080" } },
      "default",
    ],
    ["a disabled default", { enabled: false, account: number }, "default"],
    [
      "a default with another number",
      {
        account: number,
        defaultAccount: "work",
        accounts: {
          work: { account: "+15550003333", transport: local("http://127.0.0.1:8080") },
          default: { transport: local("http://signal.test") },
        },
      },
      "default, work",
    ],
  ])("refuses an unknown account before any RPC with %s", async (_name, signal, configured) => {
    const opts = { cfg: { channels: { signal } }, accountId: "dnd" };
    const error = `Unknown Signal account "dnd". Use a configured account: ${configured}.`;
    await expect(sendMessageSignal(recipient, "hello", opts)).rejects.toThrow(error);
    await expect(sendTypingSignal(recipient, opts)).rejects.toThrow(error);
    await expect(sendReadReceiptSignal(recipient, 1234567890, opts)).rejects.toThrow(error);
    expect(signalRpcRequestMock).not.toHaveBeenCalled();
  });

  it.each([
    ["the default local daemon", { account: number }],
    ["a renamed local account", { accounts: { work: { account: number } } }],
    [
      "the same number with spaces",
      { account: ` ${number} `, accounts: { default: { account: number } } },
    ],
    [
      "a default beside a conflicting account",
      {
        account: number,
        transport: local("http://127.0.0.1:8080"),
        accounts: {
          backup: {
            account: "+15550003333",
            transport: { kind: "managed-native" as const, httpPort: 8080 },
          },
        },
      },
    ],
  ])("sends for an unlisted account through %s", async (_name, signal) => {
    signalRpcRequestMock.mockResolvedValue({ timestamp: 1234567890 });
    await send("hello", { cfg: { channels: { signal } }, accountId: "dnd" });
    expectSend({ message: "hello", account: number }, { baseUrl: "http://127.0.0.1:8080" });
  });

  it("refuses default when only a named account is configured", async () => {
    const cfg = accountConfig("external-native", "http://signal.test", "work");
    await expect(send("hello", { cfg, accountId: "default" })).rejects.toThrow(
      'Unknown Signal account "default". Use a configured account: work.',
    );
    expect(signalRpcRequestMock).not.toHaveBeenCalled();
  });

  it("keeps an explicit base URL for an unlisted account", async () => {
    signalRpcRequestMock.mockResolvedValue({ timestamp: 1234567890 });
    await send("hello", { baseUrl: "http://override.test", accountId: "dnd" });
    expectSend({ message: "hello" }, { baseUrl: "http://override.test" });
  });

  it.each([
    ["group:GroupAbC123=", { groupId: "GroupAbC123=" }, { chatId: "group:GroupAbC123=" }],
    ["signal:u:ALICE.42", { username: ["alice.42"] }, { toJid: "username:alice.42" }],
    [recipient, { recipient: [recipient] }, { toJid: recipient }],
  ])("reports the full target of a send to %s", async (to, params, reported) => {
    signalRpcRequestMock.mockResolvedValueOnce({ timestamp: 1234567890 });
    const result = await sendMessageSignal(to, "hello", { cfg: SIGNAL_TEST_CFG });
    expectSend(params);
    expect(result.receipt.raw).toMatchObject([reported]);
  });

  it("attaches a media receipt for attachment sends", async () => {
    signalRpcRequestMock.mockResolvedValueOnce({ timestamp: 1234567891 });
    const cap = 12 * 1024 * 1024;
    const result = await sendMessageSignal("group:group-1", "", {
      cfg: SIGNAL_TEST_CFG,
      mediaUrl: "/tmp/image.png",
      mediaLocalRoots: ["/tmp"],
      maxBytes: cap,
    });
    expect(resolveOutboundAttachmentFromUrlMock).toHaveBeenCalledWith(
      "/tmp/image.png",
      cap,
      expect.objectContaining({ localRoots: ["/tmp"] }),
    );
    expectSend({ attachments: ["/tmp/image.png"] }, { maxAttachmentBytes: cap, timeoutMs: 78_000 });
    expect(result).toMatchObject(receiptAt(1234567891));
    expect(result.receipt).toMatchObject({
      platformMessageIds: ["1234567891"],
      parts: [{ kind: "media", platformMessageId: "1234567891" }],
      raw: [{ chatId: "group:group-1", meta: { targetType: "group" } }],
    });
    expect(result.receipt.sentAt).toBeGreaterThan(0);
  });

  it("does not invent platform ids when signal-cli omits a timestamp", async () => {
    signalRpcRequestMock.mockResolvedValueOnce({});
    const result = await send();
    expect(result.messageId).toBe("unknown");
    expect(result.receipt.platformMessageIds).toStrictEqual([]);
  });

  it("records native quote metadata on the delivered receipt", async () => {
    signalRpcRequestMock.mockResolvedValueOnce({ timestamp: 1234567892 });
    const result = await send("hello", QUOTE);
    expect(result.receipt.replyToId).toBe("1700000000001");
    expect(result.receipt.parts[0]?.replyToId).toBe("1700000000001");
    expect(result.receipt.raw?.[0]?.meta).toEqual({
      targetType: "recipient",
      replyToId: "1700000000001",
      nativeReplyStatus: "sent",
    });
  });

  it("does not retry an unconfirmed quote timeout", async () => {
    const message = "Signal HTTP timed out after 10000ms";
    signalRpcRequestMock.mockRejectedValueOnce(new Error(message));
    await expect(send("hello", QUOTE)).rejects.toThrow(message);
    expect(signalRpcRequestMock).toHaveBeenCalledTimes(1);
  });
});

it("returns the message ID from a container send with an array response", async () => {
  await using rpc = await realRpc("container", (_payload, _index, response) => {
    response.writeHead(201, { "content-type": "application/json" });
    response.end('[{"timestamp":"1700000000200"}]');
  });
  await expect(rpc.send()).resolves.toMatchObject(receiptAt(1700000000200));
});

it.each([
  ["container", 429, false],
  ["container", 400, true],
  ["external-native", -32603, false],
] as const)("replays %s rejection %s only when definitive", async (kind, code, fallback) => {
  const message = "quote storage not found during upstream outage";
  await using rpc = await realRpc(kind, (payload, index, response) => {
    response.writeHead(kind === "container" && index === 1 ? code : 200);
    const body = index > 1 ? { timestamp: 1700000000002 } : message;
    response.end(
      kind === "container"
        ? typeof body === "string"
          ? body
          : JSON.stringify(body)
        : JSON.stringify({ jsonrpc: "2.0", id: payload.id, error: { code, message } }),
    );
  });
  const delivery = rpc.send(recipient, { textMode: "plain", ...QUOTE });
  if (fallback) {
    await expect(delivery).resolves.toMatchObject({ messageId: "1700000000002" });
  } else {
    await expect(delivery).rejects.toThrow(
      `Signal ${kind === "container" ? "REST" : "RPC"} ${code}`,
    );
  }
  expect(rpc.requests).toHaveLength(fallback ? 2 : 1);
  expect(rpc.requests[0]).toHaveProperty(
    kind === "container" ? "quote_timestamp" : "params.quoteTimestamp",
    1700000000001,
  );
});

it.each([
  ["typed failure", [{ type: "NETWORK_FAILURE" }], false, "1 recipient: NETWORK_FAILURE"],
  [
    "boolean failure",
    [{ success: false, message: "not registered" }],
    false,
    "1 recipient: not registered",
  ],
  [
    "partial group success",
    [{ type: "SUCCESS" }, { type: "UNREGISTERED_FAILURE" }],
    true,
    undefined,
  ],
  [
    "all group failures",
    [{ type: "NETWORK_FAILURE" }, { type: "UNREGISTERED_FAILURE" }],
    true,
    "2 recipients: NETWORK_FAILURE, UNREGISTERED_FAILURE",
  ],
  ["direct success", [{ type: "SUCCESS" }], false, undefined],
  ["legacy success", undefined, false, undefined],
] as const)("handles native recipient delivery: %s", async (_name, results, group, error) => {
  await using rpc = await realRpc("external-native", (payload, _index, response) => {
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        result: { timestamp: 1234567890, results },
      }),
    );
  });
  const delivery = rpc.send(group ? "group:group-1" : recipient);
  if (error) {
    await expect(delivery).rejects.toThrow(`Signal send failed for ${error}`);
  } else {
    await expect(delivery).resolves.toMatchObject(receiptAt(1234567890));
  }
  expect(rpc.requests).toMatchObject([
    {
      jsonrpc: "2.0",
      method: "send",
      params: {
        account: "+15550001111",
        message: "hello",
        ...(group ? { groupId: "group-1" } : { recipient: [recipient] }),
      },
    },
  ]);
  expect(rpc.requests[0]?.params).not.toHaveProperty(group ? "recipient" : "groupId");
});
