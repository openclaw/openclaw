// Feishu streaming card tests exercise error-path response body cancellation
// through a real guarded HTTP transport against a loopback server.
import { text as readBody } from "node:stream/consumers";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

const loopback = vi.hoisted(() => ({
  baseUrl: "",
  releases: [] as Array<{ bodyIsNull: boolean; bodyUsed: boolean }>,
  failedStage: "",
  tokenTimeouts: [] as Array<number | undefined>,
  events: [] as string[],
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: async (...args: Parameters<typeof actual.fetchWithSsrFGuard>) => {
      const [params] = args;
      if (params.auditContext === "feishu.streaming-card.token") {
        loopback.tokenTimeouts.push(params.timeoutMs);
      }
      const url = new URL(params.url);
      loopback.events.push(`request:${params.auditContext}`);
      const redirected = new URL(`${url.pathname}${url.search}`, loopback.baseUrl).toString();
      const guarded = await actual.fetchWithSsrFGuard({
        ...params,
        policy: { allowPrivateNetwork: true },
        url: redirected,
      });
      return {
        ...guarded,
        release: async () => {
          loopback.releases.push({
            bodyIsNull: guarded.response.body === null,
            bodyUsed: guarded.response.bodyUsed,
          });
          await guarded.release();
          loopback.events.push(`release:${params.auditContext}`);
        },
      };
    },
  };
});

const { createFeishuClient } = await import("./client.js");
const { withFeishuSendContext } = await import("./send-context.js");
const { FeishuStreamingSession } = await import("./streaming-card.js");

const handleRequest: Parameters<typeof withServer>[0] = (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const stage = url.pathname.includes("/auth/")
    ? "auth"
    : url.pathname.endsWith("/settings")
      ? "settings"
      : "create";
  const responses = {
    auth: { tenant_access_token: "token", expire: 3600 },
    settings: {},
    create: { data: { card_id: "card_1" } },
  };
  const errors = {
    auth: "tenant token rejected",
    settings: "settings rejected",
    create: "card create rejected",
  };
  const failed = stage === loopback.failedStage;
  res.writeHead(failed ? 500 : 200, { "content-type": "application/json" });
  res.end(
    JSON.stringify(failed ? { error: errors[stage] } : { code: 0, msg: "ok", ...responses[stage] }),
  );
};

beforeEach(() => {
  loopback.releases = [];
  loopback.failedStage = "";
  loopback.events = [];
  loopback.tokenTimeouts = [];
});

describe("feishu streaming card error-path body release", () => {
  it.each([
    ["auth", "Token request", 1],
    ["create", "Create card request", 2],
    ["settings", "Close streaming card", 3],
  ] as const)("cancels unread %s error body before release", async (stage, operation, releases) => {
    await withServer(handleRequest, async (baseUrl) => {
      loopback.baseUrl = baseUrl;
      const client = {
        im: {
          message: {
            create: async () => ({ code: 0, data: { message_id: "msg_1" } }),
          },
        },
      };
      const session = new FeishuStreamingSession((stage === "settings" ? client : {}) as never, {
        appId: `app_error_${stage}`,
        appSecret: "secret",
      });
      if (stage === "settings") {
        await session.start("chat_id", "open_id");
      }
      loopback.failedStage = stage;
      await expect(
        stage === "settings" ? session.closeWithResult() : session.start("chat_id", "open_id"),
      ).rejects.toThrow(`${operation} failed with HTTP 500`);
      expect(loopback.releases).toEqual(
        Array.from({ length: releases }, () => ({ bodyIsNull: false, bodyUsed: true })),
      );
    });
  });
});

it.each([
  { code: 99991663, exchanges: 2, attempts: 2 },
  { code: 99991664, exchanges: 1, attempts: 1 },
  { code: "99991663", exchanges: 1, attempts: 1 },
])("releases rejected CardKit responses and bounds retries for $code", async (scenario) => {
  let exchanges = 0;
  const bearers: Array<string | undefined> = [];
  await withServer(
    (request, response) => {
      const auth = request.url?.includes("/auth/");
      if (!auth) {
        bearers.push(request.headers.authorization);
      }
      response.writeHead(auth ? 200 : 400, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          auth
            ? { code: 0, tenant_access_token: `card-${++exchanges}`, expire: 7200 }
            : { code: scenario.code, msg: "refused" },
        ),
      );
    },
    async (baseUrl) => {
      loopback.baseUrl = baseUrl;
      const session = new FeishuStreamingSession({} as never, {
        appId: "cli_card_reject",
        appSecret: "fixture",
      });
      await expect(session.start("oc_fixture")).rejects.toThrow(/refused|HTTP 400/);
      expect(bearers).toEqual(
        Array.from({ length: scenario.attempts }, (_, i) => `Bearer card-${i + 1}`),
      );
      expect(exchanges).toBe(scenario.exchanges);
      const lifecycle = [
        "request:feishu.streaming-card.token",
        "release:feishu.streaming-card.token",
        "request:feishu.streaming-card.create",
        "release:feishu.streaming-card.create",
      ];
      expect(loopback.events).toEqual(
        Array.from({ length: scenario.exchanges }, () => lifecycle).flat(),
      );
      expect(loopback.releases.every(({ bodyUsed }) => bodyUsed)).toBe(true);
    },
  );
});

it.each([false, true])(
  "handles a rejected streaming card delete (cancel during refresh: %s)",
  async (cancel) => {
    const controller = new AbortController();
    let exchanges = 0;
    const deletes: Array<string | undefined> = [];
    const accepted: string[] = [];
    await withServer(
      (request, response) => {
        void (async () => {
          await readBody(request);
          const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
          const success = (payload: unknown) => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(payload));
          };
          if (path.endsWith("/tenant_access_token/internal")) {
            if (++exchanges === 3 && cancel) {
              controller.abort();
            }
            return success({ code: 0, tenant_access_token: `tenant-${exchanges}`, expire: 7200 });
          }
          if (path.endsWith("/cardkit/v1/cards")) {
            accepted.push("create");
            return success({ code: 0, data: { card_id: "card_fixture" } });
          }
          if (path.endsWith("/im/v1/messages")) {
            accepted.push("send");
            return success({ code: 0, data: { message_id: "om_card_fixture" } });
          }
          if (path.includes("/cardkit/v1/cards/card_fixture/")) {
            accepted.push(path.slice(path.lastIndexOf("/") + 1));
            return success({ code: 0 });
          }
          if (request.method === "DELETE" && path.endsWith("/im/v1/messages/om_card_fixture")) {
            deletes.push(request.headers.authorization);
            if (deletes.length === 1) {
              return success({ code: 99991663, msg: "invalid token" });
            }
            accepted.push("delete");
            return success({ code: 0 });
          }
          response.writeHead(404).end();
        })().catch(() => {
          response.writeHead(500).end();
        });
      },
      async (domain) => {
        loopback.baseUrl = domain;
        const creds = { appId: "cli_discard", appSecret: "fixture", domain };
        const session = new FeishuStreamingSession(createFeishuClient(creds), creds);
        await session.start("oc_fixture");
        await session.update("Already visible answer");
        const result = withFeishuSendContext({ signal: controller.signal }, () =>
          session.discard(),
        );
        if (cancel) {
          await expect(result).rejects.toMatchObject({
            code: "CHANNEL_PARTIAL_DELIVERY",
            deliveryResult: {
              visibleReplySent: true,
              content: "Already visible answer",
              messageIds: ["om_card_fixture"],
            },
          });
          expect(accepted).toEqual(["create", "send", "content"]);
          expect(deletes).toEqual(["Bearer tenant-2"]);
        } else {
          await expect(result).resolves.toEqual({ visibleReplySent: false });
          expect(accepted).toEqual(["create", "send", "content", "delete"]);
          expect(deletes).toEqual(["Bearer tenant-2", "Bearer tenant-3"]);
        }
        expect(session.isActive()).toBe(false);
        expect(exchanges).toBe(3);
      },
    );
  },
);

it.each(["overlap", "late"])(
  "shares a CardKit refresh after timeout-only SDK client replacement (%s rejection)",
  async (timing) => {
    const bothRejected = createDeferred();
    const replayAccepted = createDeferred();
    const attempts = new Map<string, string[]>();
    const accepted: string[] = [];
    let stale = 0;
    let creates = 0;
    let refreshing = false;
    let refreshes = 0;
    const sdkBearers: Array<string | undefined> = [];

    await withServer(
      (req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url?.endsWith("/tenant_access_token/internal")) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: "sdk-only", expire: 7200 }));
        } else {
          sdkBearers.push(req.headers.authorization);
          res.end(JSON.stringify({ code: 0, data: { message_id: "om_started" } }));
        }
      },
      async (domain) => {
        await withServer(
          (req, res) => {
            void (async () => {
              const body = await readBody(req);
              const path = req.url ?? "";
              res.setHeader("content-type", "application/json");
              if (path.endsWith("/tenant_access_token/internal")) {
                const token = refreshing ? `card-fresh-${++refreshes}` : "card-current";
                res.end(JSON.stringify({ code: 0, tenant_access_token: token, expire: 7200 }));
              } else if (path.endsWith("/cards")) {
                res.end(JSON.stringify({ code: 0, data: { card_id: `card_${++creates}` } }));
              } else {
                const previous = attempts.get(path) ?? [];
                attempts.set(path, [...previous, body]);
                if (req.headers.authorization === "Bearer card-current") {
                  if (++stale === 2) {
                    bothRejected.resolve();
                  }
                  await bothRejected.promise;
                  if (timing === "late" && path.includes("/card_1/")) {
                    await replayAccepted.promise;
                  }
                  res.end(JSON.stringify({ code: 99991663, msg: "rejected" }));
                } else {
                  accepted.push(req.headers.authorization ?? "");
                  replayAccepted.resolve();
                  res.end(JSON.stringify({ code: 0 }));
                }
              }
            })().catch(() => res.destroy());
          },
          async (cardDomain) => {
            loopback.baseUrl = cardDomain;
            const creds = { accountId: "churn", appId: "cli_churn", appSecret: "fixture", domain };
            const original = { ...creds, httpTimeoutMs: 10_000 };
            const replacement = { ...creds, httpTimeoutMs: 30_000 };
            const client = createFeishuClient(original);
            const first = new FeishuStreamingSession(client, original);
            await first.start("oc_fixture");
            const next = createFeishuClient(replacement);
            expect(next).not.toBe(client);
            const second = new FeishuStreamingSession(next, replacement);
            await second.start("oc_fixture");
            refreshing = true;
            await Promise.all([first.update("first update"), second.update("second update")]);
          },
        );
      },
    );

    expect(stale).toBe(2);
    expect(accepted).toHaveLength(2);
    expect(refreshes).toBe(1);
    expect(accepted).toEqual(["Bearer card-fresh-1", "Bearer card-fresh-1"]);
    expect(sdkBearers).toEqual(["Bearer sdk-only", "Bearer sdk-only"]);
    expect(attempts.size).toBe(2);
    for (const bodies of attempts.values()) {
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toBe(bodies[0]);
    }
    if (timing === "late") {
      expect(loopback.tokenTimeouts).toEqual([10_000, 30_000]);
    }
  },
);

it.each([
  { accountId: "other" },
  { appSecret: "rotated-fixture" },
  { domain: "https://other.example.test" },
])("isolates CardKit token ownership when credentials or account change: %j", async (change) => {
  const creates: Array<string | undefined> = [];
  let exchanges = 0;
  await withServer(
    (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url?.includes("/auth/")) {
        res.end(
          JSON.stringify({ code: 0, tenant_access_token: `scope-${++exchanges}`, expire: 7200 }),
        );
      } else {
        creates.push(req.headers.authorization);
        res.end(JSON.stringify({ code: 1234, msg: "fixture stopped before SDK send" }));
      }
    },
    async (domain) => {
      loopback.baseUrl = domain;
      const creds = { accountId: "isolated", appId: "cli_isolated", appSecret: "fixture", domain };
      const first = new FeishuStreamingSession(createFeishuClient(creds), creds);
      const next = { ...creds, ...change };
      const other = new FeishuStreamingSession(createFeishuClient(next), next);
      for (const session of [first, other, first]) {
        await expect(session.start("oc_fixture")).rejects.toThrow(
          "fixture stopped before SDK send",
        );
      }
    },
  );
  expect(creates).toEqual(["Bearer scope-1", "Bearer scope-2", "Bearer scope-1"]);
  expect(exchanges).toBe(2);
});
