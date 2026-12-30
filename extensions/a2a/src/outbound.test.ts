import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import {
  mockPinnedHostnameResolution,
  withEnv,
  withStateDirEnv,
} from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { a2aPluginConfigSchema } from "./config-schema.js";
import { sendA2aChannelText } from "./outbound.js";
import { A2aSendMessageParamsSchema } from "./protocol.js";
import {
  a2aPeerScope,
  clearA2aTaskReadReceipts,
  currentReceiptGeneration,
  getTaskReceipt,
  recordAcceptedSend,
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
let cardFetch: Mock<typeof fetch>;

function legacyCard(overrides: Record<string, unknown> = {}) {
  return Response.json({
    protocolVersion: "0.3.0",
    url: "https://hermes.example/a2a/v1",
    preferredTransport: "JSONRPC",
    ...overrides,
  });
}

function revokeDuringFetch(response: (id: unknown) => Response) {
  let current = true;
  const handoff = vi.fn(() => {
    if (!current) {
      throw new Error("source authority revoked");
    }
  });
  fetchMock.mockImplementationOnce(async (_url, init) => {
    current = false;
    return response(parseA2aRequestBody(init?.body).id);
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
  mockPinnedHostnameResolution();
  clearA2aTaskReadReceipts();
  fetchMock = vi.fn<typeof fetch>();
  cardFetch = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      supportedInterfaces: [
        {
          url: "https://hermes.example/a2a/v1",
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
        },
      ],
    }),
  );
  vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
    init?.method === "GET" ? cardFetch(url, init) : fetchMock(url, init),
  );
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
    const handoff = revokeDuringFetch((id) => rpcError(-32601, "Method not found", id));

    await expect(send(undefined, handoff)).rejects.toThrow("source authority revoked");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(handoff).toHaveBeenCalledTimes(3);
  });

  it("preserves an accepted result when authority closes after request dispatch", async () => {
    const handoff = revokeDuringFetch(() => rpcTask("accepted-task-1"));

    await expect(send(undefined, handoff)).resolves.toMatchObject({ messageId: "accepted-task-1" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(handoff).toHaveBeenCalledTimes(2);
  });

  it.each([401, 404, 410, 429, 500, 503])(
    "delivers an existing unpinned 1.0 configuration on the first write when discovery fails (HTTP %s)",
    async (status) => {
      const runtime = a2aPluginConfigSchema.runtime;
      assert(runtime, "expected A2A runtime config schema");
      const parsed = runtime.safeParse(
        JSON.parse(
          '{"enabled":true,"peers":{"hermes":{"token":"inbound-token","url":"https://hermes.example/a2a/v1","outboundToken":"outbound-token"}}}',
        ),
      );
      assert(parsed.success, "expected the stored configuration to load");
      const cfg: A2aCoreConfig = {
        channels: { a2a: parsed.data as NonNullable<A2aCoreConfig["channels"]>["a2a"] },
      };
      cardFetch.mockResolvedValueOnce(new Response(null, { status }));
      fetchMock.mockImplementationOnce(async (_url, init) => {
        const { id, method, params } = parseA2aRequestBody(init?.body);
        if (method !== "SendMessage") {
          return rpcError();
        }
        expect(A2aSendMessageParamsSchema.parse(params).configuration?.returnImmediately).toBe(
          true,
        );
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer outbound-token");
        return Response.json({ jsonrpc: "2.0", id, result: { task: { id: "existing-task" } } });
      });
      await expect(send(cfg)).resolves.toMatchObject({ taskId: "existing-task" });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get("a2a-version")).toBe("1.0");
    },
  );

  it("keeps the 0.3 configuration exact when the peer advertises its version", async () => {
    cardFetch.mockResolvedValueOnce(legacyCard());
    fetchMock.mockResolvedValueOnce(rpcTask("known-legacy"));
    await send();
    const { params } = parseA2aRequestBody(fetchMock.mock.calls[0]?.[1]?.body);
    expect(params).toHaveProperty("configuration", { blocking: false });
  });

  it.each([404, 503])(
    "recovers a 0.3 peer with the same message ID after a correlated rejection (Card HTTP %i)",
    async (status) => {
      cardFetch.mockResolvedValueOnce(new Response(null, { status }));
      fetchMock
        .mockImplementationOnce(async (_url, init) =>
          rpcError(-32601, "Method not found", parseA2aRequestBody(init?.body).id),
        )
        .mockResolvedValueOnce(rpcTask("legacy"));
      await expect(send()).resolves.toMatchObject({ messageId: "legacy" });
      const calls = fetchMock.mock.calls.map(
        ([, init]) =>
          parseA2aRequestBody(init?.body) as {
            id: string;
            method: string;
            params: { message: { messageId: string } };
          },
      );
      expect(calls.map((rpc) => rpc.method)).toEqual(["SendMessage", "message/send"]);
      expect(calls[0]!.id).not.toBe(calls[1]!.id);
      expect(calls[0]!.params.message.messageId).toEqual(expect.any(String));
      expect(calls[1]!.params.message.messageId).toBe(calls[0]!.params.message.messageId);
      expect(calls[1]!.params.message).toMatchObject({
        role: "user",
        parts: [{ kind: "text", text: "hello" }],
      });
      expect(
        fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("a2a-version")),
      ).toEqual(["1.0", "0.3"]);
    },
  );

  it.each([undefined, null])(
    "delivers to a legacy peer whose method rejection has request ID %s",
    async (id) => {
      cardFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      fetchMock
        .mockResolvedValueOnce(rpcError(-32601, "Method not found", id))
        .mockResolvedValueOnce(rpcTask("legacy"));
      await expect(send()).resolves.toMatchObject({ messageId: "legacy" });
      expect(
        fetchMock.mock.calls.map(([, init]) => parseA2aRequestBody(init?.body).method),
      ).toEqual(["SendMessage", "message/send"]);
    },
  );

  it("never repeats a send whose response was lost", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connection reset after dispatch"));
    await expect(send()).rejects.toThrow("connection reset after dispatch");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries the legacy dotted method exactly once when canonical dispatch is unavailable", async () => {
    fetchMock
      .mockImplementationOnce(async (_url, init) =>
        rpcError(-32601, "Method not found", parseA2aRequestBody(init?.body).id),
      )
      .mockImplementationOnce(async () => {
        expect(completedReleases).toBe(2);
        return rpcTask("legacy-task-1");
      });
    const handoff = vi.fn();

    await expect(send(undefined, handoff)).resolves.toMatchObject({ messageId: "legacy-task-1" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, retry] = fetchMock.mock.calls.map(([, init]) => parseA2aRequestBody(init?.body));
    expect([first?.method, retry?.method]).toEqual(["SendMessage", "message/send"]);
    expect(first?.id).toEqual(expect.any(String));
    expect(retry?.id).toEqual(expect.any(String));
    expect(retry?.id).not.toBe(first?.id);
    expect(first?.params).toMatchObject({
      message: { role: "ROLE_USER", parts: [{ text: "hello" }] },
    });
    expect(retry?.params).toMatchObject({
      message: { kind: "message", role: "user", parts: [{ kind: "text", text: "hello" }] },
      configuration: { blocking: false },
    });
    expect(
      fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("a2a-version")),
    ).toEqual(["1.0", "0.3"]);
    expect(handoff).toHaveBeenCalledTimes(3);
    expect(cardFetch).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("authorization");
  });

  it.each([
    [-32000, "peer unavailable", 1],
    [-32601, "Method not found", 2],
  ] as const)("bounds retries for RPC error %s", async (code, message, attempts) => {
    fetchMock.mockImplementation(async (_url, init) =>
      rpcError(code, message, parseA2aRequestBody(init?.body).id),
    );
    await expect(send()).rejects.toThrow(message);
    expect(fetchMock).toHaveBeenCalledTimes(attempts);
  });

  it.each([
    { result: { task: { id: "unrelated-task" } } },
    { error: { code: -32601, message: "Method not found" } },
  ])("rejects an A2A response with another request ID", async (payload) => {
    fetchMock.mockResolvedValueOnce(Response.json({ id: "another-request", ...payload }));

    await expect(send()).rejects.toThrow("mismatched request ID");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects a contradictory result and error without retrying", async () => {
    fetchMock.mockImplementationOnce(async (_url, init) =>
      Response.json({
        id: parseA2aRequestBody(init?.body).id,
        error: { code: -32601, message: "Method not found" },
        result: { task: { id: "unexpected-task" } },
      }),
    );

    await expect(send()).rejects.toThrow("invalid A2A JSON-RPC response");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "modern interface at another destination",
      card: () =>
        Response.json({
          supportedInterfaces: [
            {
              url: "https://elsewhere.example/a2a/v1",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
            },
          ],
        }),
    },
    {
      name: "modern interface for another binding",
      card: () =>
        Response.json({
          supportedInterfaces: [
            {
              url: "https://hermes.example/a2a/v1",
              protocolBinding: "HTTP+JSON",
              protocolVersion: "1.0",
            },
          ],
        }),
    },
    { name: "another origin", card: () => legacyCard({ url: "https://elsewhere.example/a2a/v1" }) },
    { name: "another path", card: () => legacyCard({ url: "https://hermes.example/a2a/v2" }) },
    {
      name: "another query",
      card: () => legacyCard({ url: "https://hermes.example/a2a/v1?q=other" }),
    },
    { name: "another binding", card: () => legacyCard({ preferredTransport: "HTTP+JSON" }) },
    { name: "modern interfaces", card: () => legacyCard({ supportedInterfaces: [] }) },
    { name: "unknown version", card: () => legacyCard({ protocolVersion: "0.3.1" }) },
    {
      name: "a redirect",
      card: () => Response.redirect("https://hermes.example/redirected-card", 302),
    },
    { name: "malformed JSON", card: () => new Response("not JSON") },
    { name: "oversize", card: () => legacyCard({ description: "x".repeat(64 * 1024) }) },
  ])(
    "uses the released 1.0 default without trusting an unrelated Agent Card ($name)",
    async ({ card }) => {
      cardFetch.mockResolvedValueOnce(card());
      fetchMock.mockResolvedValueOnce(rpcError(-32000, "Peer unavailable"));

      await expect(send()).rejects.toThrow("Peer unavailable");
      expect(cardFetch).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://hermes.example/a2a/v1");
      expect(new Headers(init?.headers).get("a2a-version")).toBe("1.0");
      expect(parseA2aRequestBody(init?.body).method).toBe("SendMessage");
    },
  );

  it("retains the released 1.0 first send when discovery times out", async () => {
    cardFetch.mockRejectedValueOnce(new DOMException("synthetic timeout", "TimeoutError"));
    fetchMock.mockResolvedValueOnce(rpcTask("accepted"));

    await expect(send()).resolves.toMatchObject({ messageId: "accepted" });
    expect(cardFetch).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(parseA2aRequestBody(fetchMock.mock.calls[0]?.[1]?.body).method).toBe("SendMessage");
  });

  it.each([
    ["0.3", "message/send"],
    ["1.0", "SendMessage"],
  ] as const)("pins %s for a cardless peer and sends exactly once", async (version, method) => {
    const cfg = createA2aOutboundConfig({ outboundProtocolVersion: version });
    fetchMock.mockImplementationOnce(async (_, init) => {
      const request = parseA2aRequestBody(init?.body);
      expect(request.method).toBe(method);
      expect(new Headers(init?.headers).get("a2a-version")).toBe(version);
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: { kind: "task", id: "legacy-task-1" },
      });
    });
    await expect(send(cfg)).resolves.toMatchObject({ messageId: "legacy-task-1" });
    expect(cardFetch).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("honors a 1.0 pin even on a correlated method rejection", async () => {
    fetchMock.mockImplementationOnce(async (_, init) =>
      rpcError(-32601, "Method not found", parseA2aRequestBody(init?.body).id),
    );
    await expect(send(createA2aOutboundConfig({ outboundProtocolVersion: "1.0" }))).rejects.toThrow(
      "Method not found",
    );
    expect(cardFetch).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("prefers a matching 1.0 interface to a matching legacy interface", async () => {
    const endpoint = { url: "https://hermes.example/a2a/v1", protocolBinding: "JSONRPC" };
    cardFetch.mockResolvedValueOnce(
      Response.json({
        supportedInterfaces: [
          { ...endpoint, protocolVersion: "0.3" },
          { ...endpoint, protocolVersion: "1.0" },
        ],
      }),
    );
    fetchMock.mockResolvedValueOnce(rpcTask("modern"));
    await expect(send()).resolves.toMatchObject({ messageId: "modern" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(parseA2aRequestBody(fetchMock.mock.calls[0]?.[1]?.body).method).toBe("SendMessage");
  });

  it("selects an exact 0.3 JSON-RPC alternative without retrying a legacy rejection", async () => {
    cardFetch.mockResolvedValueOnce(
      legacyCard({
        url: "https://hermes.example/a2a/rest",
        preferredTransport: "HTTP+JSON",
        additionalInterfaces: [{ url: "https://hermes.example/a2a/v1", transport: "JSONRPC" }],
      }),
    );
    fetchMock.mockImplementationOnce(async (_url, init) =>
      rpcError(-32601, "Method not found", parseA2aRequestBody(init?.body).id),
    );

    await expect(send()).rejects.toThrow("Method not found");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0]!;
    expect(new Headers(init?.headers).get("a2a-version")).toBe("0.3");
    expect(parseA2aRequestBody(init?.body).method).toBe("message/send");
  });

  it("rechecks write authority after selecting the dialect", async () => {
    let current = true;
    cardFetch.mockImplementationOnce(async () => {
      current = false;
      return legacyCard();
    });
    const handoff = () => {
      if (!current) {
        throw new Error("source authority revoked during discovery");
      }
    };

    await expect(send(undefined, handoff)).rejects.toThrow(
      "source authority revoked during discovery",
    );
    expect(cardFetch).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("redacts bearer credentials reflected in a JSON-RPC error", async () => {
    const token = "fixture-outbound-secret";
    fetchMock.mockResolvedValueOnce(rpcError(-32000, `Peer refused Bearer ${token}`));
    const failure = await send(createA2aOutboundConfig({ outboundToken: token })).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("Peer refused");
    expect(String(failure)).not.toContain(token);
  });

  it("accepts a result whose envelope ID matches the current request", async () => {
    fetchMock.mockImplementationOnce(async (_url, init) =>
      Response.json({
        id: parseA2aRequestBody(init?.body).id,
        result: { task: { id: "current-task" } },
      }),
    );

    await expect(send()).resolves.toMatchObject({ messageId: "current-task" });
  });

  it("accepts a correlated 0.3 direct Task after a version rejection", async () => {
    fetchMock
      .mockImplementationOnce(
        async (_url, init) =>
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parseA2aRequestBody(init?.body).id,
              error: { code: -32009, message: "Version not supported" },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          ),
      )
      .mockImplementationOnce(async (_url, init) =>
        Response.json({
          jsonrpc: "2.0",
          id: parseA2aRequestBody(init?.body).id,
          result: { kind: "task", id: "legacy-direct", contextId: "legacy-context" },
        }),
      );

    await expect(send()).resolves.toMatchObject({
      messageId: "legacy-direct",
      taskId: "legacy-direct",
      contextId: "legacy-context",
      readAvailable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry an uncorrelated version rejection", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        jsonrpc: "2.0",
        id: "other-request",
        error: { code: -32009, message: "Version not supported" },
      }),
    );
    await expect(send()).rejects.toThrow("mismatched request ID");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["", " ", "unknown", "  UNKNOWN ", "skipped", "suppressed"])(
    "uses the local delivery ID while preserving peer task ID %j",
    async (taskId) => {
      fetchMock.mockImplementationOnce(async (_url, init) => {
        const request = parseA2aRequestBody(init?.body);
        return Response.json({ jsonrpc: "2.0", id: request.id, result: { task: { id: taskId } } });
      });
      const sent = await send();
      const request = parseA2aRequestBody(fetchMock.mock.calls[0]?.[1]?.body) as {
        params: { message: { messageId: string } };
      };
      expect(sent.messageId).toBe(request.params.message.messageId);
      expect(sent.taskId).toBe(taskId);
      expect(sent.reportedTaskId).toBe(taskId);
    },
  );

  it("returns its generated message ID when the peer omits a task ID", async () => {
    fetchMock.mockResolvedValue(Response.json({ jsonrpc: "2.0", result: {} }));

    const result = await send();
    const request = parseA2aRequestBody(fetchMock.mock.calls[0]?.[1]?.body) as {
      params: { message: { messageId: string } };
    };
    expect(result.messageId).toBe(request.params.message.messageId);
  });

  it.each(["correlated", "missing", "mismatched"] as const)(
    "revokes a direct-send receipt on a %s reused task ID",
    async (kind) => {
      const scope = a2aPeerScope({
        accountId: "default",
        peerName: "hermes",
        url: "https://hermes.example/a2a/v1",
        outboundToken: undefined,
      });
      recordAcceptedSend({
        peerScope: scope,
        taskId: "shared",
        source: "prior-session",
        contextId: "ctx",
        protocolVersion: "1.0",
        generation: currentReceiptGeneration(),
      });
      expect(getTaskReceipt(scope, "shared")).toBeDefined();
      fetchMock.mockImplementationOnce(async (_url, init) =>
        Response.json({
          jsonrpc: "2.0",
          ...(kind === "missing"
            ? {}
            : { id: kind === "mismatched" ? "wrong" : parseA2aRequestBody(init?.body).id }),
          result: { task: { id: "shared" } },
        }),
      );
      if (kind === "mismatched") {
        await expect(send()).rejects.toThrow("mismatched request ID");
      } else {
        await expect(send()).resolves.toMatchObject({ messageId: "shared" });
      }
      expect(getTaskReceipt(scope, "shared")).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("revokes an older receipt when an uncorrelated direct Task reuses its ID", async () => {
    const scope = a2aPeerScope({
      accountId: "default",
      peerName: "hermes",
      url: "https://hermes.example/a2a/v1",
      outboundToken: undefined,
    });
    recordAcceptedSend({
      peerScope: scope,
      taskId: "shared-direct",
      source: "prior-session",
      contextId: "ctx",
      protocolVersion: "1.0",
      generation: currentReceiptGeneration(),
    });
    fetchMock.mockResolvedValueOnce(
      Response.json({ jsonrpc: "2.0", result: { kind: "task", id: "shared-direct" } }),
    );

    await expect(send()).resolves.toMatchObject({
      messageId: "shared-direct",
      taskId: undefined,
      readAvailable: false,
    });
    expect(getTaskReceipt(scope, "shared-direct")).toBeUndefined();
  });

  it.each([42, null, { private: "peer data" }])(
    "retains delivery and revokes the prior receipt for a malformed context %j",
    async (contextId) => {
      const scope = a2aPeerScope({
        accountId: "default",
        peerName: "hermes",
        url: "https://hermes.example/a2a/v1",
        outboundToken: undefined,
      });
      recordAcceptedSend({
        peerScope: scope,
        taskId: "shared-malformed",
        source: "prior-session",
        contextId: "ctx",
        protocolVersion: "1.0",
        generation: currentReceiptGeneration(),
      });
      fetchMock.mockImplementationOnce(async (_url, init) =>
        Response.json({
          jsonrpc: "2.0",
          id: parseA2aRequestBody(init?.body).id,
          result: { task: { id: "shared-malformed", contextId } },
        }),
      );

      const result = await send();
      expect(result).toMatchObject({
        messageId: "shared-malformed",
        taskId: "shared-malformed",
        readAvailable: false,
      });
      expect(result).not.toHaveProperty("contextId");
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(getTaskReceipt(scope, "shared-malformed")).toBeUndefined();
    },
  );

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
