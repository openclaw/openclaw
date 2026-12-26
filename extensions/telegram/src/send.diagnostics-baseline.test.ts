import diagnosticsChannel from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { Api } from "grammy";
import { acquireTestPortBlock } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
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

afterEach(() => {
  resetTelegramClientOptionsCacheForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  logs.apiError.mockClear();
});

it.each(["prestart", "truncated-json"] as const)(
  "logs request phase and attempt counts for a document: %s",
  async (kind) => {
    const claim = await acquireTestPortBlock({ offsets: [0] });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "telegram-diagnostics-baseline-"));
    const media = path.join(dir, "synthetic.txt");
    await fs.writeFile(media, "synthetic diagnostics fixture");
    const counters = {
      apiAttempts: 0,
      requestsCreated: 0,
      connects: 0,
      bodiesSent: 0,
      headers: 0,
      status: 0,
      acceptedUploads: 0,
      unexpectedRequests: 0,
      nonLoopbackRequests: 0,
    };
    const api = vi.spyOn(Api.prototype, "sendDocument");
    const channels = [
      [
        "undici:request:create",
        (event: unknown) => {
          counters.requestsCreated++;
          const value = event as { request: { origin: string } };
          if (new URL(value.request.origin).hostname !== "127.0.0.1") {
            counters.nonLoopbackRequests++;
          }
        },
      ],
      [
        "undici:client:beforeConnect",
        () => {
          counters.connects++;
        },
      ],
      [
        "undici:request:bodySent",
        () => {
          counters.bodiesSent++;
        },
      ],
      [
        "undici:request:headers",
        (event: unknown) => {
          const value = event as { response: { statusCode: number } };
          counters.headers++;
          counters.status = value.response.statusCode;
        },
      ],
    ] as const;
    for (const [name, listener] of channels) {
      diagnosticsChannel.subscribe(name, listener);
    }
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        if (
          request.url?.endsWith("/sendDocument") &&
          request.headers["content-type"]?.includes("multipart/form-data")
        ) {
          counters.acceptedUploads++;
        } else {
          counters.unexpectedRequests++;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"ok":true,"result":');
      });
    });
    try {
      if (kind === "truncated-json") {
        server.listen(claim.port, "127.0.0.1");
        await once(server, "listening");
      }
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
      const cfg = {
        channels: {
          telegram: {
            botToken: "123456:synthetic-diagnostics-fixture",
            apiRoot: `http://127.0.0.1:${claim.port}`,
          },
        },
      };
      const outcome = await sendMessageTelegram("123", "", {
        cfg,
        mediaUrl: media,
        mediaLocalRoots: [dir],
        forceDocument: true,
      }).then(
        () => "success",
        () => "failure",
      );
      counters.apiAttempts = api.mock.calls.length;
      const messages = logs.apiError.mock.calls.map(([message]) => String(message));
      const diagnostic = messages.find(
        (message) => message.includes("sendDocument") && message.includes("failed"),
      );
      console.log("SC911_BASELINE", JSON.stringify({ kind, outcome, counters, diagnostic }));
      expect(outcome).toBe("failure");
      expect(counters.unexpectedRequests).toBe(0);
      expect(counters.nonLoopbackRequests).toBe(0);
      expect(counters.apiAttempts).toBeGreaterThan(0);
      expect(counters.requestsCreated).toBeGreaterThan(0);
      expect(diagnostic).toBeDefined();
      if (kind === "prestart") {
        expect(counters.connects).toBeGreaterThan(0);
        expect(counters.acceptedUploads).toBe(0);
        expect(counters.headers).toBe(0);
        expect(counters.bodiesSent).toBe(0);
      } else {
        expect(counters.acceptedUploads).toBe(1);
        expect(counters.headers).toBe(1);
        expect(counters.status).toBe(200);
      }
      expect(diagnostic).not.toContain("synthetic");
      expect(diagnostic).not.toContain("127.0.0.1");
      expect(diagnostic).not.toContain(media);
      expect.soft(diagnostic).toMatch(/"transport":\[/);
      expect.soft(diagnostic).toMatch(/"observedTransportAttempts":/);
      if (diagnostic) {
        const details = JSON.parse(diagnostic.slice(diagnostic.indexOf(" transport=") + 11));
        expect.soft(details.apiAttempts).toBe(counters.apiAttempts);
        expect.soft(details.observedTransportAttempts).toBe(counters.requestsCreated);
        if (Array.isArray(details.transport)) {
          expect(details.transport).toHaveLength(Math.min(12, counters.requestsCreated));
          for (const attempt of details.transport) {
            expect(attempt).toEqual({
              mode: "direct",
              phase: kind === "prestart" ? "before_request" : "response_headers",
              requestStarted: kind !== "prestart",
              httpStatus: kind === "prestart" ? null : 200,
            });
          }
        }
      }
    } finally {
      for (const [name, listener] of channels) {
        diagnosticsChannel.unsubscribe(name, listener);
      }
      resetTelegramClientOptionsCacheForTests();
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await claim.release();
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);
