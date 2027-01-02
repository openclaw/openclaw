import { createServer, type Server, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import type { ResolvedGoogleChatAccount } from "./accounts.js";
import {
  deleteGoogleChatMessage,
  GoogleChatApiError,
  sendGoogleChatMessage,
  uploadGoogleChatAttachment,
} from "./api.js";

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

  it("uploads raw attachment bytes and sends a message referencing the returned token", async () => {
    let captured = Buffer.alloc(0);
    let contentType = "";
    let messageBody: unknown;
    const bytes = Buffer.from([0, 1, 2, 255, 13, 10]);
    const server = createServer((request, response) => {
      const isUpload = request.url?.startsWith("/upload/");
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        response.writeHead(200, { "Content-Type": "application/json" });
        if (isUpload) {
          captured = Buffer.concat(chunks);
          contentType = request.headers["content-type"] ?? "";
          response.end(
            JSON.stringify({ attachmentDataRef: { attachmentUploadToken: "upload-token" } }),
          );
        } else {
          messageBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          response.end(JSON.stringify({ name: "spaces/AAA/messages/file" }));
        }
      });
    });
    const handoff = vi.fn();
    await withTransportServer(server, async () => {
      const attachment = await uploadGoogleChatAttachment({
        account,
        space: "spaces/AAA",
        fileName: "proof.bin",
        contentType: "application/octet-stream",
        buffer: bytes,
        assertDirectAdapterHandoff: handoff,
      });
      const onPlatformSendDispatch = vi.fn(async () => {});
      await expect(
        sendGoogleChatMessage({
          account,
          space: "spaces/AAA",
          thread: "spaces/AAA/threads/thread",
          attachments: [attachment],
          onPlatformSendDispatch,
        }),
      ).resolves.toMatchObject({ messageName: "spaces/AAA/messages/file" });
      expect(onPlatformSendDispatch).toHaveBeenCalledTimes(1);
      expect(messageBody).toEqual({
        attachment: [{ attachmentDataRef: { attachmentUploadToken: "upload-token" } }],
        thread: { name: "spaces/AAA/threads/thread" },
      });
      expect(contentType).toMatch(/^multipart\/related; boundary=/);
      expect(captured.toString("utf8")).toContain('{"filename":"proof.bin"}');
      expect(captured.includes(bytes)).toBe(true);
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith(
        expect.objectContaining({
          auditContext: "googlechat.api.upload",
          url: "https://chat.googleapis.com/upload/v1/spaces/AAA/attachments:upload?uploadType=multipart",
        }),
      );
      expect(handoff).toHaveBeenCalled();
    });
  });

  it("delivers task-list fallback at the default chunk limit through the SDK", async () => {
    const { withDurableGoogleChatTransport } = await import("./durable-transport.test-support.js");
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
                  : { name: `spaces/AAA/messages/${requests.length}` },
              ),
            );
          });
        });

        await withTransportServer(server, async () => {
          const paragraph = "A".repeat(31_998);
          const result = await sendDurableMessageBatch({
            cfg: {
              channels: {
                googlechat: {
                  serviceAccount: {
                    client_email: "transport@example.test",
                    private_key: "not-a-real-key",
                  },
                },
              },
            },
            channel: "googlechat",
            accountId: "default",
            to: "spaces/AAA",
            payloads: [{ text: `**${paragraph}**\n\n- [x] done` }],
          });
          expect(result).toMatchObject({
            status: "sent",
            deliveryIntent: { queuePolicy: "required" },
            receipt: {
              platformMessageIds: ["spaces/AAA/messages/1", "spaces/AAA/messages/2"],
            },
          });
          expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([
            { method: "POST", path: "/v1/spaces/AAA/messages" },
            { method: "POST", path: "/v1/spaces/AAA/messages" },
            { method: "GET", path: "/v1/spaces/AAA" },
          ]);
          const messages: Array<{ text: string }> = requests
            .filter(({ method }) => method === "POST")
            .map(({ body }) => JSON.parse(body));
          expect(messages).toEqual([{ text: `*${paragraph}*` }, { text: "\n\n[x] done" }]);
          expect(messages.every(({ text }) => Buffer.byteLength(text, "utf8") <= 32_000)).toBe(
            true,
          );
        });
      },
    );
  });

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
