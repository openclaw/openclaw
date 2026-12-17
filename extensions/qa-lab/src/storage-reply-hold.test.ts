import { createHash } from "node:crypto";
import { afterEach, assert, expect, it } from "vitest";
import { sendQaBusMessage } from "../../qa-channel/test-api.js";
import { startQaBusServer } from "./bus-server.js";
import { createQaBusState } from "./bus-state.js";
import type { OnServerPost, ServerPost } from "./storage-original-http.js";

const plan = {
  scenarioId: "control-ui-btrfs-metadata-return",
  providerMode: "mock-openai",
  invocationId: "storage-HTTP-1",
  actionNonce: "storage-N-1",
} as const;

const activation = {
  kind: "activation-stop-filler",
  invocationId: plan.invocationId,
  actionNonce: plan.actionNonce,
  ref: "controller-1",
} as const;

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) {
    await stop();
  }
});

async function fixture(holdMs?: number, onOriginalPost?: OnServerPost) {
  const state = createQaBusState();
  const bus = await startQaBusServer({ state, storageReply: { ...plan, holdMs, onOriginalPost } });
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= bus.stop());
  stops.push(stop);
  const hold = bus.storageReply;
  assert(hold);
  const send = (change: Record<string, unknown> = {}, signal?: AbortSignal) =>
    fetch(`${bus.baseUrl}/v1/outbound/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to: hold.destination,
        text: plan.actionNonce,
        accountId: "default",
        ...change,
      }),
      signal,
    });
  return { hold, state, send, stop, baseUrl: bus.baseUrl };
}

it("accepts once before ACK, passes unrelated traffic, and releases the unchanged wire reply", async () => {
  const { hold, state, send } = await fixture();
  let ack = false;
  const pending = send().then((response) => {
    ack = true;
    return response;
  });
  const acceptance = await hold.accepted;
  assert(acceptance);
  const [event] = state.getSnapshot().events;
  assert(event?.kind === "outbound-message");
  expect(acceptance).toMatchObject({
    cursor: event.cursor,
    messageId: event.message.id,
    invocationId: plan.invocationId,
    actionNonce: plan.actionNonce,
    destination: hold.destination,
    accountId: "default",
    direction: "outbound",
  });
  const expected = JSON.stringify({ message: event.message });
  for (const unrelated of [
    { text: "other-nonce" },
    { to: "channel:qa-storage-other" },
    { accountId: "other" },
  ]) {
    const response = await send(unrelated);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  }
  expect(ack).toBe(false);
  expect(hold.observation().decision).toBeUndefined();
  expect(hold.release(acceptance, { ...activation, invocationId: "other" })).toBe(false);
  expect(hold.release(acceptance, { ...activation, actionNonce: "stale" })).toBe(false);
  expect(hold.release(acceptance, activation)).toBe(true);
  expect(hold.release(acceptance, activation)).toBe(false);
  const response = await pending;
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(expected);
  expect(hold.observation().decision).toEqual({ kind: "released", activationRef: "controller-1" });
  expect(state.getSnapshot().events).toHaveLength(4);
});

it("retires a disconnected client without turning acceptance into a successful release", async () => {
  const { hold, send } = await fixture();
  const client = new AbortController();
  const pending = send({}, client.signal);
  const acceptance = await hold.accepted;
  assert(acceptance);
  const rejected = expect(pending).rejects.toThrow();
  client.abort();
  await rejected;
  await expect
    .poll(() => hold.observation().decision)
    .toEqual({ kind: "unqualified", reason: "aborted" });
  expect(hold.observation().acceptance).toEqual(acceptance);
  expect(hold.release(acceptance, activation)).toBe(false);
});

it.each(["deadline", "teardown"] as const)(
  "ends a held reply on %s without a successful ACK",
  async (reason) => {
    const { hold, send, stop } = await fixture(reason === "deadline" ? 30 : undefined);
    const pending = send();
    const acceptance = await hold.accepted;
    assert(acceptance);
    if (reason === "teardown") {
      await stop();
    }
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("message");
    expect(hold.observation()).toEqual({ acceptance, decision: { kind: "unqualified", reason } });
    expect(hold.release(acceptance, activation)).toBe(false);
  },
);

it("rejects live provider mode before starting a held-reply bus", async () => {
  await expect(
    startQaBusServer({
      state: createQaBusState(),
      storageReply: { ...plan, providerMode: "live-frontier" },
    }),
  ).rejects.toThrow("mock-openai");
});

it("seals the response actually written to the one original QA channel POST", async () => {
  const records: { r: ServerPost | undefined; a: object | undefined }[] = [];
  const { hold, state, baseUrl } = await fixture(undefined, (r, a) => {
    records.push({ r, a });
  });
  const original = sendQaBusMessage({
    baseUrl,
    accountId: "default",
    to: hold.destination,
    text: plan.actionNonce,
  });
  const accepted = await hold.accepted;
  assert(accepted);
  const event = state.getSnapshot().events.find((e) => e.cursor === accepted.cursor);
  assert(event?.kind === "outbound-message");
  const bytes = Buffer.from(JSON.stringify({ message: event.message }));
  expect(hold.release(accepted, activation)).toBe(true);
  expect(await original).toEqual({ message: JSON.parse(bytes.toString("utf8")).message });
  expect(state.getSnapshot().events).toHaveLength(1);
  expect(records).toHaveLength(1);
  expect(records[0].a).toBe(accepted);
  expect(records[0].r).toMatchObject({
    status: 200,
    m: accepted.messageId,
    cursor: accepted.cursor,
    n: bytes.length,
    hash: createHash("sha256").update(bytes).digest("hex"),
  });
});
