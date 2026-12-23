import { text as readBody } from "node:stream/consumers";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

const loopback = vi.hoisted(() => ({
  baseUrl: "",
  releases: [] as Array<{ bodyIsNull: boolean; bodyUsed: boolean }>,
  failedStage: "",
  events: [] as string[],
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: async (...args: Parameters<typeof actual.fetchWithSsrFGuard>) => {
      const [params] = args;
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

it("discards an accepted streaming card after the SDK delete's cached tenant bearer is rejected", async () => {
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
          return success({ code: 0, tenant_access_token: `tenant-${++exchanges}`, expire: 7200 });
        }
        if (path.endsWith("/cardkit/v1/cards")) {
          accepted.push("create");
          return success({ code: 0, data: { card_id: "card_fixture" } });
        }
        if (path.endsWith("/im/v1/messages")) {
          accepted.push("send");
          return success({ code: 0, data: { message_id: "om_card_fixture" } });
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
      await expect(session.discard()).resolves.toEqual({ visibleReplySent: false });
      expect(accepted).toEqual(["create", "send", "delete"]);
      expect(deletes).toEqual(["Bearer tenant-2", "Bearer tenant-3"]);
      expect(exchanges).toBe(3);
    },
  );
});
