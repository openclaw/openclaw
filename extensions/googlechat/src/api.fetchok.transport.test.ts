import { createServer, type Server, type ServerResponse } from "node:http";
import {
  collectErrorGraphCandidates,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import type { ResolvedGoogleChatAccount } from "./accounts.js";
import { deleteGoogleChatMessage, GoogleChatApiError, sendGoogleChatMessage } from "./api.js";

const proofToken = "googlechat-transport-test-token";

const loopback = vi.hoisted(() => ({
  baseUrl: "",
  cloneResponse: false,
  rejectCancellation: false,
  releases: [] as Array<{ bodyIsNull: boolean; bodyUsed: boolean }>,
  signal: undefined as AbortSignal | undefined,
  onResponse: undefined as ((status: number) => void) | undefined,
}));

const fetchWithSsrFGuardMock = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: async (...args: Parameters<typeof actual.fetchWithSsrFGuard>) => {
      fetchWithSsrFGuardMock(...args);
      const [params] = args;
      if (!loopback.baseUrl || new URL(params.url).origin !== "https://chat.googleapis.com") {
        throw new Error("Unexpected request in Google Chat transport fixture");
      }
      const guarded = await actual.fetchWithSsrFGuard({
        ...params,
        url: params.url.replace("https://chat.googleapis.com", loopback.baseUrl),
        policy: { allowPrivateNetwork: true },
        onResponse: loopback.onResponse,
        ...(loopback.signal ? { signal: loopback.signal } : {}),
      });

      if (loopback.cloneResponse) {
        void guarded.response
          .clone()
          .arrayBuffer()
          .catch(() => undefined);
      }

      if (loopback.rejectCancellation && guarded.response.body) {
        vi.spyOn(guarded.response.body, "cancel").mockRejectedValueOnce(
          new Error("simulated response cancellation failure"),
        );
      }

      return {
        ...guarded,
        release: async () => {
          loopback.releases.push({
            bodyIsNull: guarded.response.body === null,
            bodyUsed: guarded.response.bodyUsed,
          });
          await guarded.release();
        },
      };
    },
  };
});

vi.mock("./auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth.js")>()),
  getGoogleChatAccessToken: vi.fn(async () => proofToken),
}));

const transportConfig = {
  channels: {
    googlechat: {
      serviceAccount: {
        client_email: "transport@example.test",
        private_key: "not-a-real-key",
      },
    },
  },
};

const account = {
  accountId: "default",
  enabled: true,
  config: {},
  credentialSource: "env",
} as ResolvedGoogleChatAccount;

async function withTransportServer(server: Server, run: () => Promise<void>): Promise<void> {
  try {
    const port = await listenOnLoopback(server);
    loopback.baseUrl = `http://127.0.0.1:${port}`;
    await run();
  } finally {
    await closeServer(server);
  }
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  const closed = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  server.closeAllConnections();
  await withinDeadline(closed);
}

async function withinDeadline<T>(promise: Promise<T>, timeoutMs = 2_000): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Google Chat transport proof timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

describe("Google Chat real guarded transport", () => {
  beforeEach(() => {
    fetchWithSsrFGuardMock.mockClear();
    loopback.baseUrl = "";
    loopback.cloneResponse = false;
    loopback.rejectCancellation = false;
    loopback.releases = [];
    loopback.signal = undefined;
    loopback.onResponse = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves an authoritative 404 when its response body is truncated", async () => {
    let brokenResponse: ServerResponse | undefined;
    loopback.onResponse = () => brokenResponse?.destroy();
    const server = createServer((_request, response) => {
      brokenResponse = response;
      response.writeHead(404, {
        "Content-Type": "application/json",
        "Content-Length": "100",
      });
      response.write("{}");
    });

    await withTransportServer(server, async () => {
      const outcome = await withinDeadline(
        deleteGoogleChatMessage({ account, messageName: "spaces/AAA/messages/MISSING" }).catch(
          (error: unknown) => error,
        ),
      );
      expect(outcome).toBeInstanceOf(GoogleChatApiError);
      expect(outcome).toMatchObject({ status: 404 });
      expect(loopback.releases).toEqual([{ bodyIsNull: false, bodyUsed: true }]);
    });
  });

  it("reports the actual Google Chat thread to the message action caller", async () => {
    const { googlechatMessageActions } = await import("./message-tool-api.js");
    const requests: unknown[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push([request.method, request.url, JSON.parse(body)]);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            name: "spaces/AAA/messages/result",
            thread: { name: "spaces/AAA/threads/Observed" },
          }),
        );
      });
    });
    await withTransportServer(server, async () => {
      const result = await googlechatMessageActions.handleAction({
        channel: "googlechat",
        action: "send",
        accountId: "default",
        cfg: {
          channels: {
            googlechat: {
              enabled: true,
              serviceAccount: {
                client_email: "transport@example.test",
                private_key: "not-a-real-key",
              },
            },
          },
        },
        params: { to: "spaces/AAA", threadId: "spaces/AAA/threads/Selected", message: "a reply" },
      });
      expect(requests).toEqual([
        [
          "POST",
          "/v1/spaces/AAA/messages?messageReplyOption=REPLY_MESSAGE_OR_FAIL",
          { text: "a reply", thread: { name: "spaces/AAA/threads/Selected" } },
        ],
      ]);
      expect(result.details).toMatchObject({
        ok: true,
        messageId: "spaces/AAA/messages/result",
        threadName: "spaces/AAA/threads/Observed",
        receipt: {
          threadId: "spaces/AAA/threads/Observed",
          parts: [
            {
              platformMessageId: "spaces/AAA/messages/result",
              threadId: "spaces/AAA/threads/Observed",
            },
          ],
        },
      });
    });
  });

  it("declines a contextual Google Chat final before the durable send", async () => {
    const { withDurableGoogleChatTransport } = await import("./durable-transport.test-support.js");
    await withDurableGoogleChatTransport("googlechat-context-support", async () => {
      const { deliverInboundReplyWithMessageSendContext } =
        await import("openclaw/plugin-sdk/channel-outbound");
      const threadId = "spaces/AAA/threads/root";
      const result = await deliverInboundReplyWithMessageSendContext({
        cfg: {},
        channel: "googlechat",
        accountId: "default",
        agentId: "main",
        ctxPayload: {
          CommandAuthorized: true,
          CommandTurn: { kind: "normal", source: "message", authorized: false },
          OriginatingTo: "spaces/AAA",
        },
        info: { kind: "final" },
        payload: { text: "reply", replyToId: "spaces/AAA/messages/source" },
        to: "spaces/AAA",
        replyToId: threadId,
        threadId,
      });
      expect(result).toEqual({
        status: "unsupported",
        reason: "capability_mismatch",
        capability: "replyTo",
      });
      expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["spaces/AAA/threads/root", true],
    [undefined, false],
    ["spaces/BBB/threads/foreign", false],
    ["threads/T1", false],
  ] as const)("keeps contextual Google Chat delivery available for %s", async (thread, usable) => {
    const requests: unknown[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push([request.method, request.url, JSON.parse(body)]);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            name: "spaces/AAA/messages/result",
            thread: { name: "spaces/AAA/threads/Actual" },
          }),
        );
      });
    });
    await withTransportServer(server, async () => {
      const sent = await sendGoogleChatMessage({
        account,
        space: "spaces/AAA",
        text: "reply",
        thread,
        allowThreadFallback: true,
      });
      expect(requests).toEqual([
        [
          "POST",
          usable
            ? "/v1/spaces/AAA/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD"
            : "/v1/spaces/AAA/messages",
          { text: "reply", ...(usable ? { thread: { name: thread } } : {}) },
        ],
      ]);
      expect(sent?.threadName).toBe("spaces/AAA/threads/Actual");
    });
  });

  it("reports a missing Google Chat thread without posting to the space", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      request.resume();
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Thread not found" } }));
    });
    await withTransportServer(server, async () => {
      const onPlatformSendDispatch = vi.fn(async () => undefined);
      await expect(
        sendGoogleChatMessage({
          account,
          space: "spaces/AAA",
          text: "reply",
          thread: "spaces/AAA/threads/missing",
          onPlatformSendDispatch,
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(onPlatformSendDispatch).toHaveBeenCalledTimes(1);
      expect(requests).toEqual([
        "POST /v1/spaces/AAA/messages?messageReplyOption=REPLY_MESSAGE_OR_FAIL",
      ]);
    });
  });

  it.each([1, 2])(
    "settles a strict thread 404 on post %i without losing receipts",
    async (failAt) => {
      const threadId = "spaces/AAA/threads/missing";
      const requests: string[] = [];
      const server = createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        request.resume();
        if (requests.length === failAt) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: { message: "Thread not found" } }));
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ name: "spaces/AAA/messages/first", thread: { name: threadId } }),
        );
      });
      const { withDurableGoogleChatTransport } =
        await import("./durable-transport.test-support.js");
      await withDurableGoogleChatTransport("googlechat-missing-thread", async (send) => {
        await withTransportServer(server, async () => {
          const result = await send({
            cfg: transportConfig,
            channel: "googlechat",
            accountId: "default",
            to: "spaces/AAA",
            threadId,
            payloads: [{ text: "A".repeat(31_998) + "\n\nsecond chunk" }],
          });
          expect(requests).toEqual(
            Array.from(
              { length: failAt },
              () => "POST /v1/spaces/AAA/messages?messageReplyOption=REPLY_MESSAGE_OR_FAIL",
            ),
          );
          if (failAt === 1) {
            expect(result.status).toBe("failed");
            expect(result).not.toHaveProperty("receipt");
          } else {
            expect(result).toMatchObject({
              status: "partial_failed",
              sentBeforeError: true,
              receipt: { platformMessageIds: ["spaces/AAA/messages/first"], threadId },
            });
          }
          if (result.status !== "failed" && result.status !== "partial_failed") {
            throw new Error("Expected the missing thread to reject the post");
          }
          const errors = collectErrorGraphCandidates(result.error, (error) => [error.cause]);
          expect(errors.find((error) => error instanceof GoogleChatApiError)).toMatchObject({
            status: 404,
          });
          expect(
            errors.find((error) => error instanceof PlatformMessageNotDispatchedError),
          ).toMatchObject({ retryable: false });
        });
      });
    },
  );

  it.each([
    [404, true],
    [429, false],
    [503, false],
  ] as const)(
    "does not record status %i with fallback %s as a missing destination",
    async (status, allowThreadFallback) => {
      const server = createServer((request, response) => {
        request.resume();
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end("{}");
      });
      await withTransportServer(server, async () => {
        const outcome = await sendGoogleChatMessage({
          account,
          space: "spaces/AAA",
          text: "reply",
          thread: "spaces/AAA/threads/root",
          allowThreadFallback,
        }).catch((error: unknown) => error);
        expect(outcome).toBeInstanceOf(GoogleChatApiError);
        expect(outcome).toMatchObject({ status });
        expect(outcome).not.toHaveProperty("cause");
      });
    },
  );

  it.each(["007", "spaces/BBB/threads/other"])(
    "rejects saved Google Chat thread %s permanently before dispatch",
    async (threadId) => {
      const { withDurableGoogleChatTransport } =
        await import("./durable-transport.test-support.js");
      await withDurableGoogleChatTransport("googlechat-saved-thread", async (send) => {
        const result = await send({
          cfg: transportConfig,
          channel: "googlechat",
          accountId: "default",
          to: "spaces/AAA",
          threadId,
          replyToId: "spaces/AAA/threads/root",
          payloads: [{ text: "reply" }],
        });
        expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
        expect(result).not.toHaveProperty("receipt");
        expect(result.status).toBe("failed");
        if (result.status !== "failed") {
          throw new Error("Expected rejection of the saved thread");
        }
        const errors = collectErrorGraphCandidates(result.error, (error) => [error.cause]);
        const rejection = errors.find(
          (error) => error instanceof PlatformMessageNotDispatchedError,
        );
        expect(rejection).toMatchObject({
          message: expect.stringContaining("--thread-id"),
          retryable: false,
        });
      });
    },
  );

  it.each([undefined, "spaces/AAA/threads/root"])(
    "delivers every task-list chunk through the SDK to the selected destination (%s)",
    async (threadId) => {
      const thread = threadId ? { thread: { name: threadId } } : {};
      const expectedPath = threadId
        ? "/v1/spaces/AAA/messages?messageReplyOption=REPLY_MESSAGE_OR_FAIL"
        : "/v1/spaces/AAA/messages";
      const { withDurableGoogleChatTransport } =
        await import("./durable-transport.test-support.js");
      await withDurableGoogleChatTransport(
        "googlechat-markdown-delivery",
        async (sendDurableMessageBatch) => {
          const requests: Array<{
            method: string | undefined;
            path: string | undefined;
            body: string;
          }> = [];
          const server = createServer((request, response) => {
            let body = "";
            request.setEncoding("utf8");
            request.on("data", (chunk: string) => {
              body += chunk;
            });
            request.on("end", () => {
              requests.push({ method: request.method, path: request.url, body });
              response.writeHead(200, { "Content-Type": "application/json" });
              response.end(
                JSON.stringify(
                  request.method === "GET" && request.url === "/v1/spaces/AAA"
                    ? { name: "spaces/AAA", spaceType: "SPACE" }
                    : { name: `spaces/AAA/messages/${requests.length}`, ...thread },
                ),
              );
            });
          });

          await withTransportServer(server, async () => {
            const paragraph = "A".repeat(31_998);
            const result = await sendDurableMessageBatch({
              cfg: transportConfig,
              channel: "googlechat",
              accountId: "default",
              to: "spaces/AAA",
              threadId,
              payloads: [{ text: `**${paragraph}**\n\n- [x] done` }],
            });
            expect(result).toMatchObject({
              status: "sent",
              deliveryIntent: { queuePolicy: "required" },
              receipt: {
                platformMessageIds: ["spaces/AAA/messages/1", "spaces/AAA/messages/2"],
                ...(threadId ? { threadId } : {}),
              },
            });
            expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
              { method: "POST", path: expectedPath },
              { method: "POST", path: expectedPath },
              { method: "GET", path: "/v1/spaces/AAA" },
            ]);
            const messages: Array<{ text: string }> = requests
              .filter(({ method }) => method === "POST")
              .map(({ body }) => JSON.parse(body));
            expect(messages).toEqual([
              { text: `*${paragraph}*`, ...thread },
              { text: "\n\n[x] done", ...thread },
            ]);
            expect(messages.every(({ text }) => Buffer.byteLength(text, "utf8") <= 32_000)).toBe(
              true,
            );
          });
        },
      );
    },
  );

  it("cancels a streaming authenticated DELETE before releasing its real dispatcher", async () => {
    let socketClosed = false;
    let receivedAuthorization: string | undefined;
    let receivedPath: string | undefined;
    const server = createServer((request, response) => {
      receivedAuthorization = request.headers.authorization;
      receivedPath = request.url;
      request.socket.once("close", () => {
        socketClosed = true;
      });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write("{}");
    });

    await withTransportServer(server, async () => {
      await expect(
        withinDeadline(
          deleteGoogleChatMessage({ account, messageName: "spaces/AAA/messages/BBB" }),
        ),
      ).resolves.toBeUndefined();

      expect(receivedAuthorization).toBe(`Bearer ${proofToken}`);
      expect(receivedPath).toBe("/v1/spaces/AAA/messages/BBB");
      expect(loopback.releases).toEqual([{ bodyIsNull: false, bodyUsed: true }]);
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith(
        expect.objectContaining({
          auditContext: "googlechat.api.ok",
          init: expect.objectContaining({ method: "DELETE" }),
        }),
      );
      await vi.waitFor(() => expect(socketClosed).toBe(true), { timeout: 1_000 });
    });
  });

  it.each([
    {
      name: "releases a captured streaming response without waiting for its tee branch",
      cloneResponse: true,
      rejectCancellation: false,
      messageName: "spaces/AAA/messages/CAPTURED",
      bodyUsed: true,
    },
    {
      name: "still releases the real dispatcher when stream cancellation rejects",
      cloneResponse: false,
      rejectCancellation: true,
      messageName: "spaces/AAA/messages/CANCEL",
      bodyUsed: false,
    },
  ])("$name", async ({ cloneResponse, rejectCancellation, messageName, bodyUsed }) => {
    loopback.cloneResponse = cloneResponse;
    loopback.rejectCancellation = rejectCancellation;
    let socketClosed = false;
    const server = createServer((request, response) => {
      request.socket.once("close", () => {
        socketClosed = true;
      });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write("{}");
    });

    await withTransportServer(server, async () => {
      await expect(
        withinDeadline(deleteGoogleChatMessage({ account, messageName })),
      ).resolves.toBeUndefined();
      expect(loopback.releases).toEqual([{ bodyIsNull: false, bodyUsed }]);
      await closeServer(server);
      await vi.waitFor(() => expect(socketClosed).toBe(true), { timeout: 1_000 });
    });
  });

  it("preserves Google Chat errors without exposing the bearer token", async () => {
    let receivedAuthorization: string | undefined;
    const server = createServer((request, response) => {
      receivedAuthorization = request.headers.authorization;
      response.writeHead(403, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: "Chat permission denied" },
          reflectedHeader: `Authorization: ${receivedAuthorization}`,
        }),
      );
    });

    await withTransportServer(server, async () => {
      const outcome = await withinDeadline(
        deleteGoogleChatMessage({ account, messageName: "spaces/AAA/messages/FORBIDDEN" }).then(
          () => undefined,
          (error: unknown) => error,
        ),
      );
      expect(outcome).toBeInstanceOf(Error);
      expect(receivedAuthorization).toBe(`Bearer ${proofToken}`);
      expect((outcome as Error).message).toContain("Google Chat API 403");
      expect((outcome as Error).message).toContain("Chat permission denied");
      expect((outcome as Error).message).toContain("Authorization: Bearer");
      expect((outcome as Error).message).not.toContain(proofToken);
      expect(loopback.releases).toEqual([{ bodyIsNull: false, bodyUsed: true }]);
    });
  });

  it("aborts an authenticated in-flight DELETE and closes the real socket", async () => {
    const controller = new AbortController();
    loopback.signal = controller.signal;
    let socketClosed = false;
    let receivedAuthorization: string | undefined;
    const server = createServer((request) => {
      receivedAuthorization = request.headers.authorization;
      request.socket.once("close", () => {
        socketClosed = true;
      });
      controller.abort(new Error("Google Chat transport proof aborted"));
    });

    await withTransportServer(server, async () => {
      const outcome = await withinDeadline(
        deleteGoogleChatMessage({ account, messageName: "spaces/AAA/messages/ABORT" }).then(
          () => undefined,
          (error: unknown) => error,
        ),
      );
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/abort/i);
      expect((outcome as Error).message).not.toContain(proofToken);
      expect(receivedAuthorization).toBe(`Bearer ${proofToken}`);
      expect(loopback.releases).toEqual([]);
      await vi.waitFor(() => expect(socketClosed).toBe(true), { timeout: 1_000 });
    });
  });
});
