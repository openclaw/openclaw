/** @vitest-environment node */
import { PROTOCOL_VERSION } from "@openclaw/gateway-client/browser";
import { expect, it, onTestFinished, vi } from "vitest";
import { bindUiTimeouts } from "../lib/ui-timeouts.ts";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { GatewayRequestError } from "./gateway.ts";

let nextRequestId = 0;
const createClient = useHandshakeHarness({ randomUUID: () => `talk-request-${++nextRequestId}` });

async function connect() {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const client = createClient({ token: "shared-auth-token" });
  const { ws, connectFrame } = await startConnect(client);
  const auth = { role: "operator", scopes: [] };
  const payload = { type: "hello-ok", protocol: PROTOCOL_VERSION, auth };
  ws.emitMessage({ type: "res", id: connectFrame.id, ok: true, payload });
  await vi.advanceTimersByTimeAsync(0);
  expect(client.connected).toBe(true);
  const requestMethods = () =>
    ws.sent.map((raw) => JSON.parse(raw).method).filter((method) => method !== "health.ping");
  return { client, ws, requestMethods };
}

it.each([
  { timeoutMs: undefined, configured: undefined, expectedTimeoutMs: 10_000 },
  { timeoutMs: undefined, configured: 12_000, expectedTimeoutMs: 12_000 },
  { timeoutMs: undefined, configured: 30_000, expectedTimeoutMs: 30_000 },
  { timeoutMs: undefined, configured: 375, expectedTimeoutMs: 375 },
  { timeoutMs: 14_000, configured: 500, expectedTimeoutMs: 14_000 },
  { timeoutMs: 1_500, configured: 5_000, expectedTimeoutMs: 1_500 },
])(
  "bounds the first Talk catalog response wait: %j",
  async ({ timeoutMs, configured, expectedTimeoutMs }) => {
    const { client, ws, requestMethods } = await connect();
    onTestFinished(
      bindUiTimeouts((key) =>
        key === "ui.talk.catalog"
          ? configured
          : key === "ui.gateway.request" && configured
            ? 1_000
            : undefined,
      ),
    );
    const settled = vi.fn();
    const result = client.request("talk.catalog", {}, { timeoutMs }).catch((error: unknown) => {
      settled();
      return error;
    });
    let remaining = expectedTimeoutMs;
    while (remaining > 5_000) {
      await vi.advanceTimersByTimeAsync(5_000);
      ws.emitMessage({ type: "event", event: "tick" });
      remaining -= 5_000;
    }
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ code: "CLIENT_TIMEOUT" });
    expect(settled).toHaveBeenCalledOnce();
    expect(requestMethods()).toEqual(["connect", "talk.catalog"]);
  },
);

it("accepts a catalog reply after the generic request budget expires", async () => {
  const { client, ws } = await connect();
  onTestFinished(
    bindUiTimeouts((key) =>
      key === "ui.talk.catalog" ? 30_000 : key === "ui.gateway.request" ? 1_000 : undefined,
    ),
  );
  const result = client.request("talk.catalog", {});
  const request = JSON.parse(ws.sent.at(-1)!);
  await vi.advanceTimersByTimeAsync(2_000);
  const payload = { realtime: { providers: [{ id: "example" }] } };
  ws.emitMessage({ type: "res", id: request.id, ok: true, payload });
  await expect(result).resolves.toEqual(payload);
});

it.each(["ready", "clock", "abort", "disconnect", "stop", "timeout"] as const)(
  "bounds Talk catalog warming retries through %s",
  async (outcome) => {
    const { client, ws, requestMethods } = await connect();
    const abort = new AbortController();
    const params = { sessionKey: "agent:main:voice", model: "synthetic-voice" };
    const result = client.request("talk.catalog", params, { signal: abort.signal }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    const first = JSON.parse(ws.sent.at(-1)!) as { id: string };
    const error = {
      code: "UNAVAILABLE",
      message: "Talk catalog is warming",
      retryable: true,
      retryAfterMs: 250,
      details: { reason: "talk-catalog-warming" },
    };
    ws.emitMessage({ type: "res", id: first.id, ok: false, error });
    await vi.advanceTimersByTimeAsync(249);
    expect(ws.sent).toHaveLength(2);
    if (outcome === "abort" || outcome === "disconnect" || outcome === "stop") {
      if (outcome === "abort") {
        abort.abort();
      } else if (outcome === "disconnect") {
        ws.emitClose(1006, "connection lost");
      } else {
        client.stop();
      }
      expect(await result).toEqual({ error: expect.any(Error) });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ws.sent).toHaveLength(2);
      return;
    }
    if (outcome === "clock") {
      vi.setSystemTime(Date.now() + 120_000);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent).toHaveLength(3);
    const retry = JSON.parse(ws.sent.at(-1)!) as { id: string };
    expect(retry).toMatchObject({ method: "talk.catalog", params });
    expect(retry.id).not.toBe(first.id);
    if (outcome !== "timeout") {
      ws.emitMessage({ type: "res", id: retry.id, ok: true, payload: { providers: [] } });
      expect(await result).toEqual({ value: { providers: [] } });
    } else {
      await vi.advanceTimersByTimeAsync(9_750);
      expect(await result).toEqual({
        error: expect.objectContaining({ code: "CLIENT_TIMEOUT" }),
      });
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestMethods()).toEqual(["connect", "talk.catalog", "talk.catalog"]);
  },
);

it.each([
  { method: "config.get", reason: "talk-catalog-warming", retryable: true },
  { method: "talk.catalog", reason: "provider-unavailable", retryable: true },
  { method: "talk.catalog", reason: "talk-catalog-warming", retryable: false },
])("does not retry unrelated catalog errors: %j", async ({ method, reason, retryable }) => {
  const { client, ws } = await connect();
  const result = client.request(method).catch((error: unknown) => error);
  const frame = JSON.parse(ws.sent.at(-1)!) as { id: string };
  ws.emitMessage({
    type: "res",
    id: frame.id,
    ok: false,
    error: { code: "UNAVAILABLE", message: "unavailable", retryable, details: { reason } },
  });
  expect(await result).toBeInstanceOf(GatewayRequestError);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(ws.sent).toHaveLength(2);
});
