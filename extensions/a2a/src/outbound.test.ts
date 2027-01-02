import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { withEnv, withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { sendA2aChannelText } from "./outbound.js";
import {
  a2aPeerScope,
  currentReceiptGeneration,
  getTaskReceipt,
  issueTaskReadId,
  startTaskReceipts,
  stopTaskReceipts,
} from "./task-receipts.js";
import type { A2aCoreConfig, A2aPeerConfig } from "./types.js";

function expectPermanentPreDispatchRejection(failure: unknown, message: RegExp | string) {
  expect(failure).toBeInstanceOf(PlatformMessageNotDispatchedError);
  expect((failure as PlatformMessageNotDispatchedError).retryable).toBe(false);
  expect((failure as Error).message).toMatch(message);
}

function createA2aOutboundConfig(overrides: Partial<A2aPeerConfig> = {}): A2aCoreConfig {
  const peer = { token: "inbound-token", url: "https://hermes.example/a2a/v1", ...overrides };
  return { channels: { a2a: { enabled: true, peers: { hermes: peer } } } };
}

function parseA2aRequestBody(body: BodyInit | null | undefined): Record<string, unknown> {
  assert(typeof body === "string", "expected a serialized A2A request body");
  return JSON.parse(body) as Record<string, unknown>;
}

const send = (
  cfg: A2aCoreConfig = createA2aOutboundConfig(),
  assertDirectAdapterHandoff?: () => void,
) => sendA2aChannelText({ cfg, to: "hermes", text: "hello", assertDirectAdapterHandoff });
const rpcError = (code = -32601, message = "Method not found", id?: unknown) =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message } });
const rpcTask = (id: string) => Response.json({ jsonrpc: "2.0", result: { task: { id } } });
let fetchMock: Mock<typeof fetch>;

function revokeDuringFetch(response: Response) {
  let current = true;
  const handoff = vi.fn(() => {
    if (!current) {
      throw new Error("source authority revoked");
    }
  });
  fetchMock.mockImplementationOnce(async () => {
    current = false;
    return response;
  });
  return handoff;
}

const guardedFetch = ssrfRuntime.fetchWithSsrFGuard;
const releases: { release: Mock<() => Promise<void>>; cleanup: () => Promise<void> }[] = [];
let completedReleases = 0;

async function trackGuardedFetch(params: Parameters<typeof guardedFetch>[0]) {
  const result = await guardedFetch(params);
  const release = vi.fn(async () => {
    await result.release();
    completedReleases += 1;
  });
  releases.push({ release, cleanup: result.release });
  return { ...result, release };
}

beforeEach(() => {
  stopTaskReceipts();
  startTaskReceipts();
  fetchMock = vi.spyOn(globalThis, "fetch");
  releases.length = 0;
  completedReleases = 0;
  vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(trackGuardedFetch);
});

afterEach(async () => {
  try {
    for (const { release } of releases) {
      expect(release).toHaveBeenCalledOnce();
    }
    expect(completedReleases).toBe(releases.length);
  } finally {
    await Promise.all(releases.map(({ cleanup }) => cleanup())).finally(() => vi.restoreAllMocks());
  }
});

describe("A2A outbound channel delivery", () => {
  it("rechecks handoff authority before the compatibility retry", async () => {
    const handoff = revokeDuringFetch(rpcError());

    await expect(send(undefined, handoff)).rejects.toThrow("source authority revoked");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(handoff).toHaveBeenCalledTimes(2);
  });

  it("preserves an accepted result when authority closes after request dispatch", async () => {
    const handoff = revokeDuringFetch(rpcTask("accepted-task-1"));

    await expect(send(undefined, handoff)).resolves.toMatchObject({ messageId: "accepted-task-1" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(handoff).toHaveBeenCalledOnce();
  });

  it("retries the legacy dotted method exactly once when canonical dispatch is unavailable", async () => {
    fetchMock.mockResolvedValueOnce(rpcError()).mockImplementationOnce(async () => {
      expect(completedReleases).toBe(1);
      return rpcTask("legacy-task-1");
    });
    const handoff = vi.fn();

    await expect(send(undefined, handoff)).resolves.toMatchObject({ messageId: "legacy-task-1" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, retry] = fetchMock.mock.calls.map(([, init]) => parseA2aRequestBody(init?.body));
    expect(first?.method).toBe("SendMessage");
    expect(retry).toEqual({ ...first, method: "message/send" });
    expect(handoff).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("authorization");
  });

  it.each([
    [-32601, "Method not found"],
    [-32009, "A2A-Version 0.3 is required"],
  ])(
    "declares A2A 1.0 on canonical dispatch and keeps the %s fallback unversioned",
    async (code, message) => {
      fetchMock
        .mockResolvedValueOnce(rpcError(code, message))
        .mockResolvedValueOnce(rpcTask("versioned-task-1"));

      await expect(send()).resolves.toMatchObject({ messageId: "versioned-task-1" });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const methods = fetchMock.mock.calls.map(
        ([, init]) => parseA2aRequestBody(init?.body).method,
      );
      expect(methods).toEqual(["SendMessage", "message/send"]);
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ "A2A-Version": "1.0" });
      expect(fetchMock.mock.calls[1]?.[1]?.headers).not.toHaveProperty("A2A-Version");
    },
  );

  it.each([
    [-32000, "peer unavailable", 1],
    [-32601, "Method not found", 2],
  ] as const)("bounds retries for RPC error %s", async (code, message, attempts) => {
    fetchMock.mockImplementation(async () => rpcError(code, message));
    await expect(send()).rejects.toThrow(message);
    expect(fetchMock).toHaveBeenCalledTimes(attempts);
  });

  it.each([undefined, null])(
    "delivers to a legacy peer whose method rejection has request ID %s",
    async (id) => {
      fetchMock
        .mockResolvedValueOnce(rpcError(-32601, "Method not found", id))
        .mockResolvedValueOnce(rpcTask("legacy-task-1"));
      await expect(send()).resolves.toMatchObject({ messageId: "legacy-task-1" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["another request ID", { id: "another-request" }],
    ["a contradictory result", { result: { task: { id: "accepted" } } }],
  ])("does not repeat a send after a method rejection with %s", async (_name, fields) => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: { code: -32601, message: "Method not found" }, ...fields }),
    );
    await expect(send()).rejects.toThrow("Method not found");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not repeat a send whose response was lost", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connection reset after dispatch"));
    await expect(send()).rejects.toThrow("connection reset after dispatch");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("redacts bearer credentials reflected in a JSON-RPC error", async () => {
    const token = "fixture-outbound-secret";
    fetchMock.mockResolvedValueOnce(rpcError(-32000, `Peer refused Bearer ${token}`));
    const failure = await send(createA2aOutboundConfig({ outboundToken: token })).catch(
      (error: unknown) => error,
    );
    expect(String(failure)).toContain("Peer refused");
    expect(String(failure)).not.toContain(token);
  });

  it.each([
    ["missing request ID", undefined, "ctx"],
    ["another request ID", "another-request", "ctx"],
    ["malformed context", "matching", 42],
  ])("keeps an accepted 0.3 task but revokes its old receipt (%s)", async (_name, id, context) => {
    const peerScope = a2aPeerScope({
      accountId: "default",
      peerName: "hermes",
      url: "https://hermes.example/a2a/v1",
      outboundToken: undefined,
    });
    const readId = issueTaskReadId({
      peerScope,
      taskId: "shared",
      contextId: "ctx",
      generation: currentReceiptGeneration(),
    })!;
    expect(getTaskReceipt(readId)).toBeDefined();
    fetchMock.mockImplementationOnce(async (_url, init) =>
      Response.json({
        jsonrpc: "2.0",
        id: id === "matching" ? parseA2aRequestBody(init?.body).id : id,
        result: { kind: "task", id: "shared", contextId: context },
      }),
    );

    const sent = await sendA2aChannelText({
      cfg: createA2aOutboundConfig(),
      to: "hermes",
      text: "hello",
    });
    expect(sent.messageId).toBe("shared");
    expect(sent.readId).toBeUndefined();
    expect(getTaskReceipt(readId)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["an error", { error: { code: -32000, message: "Peer refused" } }],
    ["a method rejection", { error: { code: -32601, message: "Method not found" } }],
    ["a malformed error", { error: { code: "invalid" } }],
  ])("revokes the read ID of a task reported alongside %s", async (_name, fields) => {
    const { url } = createA2aOutboundConfig().channels!.a2a!.peers!.hermes!;
    const peerScope = a2aPeerScope({
      accountId: "default",
      peerName: "hermes",
      url: url!,
      outboundToken: undefined,
    });
    const [reassigned, untouched] = ["reassigned", "untouched"].map((taskId) =>
      issueTaskReadId({
        peerScope,
        taskId,
        contextId: "ctx",
        generation: currentReceiptGeneration(),
      }),
    );
    fetchMock.mockImplementationOnce(async (_url, init) =>
      Response.json({
        jsonrpc: "2.0",
        id: parseA2aRequestBody(init?.body).id,
        result: { task: { id: "reassigned", contextId: "ctx" } },
        ...fields,
      }),
    );

    await expect(send()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getTaskReceipt(reassigned!)).toBeUndefined();
    expect(getTaskReceipt(untouched!)).toBeDefined();
  });

  it("reports a proxy's HTTP failure without waiting for its stalled page", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("<html>")),
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stalled, { status: 502, headers: { "content-type": "text/html" } }),
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(send()).rejects.toThrow("HTTP 502");
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(completedReleases).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(completedReleases).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns its generated message ID when the peer omits a task ID", async () => {
    fetchMock.mockResolvedValue(Response.json({ jsonrpc: "2.0", result: {} }));

    const result = await send();
    const request = parseA2aRequestBody(fetchMock.mock.calls[0]?.[1]?.body) as {
      params: { message: { messageId: string } };
    };
    expect(result.messageId).toBe(request.params.message.messageId);
  });

  it("rejects missing outbound peer URLs as a permanent pre-dispatch rejection", async () => {
    const failure = await send(createA2aOutboundConfig({ url: undefined })).catch(
      (error: unknown) => error,
    );
    expectPermanentPreDispatchRejection(
      failure,
      "peer hermes has no url configured for outbound A2A",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces transport and malformed peer-response failures", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "invalid" } }))
      .mockResolvedValueOnce(Response.json({}));

    await expect(send()).rejects.toThrow("HTTP 503");
    await expect(send()).rejects.toThrow("invalid A2A JSON-RPC response");
    await expect(send()).rejects.toThrow("A2A response without a result");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retain reflected outbound credentials in malformed responses", async () => {
    const outboundToken = "outbound-secret-token";
    fetchMock.mockResolvedValue(
      new Response(`{"reflected":"${outboundToken}"`, {
        headers: { "content-type": "application/json" },
      }),
    );

    const failure = await send(createA2aOutboundConfig({ outboundToken })).catch(
      (error: unknown) => error,
    );

    assert(failure instanceof Error, "expected malformed peer response to reject");
    expect(failure.message).toBe("peer hermes A2A response: malformed JSON response");
    expect(failure.cause).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it("refuses to send, and performs no network I/O, when the authored outboundToken did not resolve", async () => {
    await withStateDirEnv("a2a-outbound-unresolved-", async ({ stateDir }) => {
      const configPath = path.join(stateDir, "openclaw.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify(
          createA2aOutboundConfig({ outboundToken: "${OPENCLAW_A2A_OUTBOUND_TEST_UNSET}" }),
        ),
      );
      const cfg = withEnv(
        { OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_A2A_OUTBOUND_TEST_UNSET: undefined },
        () => getRuntimeConfig({ pin: false }),
      );

      const failure = await sendA2aChannelText({ cfg, to: "a2a:hermes", text: "hello" }).catch(
        (error: unknown) => error,
      );
      expectPermanentPreDispatchRejection(failure, /outboundToken reference did not resolve/);
      expect(ssrfRuntime.fetchWithSsrFGuard).not.toHaveBeenCalled();
    });
  });
});
