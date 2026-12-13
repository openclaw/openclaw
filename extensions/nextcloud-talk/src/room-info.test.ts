import { SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import type { RuntimeEnv } from "../runtime-api.js";
import type { ResolvedNextcloudTalkAccount } from "./accounts.js";
import { createAccount } from "./inbound-media.test-fixtures.js";
import { resolveNextcloudTalkRoomKind } from "./room-info.js";

const fetchWithSsrFGuard = vi.hoisted(() => vi.fn());

// mock-isolation: room lookup uses controlled HTTP responses without loading plugin runtime state.
vi.mock("../runtime-api.js", () => ({ fetchWithSsrFGuard }));

afterEach(() => {
  fetchWithSsrFGuard.mockReset();
  vi.restoreAllMocks();
});

const lookupAccount = (accountId: string): ResolvedNextcloudTalkAccount =>
  createAccount({
    accountId,
    baseUrl: "https://nc.example.com",
    config: { apiUser: "bot", apiPassword: "secret" },
  });

const roomResponse = (type: number | string) => Response.json({ ocs: { data: { type } } });

function mockResponse(...responses: Response[]) {
  const release = vi.fn(async () => {});
  for (const response of responses) {
    fetchWithSsrFGuard.mockResolvedValueOnce({ response, release });
  }
  return release;
}
const malformedResponse = () =>
  new Response("{ nope", { headers: { "content-type": "application/json" } });
function lookup(account: string | ResolvedNextcloudTalkAccount, runtime?: RuntimeEnv) {
  return resolveNextcloudTalkRoomKind({
    account: typeof account === "string" ? lookupAccount(account) : account,
    roomToken: "shared-room",
    runtime,
  });
}

describe("nextcloud talk room info", () => {
  it.each([
    { dimension: "server", baseUrl: "https://other.example.com" },
    { dimension: "user", config: { apiUser: "other-bot", apiPassword: "secret" } },
    { dimension: "password", config: { apiUser: "bot", apiPassword: "other-secret" } },
  ])("isolates cached room kinds by current $dimension", async ({ dimension, ...overrides }) => {
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const elapsedClock = vi.spyOn(performance, "now").mockReturnValue(0);
    const first = lookupAccount(`scope-${dimension}`);
    const second = { ...first, ...overrides };
    const roomToken = "shared-room";
    const firstUrl = `${first.baseUrl}/ocs/v2.php/apps/spreed/api/v4/room/${roomToken}`;
    const firstAuth = "Basic Ym90OnNlY3JldA==";
    const release = vi.fn(async () => {});
    fetchWithSsrFGuard.mockImplementation(async ({ url, init }) => ({
      response: roomResponse(
        url === firstUrl && new Headers(init.headers).get("Authorization") === firstAuth ? 1 : 2,
      ),
      release,
    }));
    await expect(lookup(first)).resolves.toBe("direct");
    await expect(lookup(second)).resolves.toBe("group");
    await expect(lookup(first)).resolves.toBe("direct");
    expect(fetchWithSsrFGuard).toHaveBeenCalledTimes(2);

    await expect(lookup({ ...first, config: {} })).resolves.toBeUndefined();
    wallClock.mockReturnValue(Date.now() - 600_000);
    elapsedClock.mockReturnValue(600_000);
    await expect(lookup(first)).resolves.toBe("direct");
    expect(fetchWithSsrFGuard).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
  });

  it("does not reuse a rejected room lookup under a different network policy", async () => {
    const account = lookupAccount("policy-scope");
    const release = vi.fn(async () => {});
    fetchWithSsrFGuard
      .mockRejectedValueOnce(new SsrFBlockedError("blocked private network"))
      .mockResolvedValueOnce({ response: roomResponse(1), release });
    await expect(lookup(account)).resolves.toBeUndefined();
    await expect(
      lookup({
        ...account,
        config: { ...account.config, network: { dangerouslyAllowPrivateNetwork: true } },
      }),
    ).resolves.toBe("direct");
    await expect(lookup(account)).resolves.toBeUndefined();
    expect(fetchWithSsrFGuard).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("does not accept a partially numeric room type", async () => {
    mockResponse(roomResponse("1direct"));
    await expect(lookup("type-1direct")).resolves.toBeUndefined();
  });

  it("reports malformed room info JSON with a stable channel error", async () => {
    const runtime = createRuntimeSpies();
    const release = mockResponse(malformedResponse());
    await expect(lookup("acct-malformed", runtime)).resolves.toBeUndefined();
    expect(runtime.error).toHaveBeenCalledWith(
      "nextcloud-talk: room lookup error: Error: Nextcloud Talk room info failed: malformed JSON response",
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("leaves HTTP 599 retryable and fetches the room again after recovery", async () => {
    const release = mockResponse(new Response("", { status: 599 }), roomResponse(6));
    await expect(lookup("http-599")).rejects.toThrow("(599)");
    await expect(lookup("http-599")).resolves.toBe("direct");
    await expect(lookup("http-599")).resolves.toBe("direct");

    expect(fetchWithSsrFGuard).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("propagates transport errors without caching them", async () => {
    const transportError = new TypeError("fetch failed");
    fetchWithSsrFGuard.mockRejectedValueOnce(transportError);
    mockResponse(roomResponse(1));
    await expect(lookup("transport")).rejects.toBe(transportError);
    await expect(lookup("transport")).resolves.toBe("direct");
    expect(fetchWithSsrFGuard).toHaveBeenCalledTimes(2);
  });
  it("does not retry or fetch a file URL", async () => {
    const account = { ...lookupAccount("invalid-file"), baseUrl: "file:///tmp/nextcloud-talk" };
    await expect(lookup(account)).resolves.toBeUndefined();
    await expect(lookup(account)).resolves.toBeUndefined();
    expect(fetchWithSsrFGuard).not.toHaveBeenCalled();
  });
});

const { probeNextcloudTalkBotResponseFeature } = await import("./bot-preflight.js");

const apiConfig = {
  apiUser: "admin",
  apiPassword: "app-password",
  webhookPublicUrl: "https://bot.example.com/nextcloud-talk-webhook",
};

function probe(config: NonNullable<Parameters<typeof createAccount>[0]>["config"] = apiConfig) {
  return probeNextcloudTalkBotResponseFeature({ account: createAccount({ config }) });
}

function mockBotResponse(response: Response): void {
  fetchWithSsrFGuard.mockResolvedValueOnce({
    response,
    release: async () => {},
  });
}

function mockBotAdmin(features: number | string): void {
  const bot = { id: 7, name: "OpenClaw", url: apiConfig.webhookPublicUrl, features };
  mockBotResponse(Response.json({ ocs: { data: [bot] } }));
}

describe("probeNextcloudTalkBotResponseFeature", () => {
  it.each([
    [11, true, 11],
    [9, false, 9],
    ["2response", false, undefined],
  ] as const)("checks response feature %s", async (input, ok, features) => {
    mockBotAdmin(input);
    await expect(probe()).resolves.toEqual({
      ok,
      code: ok ? "ok" : "missing_response_feature",
      botId: "7",
      botName: "OpenClaw",
      features,
      message: expect.stringContaining(ok ? "has the response feature" : "--feature response"),
    });
  });

  it("reports malformed bot admin JSON with a stable channel error", async () => {
    mockBotResponse(malformedResponse());

    await expect(probe()).resolves.toEqual({
      ok: false,
      code: "request_failed",
      message: expect.stringContaining("malformed JSON response"),
    });
  });

  it("skips when API credentials are absent", async () => {
    await expect(
      probe({ ...apiConfig, apiUser: undefined, apiPassword: undefined }),
    ).resolves.toMatchObject({
      ok: true,
      skipped: true,
      code: "missing_api_credentials",
    });
    expect(fetchWithSsrFGuard).not.toHaveBeenCalled();
  });
});

it("requires a fresh response for the exact group, independent of the ingress fallback", async () => {
  const account = lookupAccount("handoff");
  const roomToken = "handoffgroup";
  const verify = () => resolveNextcloudTalkRoomKind({ account, roomToken, verifyGroup: true });
  const response = (type: number, token = roomToken, status = "ok") =>
    Response.json({ ocs: { meta: { status }, data: { token, type } } });
  mockResponse(
    roomResponse(2),
    response(1),
    response(2),
    response(5),
    response(6),
    response(3),
    response(4),
    response(99),
    response(2, "another"),
    response(2, roomToken, "failure"),
  );
  expect(await resolveNextcloudTalkRoomKind({ account, roomToken })).toBe("group");
  for (const expected of [
    undefined,
    "group",
    undefined,
    undefined,
    "group",
    undefined,
    undefined,
    undefined,
    undefined,
  ]) {
    expect(await verify()).toBe(expected);
  }
  expect(
    await resolveNextcloudTalkRoomKind({
      account: { ...account, config: {} },
      roomToken,
      verifyGroup: true,
    }),
  ).toBeUndefined();
  expect(fetchWithSsrFGuard).toHaveBeenCalledTimes(10);
});

it.each([429, 503])(
  "distinguishes transient HTTP %i from a negative group lookup",
  async (status) => {
    mockResponse(new Response(null, { status }));
    await expect(
      resolveNextcloudTalkRoomKind({
        account: lookupAccount("busy"),
        roomToken: "group",
        verifyGroup: true,
      }),
    ).rejects.toThrow(String(status));
  },
);

it("distinguishes an interrupted group metadata body from malformed JSON", async () => {
  const lookupGroup = () =>
    resolveNextcloudTalkRoomKind({
      account: lookupAccount("interrupted"),
      roomToken: "room",
      verifyGroup: true,
    });
  const disconnect = new TypeError("response disconnected");
  const release = mockResponse(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(disconnect);
        },
      }),
    ),
    malformedResponse(),
  );
  await expect(lookupGroup()).rejects.toThrow("response disconnected");
  await expect(lookupGroup()).resolves.toBeUndefined();
  expect(release).toHaveBeenCalledTimes(2);
});

it("keeps valid ingress metadata through strict refusal and unavailable room API", async () => {
  const account = lookupAccount("independent");
  const roomToken = "privategroup";
  const verify = () => resolveNextcloudTalkRoomKind({ account, roomToken, verifyGroup: true });
  const ingress = () => resolveNextcloudTalkRoomKind({ account, roomToken });
  mockResponse(
    roomResponse(2),
    new Response(null, { status: 403 }),
    new Response(null, { status: 503 }),
  );
  expect(await ingress()).toBe("group");
  expect(await verify()).toBeUndefined();
  await expect(verify()).rejects.toThrow("503");
  expect(await ingress()).toBe("group");
  expect(fetchWithSsrFGuard).toHaveBeenCalledTimes(3);
});
