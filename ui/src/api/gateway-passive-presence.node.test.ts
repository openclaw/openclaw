/** @vitest-environment node */
import { expect, it, vi } from "vitest";
import { resolveUiRequestTimeoutMs } from "../lib/ui-timeouts.ts";
import { gatewaySuccessFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";

let nextRequestId = 0;
const createClient = useHandshakeHarness({ randomUUID: () => `presence-${++nextRequestId}` });
const reports = [
  ["presence.activity", {}],
  ["sessions.observer.visibility", { visible: true }],
  ["sessions.viewers.set", { sessionKeys: ["example"] }],
] as const;

async function open() {
  const client = createClient();
  const { ws, connectFrame } = await startConnect(client);
  ws.emitMessage(
    gatewaySuccessFrame(connectFrame.id, {
      ...gatewayHelloForMethods(["health", ...reports.map(([method]) => method)]),
      policy: { tickIntervalMs: 30_000 },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const advance = async (duration: number) => {
    for (let ms = duration; ms > 0; ms -= 4_000) {
      await vi.advanceTimersByTimeAsync(Math.min(ms, 4_000));
      ws.emitMessage({ type: "event", event: "tick" });
    }
  };
  return { client, ws, advance };
}

it.each(reports)("expires %s locally without interrupting a later send", async (method, params) => {
  const { client, ws, advance } = await open();
  const onSent = vi.fn();
  const expired = client.request(method, params, { onSent }).catch((error: unknown) => error);
  const report = JSON.parse(ws.sent.at(-1)!);
  expect(report).toMatchObject({ method, params });
  expect(onSent).toHaveBeenCalledExactlyOnceWith(report.id);
  await advance(4_330);
  const sending = client.request("chat.send", { idempotencyKey: "example" });
  void sending.catch(() => undefined);
  const send = JSON.parse(ws.sent.at(-1)!);
  await advance(55_670);
  expect(ws.lastClose).toBeNull();
  await expect(expired).resolves.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
  ws.emitMessage(gatewaySuccessFrame(report.id, {}));
  ws.emitMessage(gatewaySuccessFrame(send.id, { status: "accepted" }));
  await expect(sending).resolves.toMatchObject({ status: "accepted" });
  await advance(180_000);
  expect(ws.lastClose).toBeNull();
  expect(ws.sent).toHaveLength(3);
});

it.each(["chat.send", "chat.abort", "sessions.messages.subscribe", "session.visibility.set"])(
  "keeps the original deadline for %s after a visibility report expires",
  async (method) => {
    const { client, ws, advance } = await open();
    const report = client
      .request("sessions.observer.visibility", { visible: false }, { timeoutMs: 1_000 })
      .catch((error: unknown) => error);
    await advance(1_000);
    await expect(report).resolves.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
    void client.request(method, {}).catch(() => undefined);
    await advance(59_999);
    expect(ws.lastClose).toBeNull();
    await advance(1);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
  },
);

it("keeps the viewer sync default shorter than the first-reply watchdog", async () => {
  const { client, ws, advance } = await open();
  const expired = vi.fn();
  void client
    .request(
      "sessions.viewers.set",
      { sessionKeys: ["main"] },
      resolveUiRequestTimeoutMs("ui.gateway.sync-set", 30_000),
    )
    .catch(expired);
  await advance(29_999);
  expect(expired).not.toHaveBeenCalled();
  await advance(1);
  expect(expired).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "CLIENT_TIMEOUT", requestSent: true }),
  );
  expect(ws.lastClose).toBeNull();
});

it.each([null, 70_000])("respects an explicit passive request timeout %s", async (timeoutMs) => {
  const { client, ws, advance } = await open();
  const settled = vi.fn();
  void client.request("presence.activity", {}, { timeoutMs }).catch(settled);
  await advance(69_999);
  expect(settled).not.toHaveBeenCalled();
  if (timeoutMs === null) {
    ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, {}));
    await advance(1);
    expect(settled).not.toHaveBeenCalled();
    return;
  }
  await advance(1);
  expect(ws.lastClose).toBeNull();
  expect(settled).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "CLIENT_TIMEOUT", requestSent: true }),
  );
});

it("still probes and retires a silent socket after a passive report", async () => {
  const { client, ws } = await open();
  void client.request("presence.activity", {}).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(19_999);
  const frames = ws.sent.map((line) => JSON.parse(line));
  const request = { type: "req", id: expect.any(String) };
  const probe =
    frames[2]?.method === "health.ping"
      ? { ...request, method: "health.ping" }
      : { ...request, method: "health", params: { probe: false } };
  expect(frames.slice(2)).toStrictEqual([probe, probe]);
  expect(new Set(frames.map((frame) => frame.id)).size).toBe(4);
  expect(ws.lastClose).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
});
