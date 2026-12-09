import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pollOpeningChatReplyOverHttp } from "./chat-opening-http.ts";
import { mergeOpeningReply } from "./chat-opening-reply.ts";
import { rememberLiveTerminalRun } from "./terminal-message-identity.ts";

const sign = vi.hoisted(() => vi.fn(async (_key: string, _payload: string) => "signature"));
vi.mock("../../lib/nodes/index.ts", () => ({
  peekStoredDeviceIdentityId: () => "device",
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "device", privateKey: "mock" }),
  loadDeviceAuthToken: () => undefined,
  signDevicePayload: sign,
}));

const fetchMock = vi.fn<typeof fetch>();
const input = () => ({
  gatewayUrl: "wss://example.test/proxy",
  sessionKey: "agent:main:example",
  row: {
    id: "run",
    key: "opening",
    message: "private draft",
    state: "attempted" as const,
    binding: {
      account: "account",
      sessionId: "session",
      agentId: "main",
      http: { profileId: "profile", deviceId: "device" },
    },
  },
  isCurrent: () => true,
});
const response = (status: string, messages?: unknown[]) =>
  new Response(JSON.stringify({ ok: true, payload: { status, messages } }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { origin: "https://example.test" });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("crypto", {
    randomUUID: (() => {
      let counter = 0;
      return () => `nonce-${++counter}`;
    })(),
    subtle: { digest: async () => Uint8Array.from([1]).buffer },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  sign.mockClear();
});

it("signs each reply POST separately and backs off until final", async () => {
  const reply = [{ role: "assistant", content: "answer", __openclaw: { id: "id" } }];
  fetchMock
    .mockResolvedValueOnce(response("pending"))
    .mockResolvedValueOnce(response("pending"))
    .mockResolvedValueOnce(response("final", reply));
  const result = pollOpeningChatReplyOverHttp(input(), new AbortController().signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(250);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(499);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toEqual(reply);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const [url, request] = fetchMock.mock.calls[0];
  expect(String(url)).toBe("https://example.test/proxy/api/chat/reply");
  expect(request?.method).toBe("POST");
  expect(JSON.parse(String(request?.body))).toEqual({
    expectedProfileId: "profile",
    sessionId: "session",
    sessionKey: "agent:main:example",
    idempotencyKey: "run",
  });
  expect(JSON.parse(sign.mock.calls[0][1])).toEqual([
    "openclaw.chat.send.http.v1",
    "POST",
    "/api/chat/reply",
    "https://example.test",
    "device",
    expect.any(Number),
    "nonce1",
    "agent:main:example",
    "run",
    "01",
  ]);
  expect(JSON.parse(sign.mock.calls[1][1])[6]).toBe("nonce2");
});

it("propagates cancellation to the request and ignores its late reply", async () => {
  const owner = new AbortController();
  let finish!: (value: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const result = pollOpeningChatReplyOverHttp(input(), owner.signal);
  await vi.advanceTimersByTimeAsync(0);
  owner.abort();
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  finish(response("final", [{ role: "assistant" }]));
  await expect(result).resolves.toBeUndefined();
});

it("stops on terminal failure without retrying", async () => {
  fetchMock.mockResolvedValueOnce(response("failed"));
  await expect(
    pollOpeningChatReplyOverHttp(input(), new AbortController().signal),
  ).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("merges a durable reply around WS traffic and replaces the transient final for its run", () => {
  const reply = { role: "assistant", content: "answer", __openclaw: { id: "reply", seq: 2 } };
  const later = { role: "assistant", content: "answer", __openclaw: { id: "later", seq: 3 } };
  const transient = rememberLiveTerminalRun({ role: "assistant", content: "answer" }, "run");
  expect(mergeOpeningReply([transient, later], [reply], "run")).toEqual([reply, later]);
  const authoritative = [{ ...reply }, later];
  expect(mergeOpeningReply(authoritative, [reply], "run")).toBe(authoritative);
});

it("caps pending polls and includes the agent for a global session", async () => {
  fetchMock.mockImplementation(async () => response("pending"));
  const result = pollOpeningChatReplyOverHttp(
    { ...input(), sessionKey: "global" },
    new AbortController().signal,
  );
  await vi.advanceTimersByTimeAsync(130_000);
  await expect(result).resolves.toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(32);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
    sessionKey: "global",
    agentId: "main",
  });
});
