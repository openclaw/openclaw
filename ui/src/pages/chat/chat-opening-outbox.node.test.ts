import { IDBFactory } from "fake-indexeddb";
import { beforeEach, expect, it, vi } from "vitest";
import { PERSON_DEVICE_TOKEN_PREFIX } from "../../../../src/shared/device-auth.js";
import * as nodes from "../../lib/nodes/index.ts";
import { canUseOpeningChatHttpCredential } from "./chat-opening-http.ts";
import {
  advanceOpeningEntry,
  openingOutboxDecision,
  readOpeningEntry,
  readOpeningBinding,
  rememberOpeningBinding,
  stageOpeningEntry,
  sendPendingOpeningEntryOverHttp,
  type OpeningAuthority,
  type OpeningEntry,
} from "./chat-opening-outbox.ts";

const binding = { account: "account-a", sessionId: "session-a", agentId: "main" };
const authority = (override = {}): OpeningAuthority => ({
  binding: { ...binding, ...override },
  canDispatch: true,
  send: vi.fn(async () => {}),
});

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const navigator = globalThis.navigator;
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, _options: object, callback: (lock: object) => unknown) =>
        callback({}),
    },
  });
  return () => {
    vi.unstubAllGlobals();
    if (navigator && globalThis.navigator !== navigator) {
      throw new Error("Navigator was not restored");
    }
  };
});

it("commits before resolving and never replaces the pending draft or its ID", async () => {
  expect(await stageOpeningEntry("persist", "hello")).toBe(true);
  const original = await readOpeningEntry("persist");
  expect(original).toMatchObject({ message: "hello", state: "pending" });
  expect(original?.id).toBeTruthy();
  expect(await stageOpeningEntry("persist", "newer")).toBe(false);
  expect(await readOpeningEntry("persist")).toEqual(original);
});

it("does not dispatch before authority or automatically bind untrusted content", async () => {
  await stageOpeningEntry("unbound", "hello");
  const row = (await readOpeningEntry("unbound"))!;
  const live = authority();
  await advanceOpeningEntry(row, () => undefined);
  await advanceOpeningEntry(row, () => live);
  const reviewed = (await readOpeningEntry("unbound"))!;
  expect(reviewed.state).toBe("review");
  expect(live.send).not.toHaveBeenCalled();
  await advanceOpeningEntry(reviewed, () => live, true);
  expect(live.send).toHaveBeenCalledWith(expect.objectContaining({ id: row.id, binding }));
  expect(await readOpeningEntry("unbound")).toBeUndefined();
});

it.each([
  [{ account: "account-b" }, "hold"],
  [{ sessionId: "session-b" }, "send"],
  [{ agentId: "other" }, "send"],
] as const)("holds a mismatch (%j) until explicitly reviewed", async (override, retry) => {
  const key = JSON.stringify(override);
  await stageOpeningEntry(key, "hello", binding);
  const initial = (await readOpeningEntry(key))!;
  const live = authority(override);
  await advanceOpeningEntry(initial, () => live);
  const reviewed = (await readOpeningEntry(key))!;
  expect(reviewed.state).toBe("review");
  expect(live.send).not.toHaveBeenCalled();
  expect(openingOutboxDecision(reviewed, live, true)).toBe(retry);
  expect(openingOutboxDecision(reviewed, authority(), false)).toBe("hold");
});

it("auto-flushes only an exact match; an uncertain attempt pins its ID and target", async () => {
  await stageOpeningEntry("retry", "hello", binding);
  const row = (await readOpeningEntry("retry"))!;
  const live = authority();
  vi.mocked(live.send).mockRejectedValueOnce(new Error("lost response"));
  await expect(advanceOpeningEntry(row, () => live)).rejects.toThrow("lost response");
  const attempted = (await readOpeningEntry("retry"))!;
  expect(attempted).toMatchObject({ id: row.id, state: "attempted", binding });
  await advanceOpeningEntry(attempted, () => live);
  await advanceOpeningEntry(attempted, () => authority({ sessionId: "session-b" }), true);
  expect(live.send).toHaveBeenCalledTimes(1);
  expect(await readOpeningEntry("retry")).toEqual(attempted);
  await advanceOpeningEntry(attempted, () => live, true);
  expect(live.send).toHaveBeenNthCalledWith(2, attempted);
  expect(await readOpeningEntry("retry")).toBeUndefined();
});

it("rechecks authority before taking durable ownership and before transport", async () => {
  await stageOpeningEntry("race", "hello", binding);
  const row = (await readOpeningEntry("race"))!;
  const live = authority();
  const read = vi
    .fn<() => OpeningAuthority | undefined>()
    .mockReturnValueOnce(live)
    .mockReturnValueOnce(live)
    .mockReturnValue(undefined);
  await advanceOpeningEntry(row, read);
  expect(live.send).not.toHaveBeenCalled();
  expect((await readOpeningEntry("race"))?.id).toBe(row.id);
});

it("retains an authenticated binding across database reads without broadening its route", async () => {
  const key = JSON.stringify(["wss://proof.example", "agent:main:proof"]);
  await rememberOpeningBinding(key, binding);
  expect(
    await readOpeningBinding(JSON.stringify(["wss://other.example", "agent:main:proof"])),
  ).toBeUndefined();
  expect(
    await readOpeningBinding(JSON.stringify(["wss://proof.example", "agent:main:other"])),
  ).toBeUndefined();
  await stageOpeningEntry(key, "reload draft", await readOpeningBinding(key));
  const row = (await readOpeningEntry(key))!;
  const fresh = authority();
  await advanceOpeningEntry(row, () => undefined);
  expect(fresh.send).not.toHaveBeenCalled();
  await advanceOpeningEntry(row, () => fresh);
  expect(fresh.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: row.id, binding }),
  );
});

it("replays an unacknowledged attempt only on a fresh matching hello", async () => {
  const key = "automatic-reconnect";
  await stageOpeningEntry(key, "hello", binding);
  const first = { ...authority(), hello: {} };
  vi.mocked(first.send).mockRejectedValueOnce(new Error("lost response"));
  const row = (await readOpeningEntry(key))!;
  await expect(advanceOpeningEntry(row, () => first)).rejects.toThrow("lost response");
  const attempted = (await readOpeningEntry(key))!;
  await advanceOpeningEntry(attempted, () => first);
  const wrong = { ...authority({ sessionId: "different" }), hello: {} };
  await advanceOpeningEntry(attempted, () => wrong);
  expect(wrong.send).not.toHaveBeenCalled();
  expect(first.send).toHaveBeenCalledTimes(1);
  const reconnected = { ...authority(), hello: {} };
  await advanceOpeningEntry(attempted, () => reconnected);
  expect(reconnected.send).toHaveBeenCalledExactlyOnceWith(attempted);
  expect(await readOpeningEntry(key)).toBeUndefined();
});

it("starts reply custody only after an HTTPS send ACK releases the outbox entry", async () => {
  const key = "acknowledged-http";
  await stageOpeningEntry(key, "hello", {
    ...binding,
    http: { deviceId: "device", profileId: "profile" },
  });
  const send = vi.fn(async (_entry: OpeningEntry) => {
    expect((await readOpeningEntry(key))?.state).toBe("attempted");
    expect(acknowledged).not.toHaveBeenCalled();
  });
  const acknowledged = vi.fn();
  await sendPendingOpeningEntryOverHttp(key, () => true, send, acknowledged);
  expect(send).toHaveBeenCalledTimes(1);
  expect(acknowledged).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: send.mock.calls[0][0].id }),
  );
  expect(await readOpeningEntry(key)).toBeUndefined();
});

it("keeps a personal browser's send pending until its matching WebSocket acknowledges it", async () => {
  const key = "personal-browser";
  const target = { ...binding, http: { deviceId: "device", profileId: "profile" } };
  using cached = vi.spyOn(nodes, "loadDeviceAuthToken");
  cached.mockReturnValue({
    role: "operator",
    scopes: ["operator.write"],
    token: PERSON_DEVICE_TOKEN_PREFIX + "fixture",
    updatedAtMs: 1,
  });
  const http = vi.fn();
  const acknowledged = vi.fn();
  await stageOpeningEntry(key, "hello", target);
  const initial = (await readOpeningEntry(key))!;
  await sendPendingOpeningEntryOverHttp(
    key,
    (deviceId) => canUseOpeningChatHttpCredential("wss://example.test", deviceId),
    http,
    acknowledged,
  );
  expect(http).not.toHaveBeenCalled();
  expect(acknowledged).not.toHaveBeenCalled();
  expect(await readOpeningEntry(key)).toEqual(initial);
  const connected = { ...authority(), binding: target, hello: {} };
  await advanceOpeningEntry(initial, () => connected);
  await advanceOpeningEntry(initial, () => connected);
  expect(connected.send).toHaveBeenCalledExactlyOnceWith({ ...initial, state: "attempted" });
  expect(await readOpeningEntry(key)).toBeUndefined();
});

it("does not start reply custody for an uncertain HTTPS send", async () => {
  const key = "uncertain-http";
  await stageOpeningEntry(key, "hello", {
    ...binding,
    http: { deviceId: "device", profileId: "profile" },
  });
  const acknowledged = vi.fn();
  await sendPendingOpeningEntryOverHttp(
    key,
    () => true,
    async () => {
      throw new Error("lost ACK");
    },
    acknowledged,
  );
  expect(acknowledged).not.toHaveBeenCalled();
  expect((await readOpeningEntry(key))?.state).toBe("attempted");
});

it("stages a new HTTPS send inside the shared dispatch lock", async () => {
  const key = "http-first";
  const send = vi.fn(async (entry: OpeningEntry) => {
    expect((await readOpeningEntry(key))?.id).toBe(entry.id);
    expect(entry.state).toBe("attempted");
  });
  await sendPendingOpeningEntryOverHttp(key, () => true, send, undefined, () =>
    stageOpeningEntry(key, "hello", {
      ...binding,
      http: { deviceId: "device", profileId: "profile" },
    }),
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(await readOpeningEntry(key)).toBeUndefined();
});
