import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { GrammyError, HttpError } from "grammy";
import { acquireTestPortBlock } from "openclaw/plugin-sdk/test-env";
import { Agent, type Dispatcher } from "undici";
import { afterEach, expect, it, vi } from "vitest";
import { createTelegramTransport } from "./fetch-transport.js";
import { createTelegramNonIdempotentRequestWithDiag } from "./send-context.js";
import { resetTelegramClientOptionsCacheForTests, sendMessageTelegram } from "./send.js";

const logs = vi.hoisted(() => ({ apiError: vi.fn() }));
vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "telegram/api" ? { ...logger, error: logs.apiError } : logger;
    },
  };
});
const readLog = (index: number) => {
  const message = String(logs.apiError.mock.calls[index]?.[0]);
  const json = message.slice(message.indexOf(" transport=") + " transport=".length);
  return JSON.parse(json);
};
const useDirectLoopback = () => {
  for (const key of [
    "ALL_PROXY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "OPENCLAW_PROXY_URL",
    "OPENCLAW_PROXY_ACTIVE",
    "OPENCLAW_DEBUG_PROXY_URL",
    "OPENCLAW_DEBUG_PROXY_ENABLED",
    "OPENCLAW_DIAGNOSTICS",
  ]) {
    vi.stubEnv(key, "");
    vi.stubEnv(key.toLowerCase(), "");
  }
  vi.stubEnv("NO_PROXY", "127.0.0.1,localhost,::1");
  vi.stubEnv("no_proxy", "127.0.0.1,localhost,::1");
};
afterEach(() => {
  resetTelegramClientOptionsCacheForTests();
  vi.unstubAllEnvs();
  logs.apiError.mockClear();
});

it("keeps unobserved media errors bounded and private without changing error identity", async () => {
  const secret = "SYNTHETIC_PRIVATE_CAPTION_FILE_URL_TOKEN_ID";
  const error = Object.assign(new TypeError(secret), {
    code: secret,
    syscall: secret,
    name: secret,
    url: secret,
    body: secret,
    cause: Object.assign(new Error(secret), { code: "ECONNRESET", syscall: "read" }),
    errors: [Object.assign(new TypeError(secret), { code: "ECONNREFUSED", syscall: "connect" })],
  });
  error.errors.push(
    error,
    ...Array.from({ length: 1_000 }, () =>
      Object.assign(new TypeError(secret), { code: secret, syscall: secret }),
    ),
  );
  const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
  for (const operation of ["sendDocument", "sendDocument-legacy-reply"]) {
    await expect(request(() => Promise.reject(error), operation)).rejects.toBe(error);
  }
  expect(logs.apiError).toHaveBeenCalledTimes(2);
  expect(readLog(1)).toEqual(readLog(0));
  expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain(secret);
  expect(readLog(0)).toEqual({
    apiAttempts: 1,
    observedTransportAttempts: 0,
    transport: [],
    codes: ["ECONNRESET", "ECONNREFUSED"],
    errorKinds: ["Error", "TypeError"],
    syscalls: ["read", "connect"],
  });
  expect(JSON.stringify(readLog(0)).length).toBeLessThan(2048);
});

it("isolates interleaved media requests and does not replay an accepted truncated response", async () => {
  const claim = await acquireTestPortBlock({ offsets: [0] });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "telegram-diagnostic-isolation-"));
  const media = path.join(dir, "synthetic.txt");
  await fs.writeFile(media, "synthetic diagnostic isolation fixture");
  let releaseFirst!: () => void;
  let firstArrived!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    firstArrived = resolve;
  });
  let accepted = 0;
  let unexpected = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (
        !request.url?.endsWith("/sendDocument") ||
        !request.headers["content-type"]?.includes("multipart/form-data")
      ) {
        unexpected++;
      }
      accepted++;
      if (accepted === 1) {
        response.writeHead(200, { "content-type": "application/json" });
        response.flushHeaders();
        firstArrived();
        void held.then(() => response.end('{"ok":true,"result":'));
      } else {
        response.writeHead(418, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ok: false,
            error_code: 418,
            description: "SYNTHETIC_PRIVATE_SERVER_RESPONSE",
          }),
        );
      }
    });
  });
  let first: Promise<unknown> | undefined;
  try {
    for (const key of [
      "ALL_PROXY",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "OPENCLAW_PROXY_URL",
      "OPENCLAW_PROXY_ACTIVE",
      "OPENCLAW_DEBUG_PROXY_URL",
      "OPENCLAW_DEBUG_PROXY_ENABLED",
      "OPENCLAW_DIAGNOSTICS",
    ]) {
      vi.stubEnv(key, "");
      vi.stubEnv(key.toLowerCase(), "");
    }
    vi.stubEnv("NO_PROXY", "127.0.0.1,localhost,::1");
    vi.stubEnv("no_proxy", "127.0.0.1,localhost,::1");
    server.listen(claim.port, "127.0.0.1");
    await once(server, "listening");
    const cfg = {
      channels: {
        telegram: {
          botToken: "123456:synthetic-isolation-token",
          apiRoot: `http://127.0.0.1:${claim.port}`,
        },
      },
    };
    const send = (target: string) =>
      sendMessageTelegram(target, "", {
        cfg,
        mediaUrl: media,
        mediaLocalRoots: [dir],
        forceDocument: true,
      }).then(
        () => "success",
        () => "failure",
      );
    first = send("123");
    await arrived;
    expect(await send("124")).toBe("failure");
    expect(logs.apiError).toHaveBeenCalledTimes(1);
    expect(readLog(0)).toMatchObject({
      apiAttempts: 1,
      observedTransportAttempts: 1,
      transport: [
        { mode: "direct", phase: "response_headers", requestStarted: true, httpStatus: 418 },
      ],
    });
    releaseFirst();
    expect(await first).toBe("failure");
    expect(logs.apiError).toHaveBeenCalledTimes(2);
    expect(readLog(1)).toMatchObject({
      apiAttempts: 1,
      observedTransportAttempts: 1,
      transport: [
        { mode: "direct", phase: "response_headers", requestStarted: true, httpStatus: 200 },
      ],
    });
    expect(accepted).toBe(2);
    expect(unexpected).toBe(0);
    for (const message of logs.apiError.mock.calls.flat()) {
      expect(String(message)).not.toContain("synthetic");
      expect(String(message)).not.toContain("SYNTHETIC_PRIVATE");
      expect(String(message)).not.toContain("127.0.0.1");
      expect(String(message)).not.toContain(media);
    }
    console.log(
      "SC911_CONTROLS",
      JSON.stringify({ accepted, unexpected, observations: [readLog(0), readLog(1)] }),
    );
  } finally {
    releaseFirst();
    await first;
    resetTelegramClientOptionsCacheForTests();
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await claim.release();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("preserves dispatch-only caller identity and callbacks inside media diagnostics", async () => {
  const claim = await acquireTestPortBlock({ offsets: [0] });
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });
  });
  const agent = new Agent();
  const transport = createTelegramTransport();
  let dispatches = 0;
  const caller: Pick<Dispatcher, "dispatch"> = {
    dispatch(options, handler) {
      expect(this).toBe(caller);
      dispatches++;
      return agent.dispatch(options, handler);
    },
  };
  const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
  const original = new Error("SYNTHETIC_PRIVATE_CALLER_FAILURE");
  try {
    server.listen(claim.port, "127.0.0.1");
    await once(server, "listening");
    const input = `http://127.0.0.1:${claim.port}/sendDocument`;
    await request(async () => {
      const init: RequestInit & { dispatcher: unknown } = { dispatcher: caller };
      const response = await transport.fetch(input, init);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(init.dispatcher).toBe(caller);
      throw original;
    }, "sendDocument").catch((error: unknown) => {
      expect(error).toBe(original);
    });
    expect(dispatches).toBe(1);
    expect(logs.apiError).toHaveBeenCalledTimes(1);
    expect(readLog(0)).toMatchObject({
      apiAttempts: 1,
      observedTransportAttempts: 0,
      transport: [],
    });
    expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain(original.message);
  } finally {
    await transport.close();
    await agent.close();
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await claim.release();
  }
});

it("preserves opaque caller dispatch failures inside media diagnostics", async () => {
  const original = new Error("SYNTHETIC_PRIVATE_DISPATCH_FAILURE");
  const caller = {
    dispatch: vi.fn(function (this: unknown) {
      expect(this).toBe(caller);
      throw original;
    }),
  };
  const transport = createTelegramTransport();
  const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
  try {
    const init: RequestInit & { dispatcher: unknown } = { dispatcher: caller };
    let caught: unknown;
    await request(
      () => transport.fetch("http://127.0.0.1/sendDocument", init),
      "sendDocument",
    ).catch((error: unknown) => {
      caught = error;
    });
    expect(caught).toBeInstanceOf(TypeError);
    expect(caught).toHaveProperty("cause", original);
    expect(init.dispatcher).toBe(caller);
    expect(caller.dispatch).toHaveBeenCalledTimes(2);
    expect(logs.apiError).toHaveBeenCalledTimes(1);
    expect(readLog(0)).toMatchObject({
      apiAttempts: 1,
      observedTransportAttempts: 0,
      transport: [],
    });
    expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain(original.message);
  } finally {
    await transport.close();
  }
});

it("retains an earlier 502 when the final managed dispatch never starts", async () => {
  useDirectLoopback();
  const claim = await acquireTestPortBlock({ offsets: [0] });
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(502, { "content-type": "text/plain" });
      response.end("SYNTHETIC_PRIVATE_502_BODY");
    });
  });
  const transport = createTelegramTransport();
  const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
  try {
    server.listen(claim.port, "127.0.0.1");
    await once(server, "listening");
    const input = `http://127.0.0.1:${claim.port}/sendDocument`;
    await expect(
      request(async () => {
        const first = await transport.fetch(input);
        expect(first.status).toBe(502);
        await first.text();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
        return await transport.fetch(input);
      }, "sendDocument"),
    ).rejects.toBeInstanceOf(TypeError);
    expect(logs.apiError).toHaveBeenCalledTimes(1);
    const log = readLog(0);
    expect(log.apiAttempts).toBe(1);
    expect(log.transport).toEqual(expect.any(Array));
    expect(log.observedTransportAttempts).toBeGreaterThanOrEqual(2);
    expect(log.transport).toHaveLength(log.observedTransportAttempts);
    expect(log.transport[0]).toEqual({
      mode: "direct",
      phase: "response_headers",
      requestStarted: true,
      httpStatus: 502,
    });
    for (const attempt of log.transport.slice(1)) {
      expect(attempt).toMatchObject({
        phase: "before_request",
        requestStarted: false,
        httpStatus: null,
      });
    }
    expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain("SYNTHETIC_PRIVATE");
    expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain(input);
    console.log("SC911_HISTORY", JSON.stringify(log));
  } finally {
    await transport.close();
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await claim.release();
  }
});

it("bounds history to the last twelve dispatches while preserving total counts and privacy", async () => {
  useDirectLoopback();
  const claim = await acquireTestPortBlock({ offsets: [0] });
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(requests++ < 3 ? 400 : 418, { "content-type": "text/plain" });
      response.end("SYNTHETIC_PRIVATE_HISTORY_BODY");
    });
  });
  const transport = createTelegramTransport();
  const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
  const original = new Error("SYNTHETIC_PRIVATE_HISTORY_ERROR");
  try {
    server.listen(claim.port, "127.0.0.1");
    await once(server, "listening");
    const input = `http://127.0.0.1:${claim.port}/sendDocument`;
    await expect(
      request(async () => {
        for (let index = 0; index < 15; index++) {
          const response = await transport.fetch(input);
          expect(response.status).toBe(index < 3 ? 400 : 418);
          await response.text();
        }
        throw original;
      }, "sendDocument"),
    ).rejects.toBe(original);
    expect(requests).toBe(15);
    expect(logs.apiError).toHaveBeenCalledTimes(1);
    const log = readLog(0);
    expect(log.apiAttempts).toBe(1);
    expect(log.transport).toEqual(expect.any(Array));
    expect(log.observedTransportAttempts).toBe(15);
    expect(log.transport).toEqual(
      Array.from({ length: 12 }, () => ({
        mode: "direct",
        phase: "response_headers",
        requestStarted: true,
        httpStatus: 418,
      })),
    );
    expect(JSON.stringify(log).length).toBeLessThan(4096);
    expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain("SYNTHETIC_PRIVATE");
    expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain(input);
    console.log("SC911_HISTORY_BOUND", JSON.stringify(log));
  } finally {
    await transport.close();
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await claim.release();
  }
});

it("does not add media history to non-media failures or change their identity", async () => {
  const original = new Error("non-media diagnostic control");
  const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
  await expect(request(() => Promise.reject(original), "sendMessage")).rejects.toBe(original);
  expect(logs.apiError).toHaveBeenCalledTimes(1);
  expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain('"transport":[');
  expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain('"apiAttempts":');
});

it.each([
  [400, "Bad Request: chat not found", "chat not found"],
  [403, "Forbidden: bot was blocked by the user", "bot was blocked by the user"],
] as const)(
  "preserves a fixed Telegram refusal for media (%s)",
  async (code, description, reason) => {
    const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
    const error = new GrammyError(
      "sendDocument",
      { ok: false, error_code: code, description },
      "sendDocument",
      { chat_id: "SYNTHETIC_PRIVATE_ID" },
    );
    for (const operation of ["sendDocument", "sendDocument-legacy-reply"]) {
      const call = request(() => Promise.reject(error), operation);
      if (code === 400) {
        await expect(call).rejects.toMatchObject({ cause: error });
      } else {
        await expect(call).rejects.toBe(error);
      }
    }
    expect(logs.apiError).toHaveBeenCalledTimes(2);
    for (const [line] of logs.apiError.mock.calls) {
      expect(line).toContain(`request failed (Telegram: ${reason}) transport=`);
      expect(line).not.toContain("SYNTHETIC_PRIVATE_ID");
    }
    expect(readLog(0)).toMatchObject({ apiAttempts: 1, errorKinds: ["GrammyError"] });
  },
);

it.each(["EPROTO", "ERR_TLS_CERT_ALTNAME_INVALID"])(
  "retains known transport code %s through media wrapper",
  async (code) => {
    const error = new HttpError(
      "SYNTHETIC_PRIVATE_OUTER",
      Object.assign(new Error("SYNTHETIC_PRIVATE_NESTED"), { code }),
    );
    const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
    await expect(request(() => Promise.reject(error), "sendDocument")).rejects.toBe(error);
    expect(logs.apiError).toHaveBeenCalledTimes(1);
    expect(readLog(0)).toMatchObject({ apiAttempts: 1, codes: [code] });
    expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain("SYNTHETIC_PRIVATE");
  },
);

it.each([
  [403, "Forbidden: bot was blocked by the user SYNTHETIC_PRIVATE_RESPONSE"],
  [400, "Forbidden: bot was blocked by the user"],
  [400, "Bad Request: chat not found\nSYNTHETIC_PRIVATE_RESPONSE"],
  [400, "SYNTHETIC_PRIVATE_RESPONSE".repeat(1_000)],
] as const)(
  "does not echo unrecognized Telegram refusal text (%s, %#)",
  async (code, description) => {
    const error = new GrammyError(
      "SYNTHETIC_PRIVATE_OUTER",
      { ok: false, error_code: code, description },
      "sendDocument",
      {},
    );
    const request = createTelegramNonIdempotentRequestWithDiag({ cfg: {}, retry: { attempts: 1 } });
    await expect(request(() => Promise.reject(error), "sendDocument")).rejects.toBe(error);
    expect(logs.apiError).toHaveBeenCalledTimes(1);
    const line = String(logs.apiError.mock.calls[0]?.[0]);
    expect(line).toContain("request failed transport=");
    expect(line).not.toContain("SYNTHETIC_PRIVATE");
    expect(line).not.toContain("bot was blocked");
    expect(line.length).toBeLessThan(1024);
  },
);

it.each([
  [400, "Bad Request: chat not found", "chat not found"],
  [403, "Forbidden: bot was blocked by the user", "bot was blocked by the user"],
] as const)(
  "logs actionable refusal from real grammY media send (%s)",
  async (code, description, reason) => {
    useDirectLoopback();
    const claim = await acquireTestPortBlock({ offsets: [0] });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "telegram-refusal-"));
    const media = path.join(dir, "synthetic.txt");
    await fs.writeFile(media, "synthetic refusal fixture");
    let requests = 0;
    const server = createServer((request, response) => {
      requests++;
      request.resume();
      request.on("end", () => {
        response.writeHead(code, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, error_code: code, description }));
      });
    });
    try {
      server.listen(claim.port, "127.0.0.1");
      await once(server, "listening");
      await expect(
        sendMessageTelegram("0", "", {
          cfg: {
            channels: {
              telegram: {
                botToken: "123456:synthetic-refusal-token",
                apiRoot: `http://127.0.0.1:${claim.port}`,
              },
            },
          },
          mediaUrl: media,
          mediaLocalRoots: [dir],
          forceDocument: true,
        }),
      ).rejects.toThrow();
      expect(requests).toBe(1);
      expect(logs.apiError).toHaveBeenCalledTimes(1);
      expect(String(logs.apiError.mock.calls[0]?.[0])).toContain(
        `request failed (Telegram: ${reason}) transport=`,
      );
      expect(readLog(0)).toMatchObject({
        apiAttempts: 1,
        observedTransportAttempts: 1,
        transport: [
          { mode: "direct", phase: "response_headers", requestStarted: true, httpStatus: code },
        ],
        errorKinds: ["GrammyError"],
      });
      expect(String(logs.apiError.mock.calls[0]?.[0])).not.toContain("synthetic");
    } finally {
      resetTelegramClientOptionsCacheForTests();
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
      await claim.release();
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);
