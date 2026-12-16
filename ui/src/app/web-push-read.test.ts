/* @vitest-environment jsdom */
import { webcrypto } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { webPushCompletionKey } from "../../../src/shared/web-push-completion.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../test-helpers/application-context-fixtures.ts";
import { createWebPushReadTracker } from "./web-push-read.ts";

const completion = {
  agentId: "main",
  sessionKey: "agent:main:a",
  runId: "run-a",
  messageId: "key:final-a",
};
const original = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
const disposals: Array<() => void> = [];
afterEach(() => {
  disposals.splice(0).forEach((dispose) => dispose());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (original) {
    Object.defineProperty(navigator, "serviceWorker", original);
  } else {
    Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

function fixture() {
  vi.stubGlobal("crypto", webcrypto);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const notifications: Array<{ tag: string; data: unknown; close: ReturnType<typeof vi.fn> }> = [];
  const readData = vi.fn();
  const getNotifications = vi.fn(async () => notifications);
  const worker = Object.assign(new EventTarget(), {
    getRegistration: vi.fn(async () => ({ getNotifications })),
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
  const source = createApplicationGateway(
    createApplicationGatewaySnapshot({
      phase: "connected",
      client: {} as GatewayBrowserClient,
      selfUser: { id: "alice", name: "Alice" },
    }),
  );
  const tracker = createWebPushReadTracker(source.gateway);
  disposals.push(() => tracker.dispose());
  const add = async (patch = {}, profileId = "alice") => {
    const identity = { ...completion, ...patch };
    const key = await webPushCompletionKey(identity, profileId);
    const notification = {
      tag: `openclaw-agent-finished-${identity.runId}`,
      get data() {
        readData();
        return { completion: { v: 1, key } };
      },
      close: vi.fn(),
    };
    notifications.push(notification);
    return notification;
  };
  const delivered = () =>
    worker.dispatchEvent(
      new MessageEvent("message", { data: { type: "openclaw-completion-delivered" } }),
    );
  return {
    ...source,
    tracker,
    add,
    delivered,
    getRegistration: worker.getRegistration,
    getNotifications,
    notifications,
    readData,
    visibility,
  };
}

it("reads the notification list once for simultaneous views and checks each reply before closing", async () => {
  const f = fixture();
  const first = await f.add();
  const second = await f.add({ runId: "second" });
  const unread = await f.add({ runId: "unread" });
  let visible = true;
  f.tracker.viewed(completion, () => visible);
  for (const runId of ["second", "third", "fourth"]) {
    f.tracker.viewed({ ...completion, runId }, () => true);
  }
  visible = false;
  await vi.waitFor(() => expect(second.close).toHaveBeenCalledOnce());
  expect(first.close).not.toHaveBeenCalled();
  expect(unread.close).not.toHaveBeenCalled();
  expect(f.getRegistration).toHaveBeenCalledOnce();
  expect(f.getNotifications).toHaveBeenCalledOnce();
  expect(f.readData).toHaveBeenCalledTimes(3);
});

it("drops replaced clients and closes all matches only once across simultaneous panes", async () => {
  const f = fixture();
  const retired = await f.add();
  const second = await f.add({ runId: "second" });
  const third = await f.add({ runId: "third" });
  f.tracker.viewed(completion, () => true);
  f.publish({ ...f.gateway.snapshot, client: {} as GatewayBrowserClient });
  for (const runId of ["second", "third", "second"]) {
    f.tracker.viewed({ ...completion, runId }, () => true);
  }
  await vi.waitFor(() => {
    expect(second.close).toHaveBeenCalledOnce();
    expect(third.close).toHaveBeenCalledOnce();
  });
  expect(retired.close).not.toHaveBeenCalled();
  expect(f.getNotifications).toHaveBeenCalledOnce();
});

it("takes a fresh snapshot for a later view while an earlier lookup is pending", async () => {
  const f = fixture();
  const pending = Promise.withResolvers<typeof f.notifications>();
  f.getNotifications.mockReturnValueOnce(pending.promise);
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(f.getNotifications).toHaveBeenCalledOnce());
  const late = await f.add();
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
  pending.resolve([]);
  expect(f.getNotifications).toHaveBeenCalledTimes(2);
});

it("dismisses only the exact viewed completion, preserving unread, other-profile and legacy alerts", async () => {
  const f = fixture();
  const read = await f.add();
  const untouched = [
    await f.add({ agentId: "other-agent" }),
    await f.add({ runId: "newer" }),
    await f.add({ sessionKey: "other" }),
    await f.add({ messageId: "commentary" }),
    await f.add({}, "bob"),
  ];
  const legacy = { tag: read.tag, data: {}, close: vi.fn() };
  f.notifications.push(legacy);
  const unsupported = {
    tag: read.tag,
    data: { completion: { v: 2, key: await webPushCompletionKey(completion, "alice") } },
    close: vi.fn(),
  };
  const oldFormat = {
    tag: read.tag,
    data: { completion: { ...completion, profileId: "alice" } },
    close: vi.fn(),
  };
  f.notifications.push(unsupported, oldFormat);
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(read.close).toHaveBeenCalledOnce());
  for (const notification of [...untouched, legacy, unsupported, oldFormat]) {
    expect(notification.close).not.toHaveBeenCalled();
  }
});

it("leaves later arrivals untouched without retaining receipts or delivery listeners", async () => {
  const f = fixture();
  const hash = vi.spyOn(crypto.subtle, "digest");
  for (const runId of [completion.runId, "second", "third", "fourth"]) {
    f.tracker.viewed({ ...completion, runId }, () => true);
  }
  await vi.waitFor(() => expect(f.getNotifications).toHaveBeenCalledOnce());
  await Promise.resolve();
  expect(hash).not.toHaveBeenCalled();
  const late = await f.add();
  f.delivered();
  document.dispatchEvent(new Event("visibilitychange"));
  await Promise.resolve();
  expect(late.close).not.toHaveBeenCalled();
  expect(f.getNotifications).toHaveBeenCalledOnce();
});

it("does not admit hidden or no-longer-presented replies", async () => {
  const f = fixture();
  const alert = await f.add();
  f.tracker.viewed(completion, () => false);
  f.visibility.mockReturnValue("hidden");
  f.tracker.viewed(completion, () => true);
  f.visibility.mockReturnValue("visible");
  f.delivered();
  await Promise.resolve();
  await Promise.resolve();
  expect(alert.close).not.toHaveBeenCalled();
  expect(f.getNotifications).not.toHaveBeenCalled();
});

it("does not dismiss when the profile changes during enumeration", async () => {
  const f = fixture();
  const alert = await f.add();
  const pending = Promise.withResolvers<typeof f.notifications>();
  f.getNotifications.mockReturnValue(pending.promise);
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(f.getNotifications).toHaveBeenCalledOnce());
  f.publish({ ...f.gateway.snapshot, selfUser: { id: "bob", name: "Bob" } });
  pending.resolve(f.notifications);
  await Promise.resolve();
  await Promise.resolve();
  expect(alert.close).not.toHaveBeenCalled();
  f.publish({ ...f.gateway.snapshot, selfUser: { id: "alice", name: "Alice" } });
  f.delivered();
  await Promise.resolve();
  expect(alert.close).not.toHaveBeenCalled();
});

it("preserves the alert if the profile changes while computing its fingerprint", async () => {
  const f = fixture();
  const alert = await f.add();
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(alert.data.completion.key.slice(index * 2, index * 2 + 2), 16);
  }
  const pending = Promise.withResolvers<ArrayBuffer>();
  const hash = vi.spyOn(crypto.subtle, "digest").mockReturnValueOnce(pending.promise);
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(hash).toHaveBeenCalledOnce());
  f.publish({ ...f.gateway.snapshot, selfUser: { id: "bob", name: "Bob" } });
  pending.resolve(bytes.buffer);
  await Promise.resolve();
  await Promise.resolve();
  expect(alert.close).not.toHaveBeenCalled();
});

it("does not retry failed enumeration on delivery", async () => {
  const f = fixture();
  const alert = await f.add();
  f.getNotifications.mockRejectedValueOnce(new Error("Unavailable"));
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(f.getNotifications).toHaveBeenCalledOnce());
  f.delivered();
  await Promise.resolve();
  expect(alert.close).not.toHaveBeenCalled();
  expect(f.getNotifications).toHaveBeenCalledOnce();
});

it.each(["disposed", "not presented"])(
  "preserves alerts if %s during enumeration",
  async (reason) => {
    const f = fixture();
    const alert = await f.add();
    const pending = Promise.withResolvers<typeof f.notifications>();
    f.getNotifications.mockReturnValue(pending.promise);
    let presented = true;
    f.tracker.viewed(completion, () => presented);
    await vi.waitFor(() => expect(f.getNotifications).toHaveBeenCalledOnce());
    if (reason === "disposed") {
      f.tracker.dispose();
    } else {
      presented = false;
    }
    pending.resolve(f.notifications);
    await Promise.resolve();
    await Promise.resolve();
    expect(alert.close).not.toHaveBeenCalled();
  },
);

it.each([100, 1100])(
  "matches a %i-character identity despite a truncated display tag",
  async (length) => {
    const f = fixture();
    const runId = "r".repeat(length);
    const alert = await f.add({ runId });
    alert.tag = `openclaw-agent-finished-${runId.slice(0, 80)}`;
    f.tracker.viewed({ ...completion, runId }, () => true);
    await vi.waitFor(() => expect(alert.close).toHaveBeenCalledOnce());
  },
);
