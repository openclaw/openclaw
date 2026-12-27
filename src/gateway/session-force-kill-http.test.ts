import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayAuthResult, ResolvedGatewayAuth } from "./auth.js";

const TEST_GATEWAY_TOKEN = "test-gateway-token-1234567890";
const KILL_PATH = "/sessions/agent%3Amain%3Astuck/force-kill";

let cfg: OpenClawConfig = {};
let resolvedAuth: ResolvedGatewayAuth;
const authMock = vi.fn(async (): Promise<GatewayAuthResult> => ({ ok: true }));
const forceKillMock = vi.fn();

// mock-isolation: HTTP authorization cases use only the fixture's mutable config.
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => cfg }));
// mock-isolation: Inject authorization outcomes at the HTTP handler boundary.
vi.mock("./auth.js", () => ({ authorizeHttpGatewayConnect: authMock }));
// mock-isolation: route tests check authorization without stopping real sessions.
vi.mock("./session-force-kill.js", () => ({
  forceKillSession: forceKillMock,
  SessionForceKillReadError: class extends Error {},
  SessionForceKillAccessLostError: class extends Error {},
}));
const authorizeRequestMock = vi.hoisted(() => ({ override: undefined as unknown }));
vi.mock("./http-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./http-utils.js")>();
  return {
    ...actual,
    authorizeGatewayHttpRequestOrReply: async (
      ...args: Parameters<typeof actual.authorizeGatewayHttpRequestOrReply>
    ) => authorizeRequestMock.override ?? actual.authorizeGatewayHttpRequestOrReply(...args),
  };
});

const { handleSessionForceKillHttpRequest } = await import("./session-force-kill-http.js");
const { forceKillTestContext } = await import("./session-force-kill.test-support.js");

let port = 0;
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
  server = createServer((req, res) => {
    void handleSessionForceKillHttpRequest(req, res, {
      auth: resolvedAuth,
      cfg,
      getRuntimeConfig: () => cfg,
      getResolvedAuth: () => resolvedAuth,
      getGatewayRequestContext: () => forceKillTestContext(cfg),
    }).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  cfg = {};
  resolvedAuth = { mode: "token", token: TEST_GATEWAY_TOKEN, allowTailscale: false };
  authMock.mockReset().mockResolvedValue({ ok: true, method: "token" });
  forceKillMock.mockReset().mockReturnValue({
    cleanup: Promise.resolve(),
    receipt: {
      found: true,
      sessionKey: "agent:main:stuck",
      subagentsSignalled: 0,
      subagentsPending: 0,
      turnsSignalled: 1,
      turnsFinishing: 0,
      turnsReleasing: 0,
      queuedCancelled: 0,
      resultsPending: 0,
      failures: [],
    },
  });
});

function post(headers: Record<string, string>) {
  return fetch(`http://127.0.0.1:${port}${KILL_PATH}`, { method: "POST", headers });
}

it("lets a trusted-proxy admin force-kill a session", async () => {
  authMock.mockResolvedValueOnce({ ok: true, method: "trusted-proxy" });

  const response = await post({ "x-openclaw-scopes": "operator.admin" });

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    ok: true,
    sessionKey: "agent:main:stuck",
    turnsSignalled: 1,
  });
  expect(forceKillMock).toHaveBeenCalledWith(
    expect.objectContaining({ sessionKey: "agent:main:stuck", agentId: "main" }),
  );
});

it.each([
  [
    "the shared Gateway token, even when it declares admin",
    { ok: true, method: "token" },
    { Authorization: `Bearer ${TEST_GATEWAY_TOKEN}`, "x-openclaw-scopes": "operator.admin" },
  ],
  ["a device token", { ok: true, method: "device-token" }, { Authorization: "Bearer device" }],
  [
    "a trusted proxy without admin",
    { ok: true, method: "trusted-proxy" },
    { "x-openclaw-scopes": "operator.write" },
  ],
] as const)("refuses %s", async (_name, auth, headers) => {
  authMock.mockResolvedValueOnce(auth as GatewayAuthResult);

  const response = await post(headers);

  expect(response.status).toBe(403);
  expect(forceKillMock).not.toHaveBeenCalled();
});

it("reports a session that is not running", async () => {
  authMock.mockResolvedValueOnce({ ok: true, method: "trusted-proxy" });
  forceKillMock.mockReturnValueOnce({
    receipt: { found: false, sessionKey: "agent:main:stuck" },
    cleanup: Promise.resolve(),
  });

  const response = await post({ "x-openclaw-scopes": "operator.admin" });

  expect(response.status).toBe(404);
});

it("stops nothing when the caller's admin access ends during the session read", async () => {
  authorizeRequestMock.override = {
    authMethod: "trusted-proxy",
    trustDeclaredOperatorScopes: true,
    hasCurrentClientAuthority: () => false,
  };
  onTestFinished(() => {
    authorizeRequestMock.override = undefined;
  });
  const stopped = vi.fn();
  forceKillMock.mockImplementationOnce(async (params: { assertCurrent?: () => void }) => {
    params.assertCurrent?.();
    stopped();
    return { receipt: { found: true }, cleanup: Promise.resolve() };
  });

  const response = await post({ "x-openclaw-scopes": "operator.admin" });

  expect(response.status).toBe(403);
  expect(stopped).not.toHaveBeenCalled();
});
