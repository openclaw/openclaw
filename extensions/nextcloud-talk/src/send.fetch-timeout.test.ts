import { expectDefined } from "@openclaw/normalization-core";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { resolveNextcloudTalkAccount } from "./accounts.js";
import { probeNextcloudTalkBotResponseFeature } from "./bot-preflight.js";
import * as guardedResponse from "./guarded-response.js";
import { sendMessageNextcloudTalk, sendReactionNextcloudTalk } from "./send.js";
import type { CoreConfig } from "./types.js";

const REQUEST_TIMEOUT_MS = 30_000;
const BOT_PATH = "/ocs/v2.php/apps/spreed/api/v1/bot/abc123";
type Operation = "message" | "reaction" | "preflight";

function observe(pending: Promise<unknown>) {
  const state = { settled: false, result: pending.catch((error: unknown) => error) };
  state.result = state.result.finally(() => {
    state.settled = true;
  });
  return state;
}

function send(operation: Operation, baseUrl: string, requireExactTarget = false) {
  const account = {
    baseUrl,
    botSecret: "test-secret",
    apiUser: "test-admin",
    apiPassword: "test-password",
    webhookPublicUrl: "https://bot.example.test/hook",
    network: { dangerouslyAllowPrivateNetwork: true },
  };
  const cfg: CoreConfig = { channels: { "nextcloud-talk": account } };
  const opts = { cfg };
  return operation === "preflight"
    ? probeNextcloudTalkBotResponseFeature({ account: resolveNextcloudTalkAccount({ cfg }) })
    : operation === "message"
      ? sendMessageNextcloudTalk("room:abc123", "hello", { ...opts, requireExactTarget })
      : sendReactionNextcloudTalk("room:abc123", "m-1", "ok", opts);
}

async function expectHangingTalkRequestTimesOut(operation: "message" | "reaction") {
  const received = createDeferred<void>();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await withServer(
      (request) => {
        const suffix = operation === "message" ? "message" : "reaction/m-1";
        expect(request).toMatchObject({ method: "POST", url: `${BOT_PATH}/${suffix}` });
        request.resume();
        received.resolve();
      },
      async (baseUrl) => {
        const pending = observe(send(operation, baseUrl));
        await Promise.race([
          received.promise,
          pending.result.then(() => {
            throw new Error("Request settled before the server received it");
          }),
        ]);
        expect(pending.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
        const thrown = await pending.result;
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).toMatchObject({
          name: expect.stringMatching(/^(AbortError|TimeoutError)$/),
        });
      },
    );
  } finally {
    vi.useRealTimers();
  }
}

function captureStalledErrorBodyDeadline() {
  const readBody = guardedResponse.readNextcloudTalkErrorBody;
  const ready = createDeferred<void>();
  let refreshes = 0;
  let delay: number | undefined;
  let fireDeadline: (() => void) | undefined;
  let restoreRefresh: (() => void) | undefined;
  const bodySpy = vi
    .spyOn(guardedResponse, "readNextcloudTalkErrorBody")
    .mockImplementationOnce((...args) => {
      const schedule = globalThis.setTimeout;
      const timerSpy = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementationOnce((callback, ms, ...timerArgs) => {
          const timer = schedule(callback, ms, ...timerArgs);
          delay = ms;
          const refresh = timer.refresh.bind(timer);
          const refreshSpy = vi.spyOn(timer, "refresh").mockImplementation(() => {
            refreshes += 1;
            if (refreshes === 2) {
              ready.resolve();
            }
            return refresh();
          });
          restoreRefresh = () => refreshSpy.mockRestore();
          fireDeadline = () => {
            clearTimeout(timer);
            callback(...timerArgs);
          };
          return timer;
        });
      const pending = readBody(...args);
      timerSpy.mockRestore();
      return pending;
    });
  return {
    async fire(pending: ReturnType<typeof observe>) {
      const readyFirst = await Promise.race([
        ready.promise.then(() => true),
        pending.result.then(() => false),
      ]);
      expect(readyFirst).toBe(true);
      expect(pending.settled).toBe(false);
      expect(delay).toBe(10_000);
      expectDefined(fireDeadline, "native error-body deadline")();
    },
    restore() {
      try {
        restoreRefresh?.();
      } finally {
        bodySpy.mockRestore();
      }
    },
  };
}

it.each(["message", "reaction", "preflight"] as const)(
  "redacts reflected credentials and drops incomplete %s error bodies",
  async (operation) => {
    for (const mode of ["complete", "display-boundary", "oversized", "stalled"]) {
      let credential = "";
      await withServer(
        (request, response) => {
          request.resume();
          credential = String(
            request.headers["x-nextcloud-talk-bot-signature"] ??
              request.headers.authorization?.replace(/^Basic /, ""),
          );
          expect(credential).not.toBe("undefined");
          response.writeHead(500, { "content-type": "text/plain" });
          const body =
            mode === "oversized"
              ? `${"x".repeat(8192 - 16)}${credential}`
              : `upstream rejected ${mode === "display-boundary" ? "x".repeat(160) : ""}${credential}; password=fixture-private-value${
                  request.headers.authorization ? "; decoded test-password" : ""
                }`;
          response[mode === "stalled" ? "write" : "end"](body);
        },
        async (baseUrl) => {
          const deadline = mode === "stalled" ? captureStalledErrorBodyDeadline() : undefined;
          const pending = observe(send(operation, baseUrl));
          let result: unknown;
          try {
            await deadline?.fire(pending);
            result = await pending.result;
          } finally {
            await pending.result;
            deadline?.restore();
          }
          if (operation === "preflight" && result instanceof Error) {
            throw result;
          }
          const message =
            typeof result === "object" && result !== null && "message" in result
              ? result.message
              : undefined;
          expect(message).toBeTypeOf("string");
          expect(message).not.toContain(credential);
          expect(message).not.toContain(credential.slice(0, 16));
          expect(message).not.toContain("fixture-private-value");
          expect(message).not.toContain("test-password");
          if (mode === "oversized" || mode === "stalled") {
            expect(message).not.toContain("xxxxxxxx");
            expect(message).not.toContain("upstream rejected");
            expect(message).toContain("500");
          } else {
            expect(message).toContain("upstream rejected");
            expect(message).toContain("***");
          }
        },
      );
    }
  },
  15_000,
);

it.each([false, true])(
  "classifies a blocked Talk preflight only for exact posts: %s",
  async (requireExactTarget) => {
    const received = vi.fn();
    await withServer(
      (request, response) => {
        received();
        request.resume();
        response.end();
      },
      async (baseUrl) => {
        const dispatch = vi.fn().mockResolvedValue(undefined);
        const pending = sendMessageNextcloudTalk("room:abc123", "hello", {
          cfg: { channels: { "nextcloud-talk": { baseUrl, botSecret: "test-secret" } } },
          onPlatformSendDispatch: dispatch,
          requireExactTarget,
        });
        const failure = await observe(pending).result;
        expect(dispatch).toHaveBeenCalledOnce();
        expect(received).not.toHaveBeenCalled();
        expect(failure).toBeInstanceOf(Error);
        if (requireExactTarget) {
          expect(failure).toMatchObject({
            name: "PlatformMessageNotDispatchedError",
            cause: expect.any(Error),
          });
        } else {
          expect(failure).not.toHaveProperty("name", "PlatformMessageNotDispatchedError");
          expect(failure).not.toHaveProperty("deliveryStatus");
        }
      },
    );
  },
);

it("requests the JSON OCS acknowledgment for exact Talk posts", async () => {
  const accepts: Array<string | undefined> = [];
  await withServer(
    (request, response) => {
      request.resume();
      accepts.push(request.headers.accept);
      if (request.headers.accept !== "application/json") {
        response.writeHead(201, { "content-type": "application/xml" });
        response.end(
          "<ocs><meta><status>ok</status><statuscode>201</statuscode></meta><data/></ocs>",
        );
        return;
      }
      response.writeHead(201, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ ocs: { meta: { status: "ok", statuscode: 201 }, data: null } }),
      );
    },
    async (baseUrl) => {
      const plain = await send("message", baseUrl);
      const exact = await send("message", baseUrl, true);
      expect(accepts).toHaveLength(2);
      expect(accepts[0]).not.toBe("application/json");
      expect(accepts[1]).toBe("application/json");
      expect(plain).not.toHaveProperty("target");
      expect(exact).toMatchObject({
        target: { kind: "room", id: "abc123", acknowledgedWithoutId: true },
        receipt: { platformMessageIds: [] },
      });
    },
  );
});

it.each([
  { code: 201, status: "ok", statuscode: 201, data: null, exact: true, accepted: true },
  { code: 201, status: "ok", statuscode: 201, data: null, exact: false, accepted: false },
  { code: 200, status: "ok", statuscode: 200, data: null, exact: true, accepted: false },
  { code: 201, status: "failure", statuscode: 201, data: null, exact: true, accepted: false },
  { code: 201, status: "ok", statuscode: 403, data: null, exact: true, accepted: false },
  { code: 201, status: "ok", statuscode: 201, data: undefined, exact: true, accepted: false },
  { code: 201, status: "ok", statuscode: 201, data: {}, exact: true, accepted: false },
])("accepts only a direct ID-less OCS creation for an exact post: %j", async (scenario) => {
  const { code, status, statuscode, data, exact, accepted } = scenario;
  await withServer(
    (request, response) => {
      request.resume();
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify({ ocs: { meta: { status, statuscode }, data } }));
    },
    async (baseUrl) => {
      const result = await send("message", baseUrl, exact);
      if (accepted) {
        expect(result).toMatchObject({
          target: { kind: "room", id: "abc123", acknowledgedWithoutId: true },
          messageId: "",
          receipt: { parts: [], platformMessageIds: [] },
        });
      } else {
        expect(result).not.toHaveProperty("target");
        expect(result).toMatchObject({ messageId: "unknown" });
      }
    },
  );
});

it.each([301, 302, 303, 307, 308])(
  "does not forward an exact-room post on HTTP %i",
  async (status) => {
    const requests: string[] = [];
    await withServer(
      (request, response) => {
        request.resume();
        requests.push(`${request.method} ${request.url}`);
        if (request.url === BOT_PATH + "/message") {
          response.writeHead(status, {
            location: BOT_PATH.replace("abc123", "other") + "/message",
          });
        } else {
          response.writeHead(201);
        }
        response.end();
      },
      async (baseUrl) => {
        const result = await observe(send("message", baseUrl, true)).result;
        expect(requests).toEqual([`POST ${BOT_PATH}/message`]);
        expect(result).toMatchObject({ status, maxRedirects: 0 });
      },
    );
  },
);

it.each(["direct", "conflict"] as const)(
  "reports accepting room evidence for %s exact delivery",
  async (scenario) => {
    await withServer(
      (request, response) => {
        request.resume();
        response.writeHead(201, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ocs: {
              meta: { status: "ok" },
              data: { id: 42, ...(scenario === "conflict" ? { token: "other" } : {}) },
            },
          }),
        );
      },
      async (baseUrl) => {
        const result = await sendMessageNextcloudTalk("room:abc123", "hello", {
          requireExactTarget: true,
          cfg: {
            channels: {
              "nextcloud-talk": {
                baseUrl,
                botSecret: "test-secret",
                network: { dangerouslyAllowPrivateNetwork: true },
              },
            },
          },
        });
        expect(result.messageId).toBe("42");
        expect(result.receipt.parts[0]?.raw?.conversationId).toBe(
          scenario === "direct" ? "abc123" : undefined,
        );
      },
    );
  },
);

it("retains ordinary Talk send redirects without the handoff option", async () => {
  const paths: string[] = [];
  await withServer(
    (request, response) => {
      request.resume();
      paths.push(request.url ?? "");
      if (request.url === BOT_PATH + "/message") {
        response.writeHead(307, { location: "/canonical" });
        response.end();
        return;
      }
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ ocs: { meta: { status: "ok" }, data: { id: 42 } } }));
    },
    async (baseUrl) => {
      const result = await send("message", baseUrl);
      expect(paths).toEqual([BOT_PATH + "/message", "/canonical"]);
      expect(result).toMatchObject({ messageId: "42" });
      expect(result).not.toHaveProperty("target");
    },
  );
});

it.each([400, 401, 403, 404, 502])(
  "scopes Talk failure metadata to exact HTTP %i posts",
  async (status) => {
    await withServer(
      (request, response) => {
        request.resume();
        response.writeHead(status);
        response.end("upstream response");
      },
      async (baseUrl) => {
        const plain = await observe(send("message", baseUrl)).result;
        expect(plain).toBeInstanceOf(Error);
        expect(plain).not.toHaveProperty("status");
        expect(plain).not.toHaveProperty("deliveryStatus");
        const outcome = await observe(send("message", baseUrl, true)).result;
        expect(outcome).toMatchObject({ status });
        if (status === 401 || status === 403 || status === 404) {
          expect(outcome).toMatchObject({ deliveryStatus: "rejected" });
        } else {
          expect(outcome).not.toHaveProperty("deliveryStatus");
        }
      },
    );
  },
);

it("keeps send error body snippets UTF-16 safe", async () => {
  const prefix = "e".repeat(199);

  await withServer(
    (request, response) => {
      expect(request).toMatchObject({ method: "POST", url: `${BOT_PATH}/message` });
      request.resume();
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end(`${prefix}\u{1F600}tail`);
    },
    (baseUrl) =>
      expect(send("message", baseUrl)).rejects.toThrow(
        new Error(`Nextcloud Talk: bad request - ${prefix}…`),
      ),
  );
});
it.each(["message", "reaction"] as const)(
  "bounds hanging %s sends",
  expectHangingTalkRequestTimesOut,
);
