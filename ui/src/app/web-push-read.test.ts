/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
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
  vi.useRealTimers();
  if (original) {
    Object.defineProperty(navigator, "serviceWorker", original);
  } else {
    Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

function fixture() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const notifications: Array<{ tag: string; data: unknown; close: ReturnType<typeof vi.fn> }> = [];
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
  const add = (patch = {}, profileId = "alice") => {
    const identity = { ...completion, ...patch };
    const notification = {
      tag: `openclaw-agent-finished-${identity.runId}`,
      data: { completion: { ...identity, profileId } },
      close: vi.fn(),
    };
    notifications.push(notification);
    return notification;
  };
  const delivered = () =>
    worker.dispatchEvent(
      new MessageEvent("message", { data: { type: "openclaw-completion-delivered" } }),
    );
  return { ...source, tracker, add, delivered, getNotifications, notifications, visibility };
}

it("dismisses only the exact viewed completion, preserving unread, other-profile and legacy alerts", async () => {
  const f = fixture();
  const read = f.add();
  const untouched = [
    f.add({ runId: "newer" }),
    f.add({ sessionKey: "other" }),
    f.add({ messageId: "commentary" }),
    f.add({}, "bob"),
  ];
  const legacy = { tag: read.tag, data: {}, close: vi.fn() };
  f.notifications.push(legacy);
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(read.close).toHaveBeenCalledOnce());
  for (const notification of [...untouched, legacy]) {
    expect(notification.close).not.toHaveBeenCalled();
  }
});

it("leaves later arrivals untouched without retaining receipts or delivery listeners", async () => {
  const f = fixture();
  f.tracker.viewed(completion, () => true);
  await vi.waitFor(() => expect(f.getNotifications).toHaveBeenCalledOnce());
  await Promise.resolve();
  const late = f.add();
  f.delivered();
  document.dispatchEvent(new Event("visibilitychange"));
  await Promise.resolve();
  expect(late.close).not.toHaveBeenCalled();
  expect(f.getNotifications).toHaveBeenCalledOnce();
});

it("does not admit hidden or no-longer-presented replies", async () => {
  const f = fixture();
  const alert = f.add();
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
  const alert = f.add();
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

it("does not retry failed enumeration on delivery", async () => {
  const f = fixture();
  const alert = f.add();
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
    const alert = f.add();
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
    const alert = f.add({ runId });
    alert.tag = `openclaw-agent-finished-${runId.slice(0, 80)}`;
    f.tracker.viewed({ ...completion, runId }, () => true);
    await vi.waitFor(() => expect(alert.close).toHaveBeenCalledOnce());
  },
);
