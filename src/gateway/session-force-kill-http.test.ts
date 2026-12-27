import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import * as auth from "./auth.js";
import {
  finishGatewayHttpAuthorityError,
  runGatewayHttpRequest,
} from "./http-request-authority.js";
import * as sessionRead from "./server-methods/chat-aborted-partial.js";
import { GatewayRequestEntryLifetime } from "./server-request-entry.js";
import { handleSessionForceKillHttpRequest } from "./session-force-kill-http.js";
import {
  admittedSessionSnapshot,
  forceKillTestContext,
} from "./session-force-kill.test-support.js";

const TEST_GATEWAY_TOKEN = "test-gateway-token-1234567890";
const sessionKey = "agent:main:stuck";
const sessionId = "stuck-session";
const storePath = "/synthetic/force-kill/http.json";
const cfg = {};
const admin = { "x-openclaw-scopes": "operator.admin" };
let origin: string;
let requestEntryLifetime: GatewayRequestEntryLifetime;
let handled: Promise<void>;

const server = createServer((req, res) => {
  handled = runGatewayHttpRequest(
    req,
    res,
    { requestEntryLifetime, trackExecution: trackAsyncWork },
    async () => {
      try {
        await handleSessionForceKillHttpRequest(req, res, {
          auth: { mode: "token", token: TEST_GATEWAY_TOKEN, allowTailscale: false },
          cfg,
          getRuntimeConfig: () => cfg,
          getGatewayRequestContext: () => forceKillTestContext(cfg),
        });
      } catch (error) {
        if (!finishGatewayHttpAuthorityError(res, error)) {
          throw error;
        }
      }
      return undefined;
    },
  );
});

beforeAll(async () => {
  origin = await listenLoopback(server);
});

afterAll(() => closeHttpServer(server));

beforeEach(() => {
  requestEntryLifetime = new GatewayRequestEntryLifetime();
  vi.spyOn(auth, "authorizeHttpGatewayConnect").mockResolvedValue({
    ok: true,
    method: "trusted-proxy",
  });
  vi.spyOn(sessionRead, "prepareChatAbortSessionSnapshot").mockResolvedValue(
    admittedSessionSnapshot({ sessionKey, sessionId, storePath }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

function post(headers: Record<string, string>, signal?: AbortSignal) {
  return fetch(`${origin}/sessions/${encodeURIComponent(sessionKey)}/force-kill`, {
    method: "POST",
    headers,
    signal,
  });
}

function startTurn() {
  const operation = createReplyOperation({
    sessionKey,
    sessionId,
    resetTriggered: false,
    target: captureSessionTarget({
      storeScope: storePath,
      sessionKey,
      incarnation: sessionId,
      agentId: "main",
    }),
  });
  onTestFinished(async () => {
    operation.complete();
    await operation.ownerSettlement;
  });
  return operation;
}

it("lets a trusted-proxy admin force-kill a session", async () => {
  const turn = startTurn();
  const response = await post(admin);

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({ ok: true, sessionKey, turnsSignalled: 1 });
  expect(turn.abortSignal.aborted).toBe(true);
});

it.each([
  [
    "the shared Gateway token, even when it declares admin",
    "token",
    { Authorization: `Bearer ${TEST_GATEWAY_TOKEN}`, ...admin },
  ],
  ["a device token", "device-token", { Authorization: "Bearer device" }],
  ["a trusted proxy without admin", "trusted-proxy", { "x-openclaw-scopes": "operator.write" }],
] as const)("refuses %s", async (_name, method, headers) => {
  vi.mocked(auth.authorizeHttpGatewayConnect).mockResolvedValueOnce({ ok: true, method });
  const response = await post(headers);

  expect(response.status).toBe(403);
  expect(sessionRead.prepareChatAbortSessionSnapshot).not.toHaveBeenCalled();
});

it("reports a session that is not running", async () => {
  const response = await post(admin);
  expect(response.status).toBe(404);
});

it.each(["disconnect", "shutdown"])(
  "leaves the turn running on %s during the session read",
  async (cause) => {
    const turn = startTurn();
    const client = new AbortController();
    vi.mocked(sessionRead.prepareChatAbortSessionSnapshot).mockImplementationOnce(async () => {
      const signal = getAsyncWorkSignal();
      if (!signal) {
        throw new Error("Missing HTTP request scope");
      }
      const cancelled = once(signal, "abort");
      if (cause === "disconnect") {
        client.abort();
      } else {
        requestEntryLifetime.beginClose();
      }
      await cancelled;
      return admittedSessionSnapshot({ sessionKey, sessionId, storePath });
    });

    await expect(post(admin, client.signal)).rejects.toThrow();
    expect(sessionRead.prepareChatAbortSessionSnapshot).toHaveBeenCalled();
    await handled;
    expect(turn.abortSignal.aborted).toBe(false);
  },
);
