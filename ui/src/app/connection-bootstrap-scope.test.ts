import { expect, it, onTestFinished, vi } from "vitest";
import {
  createConnectionBootstrapCoordinator,
  ownsPendingReconnectReply,
  pendingReconnectDispatch,
} from "./connection-bootstrap.ts";

it.each(["unknown until hydration", "roster reset before hydration"] as const)(
  "does not hand a reconnect hold to a replacement physical session: %s",
  async (scenario) => {
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    const client = {};
    const pane = {};
    const host = {};
    let runId = "old-run";
    let currentId: string | null = scenario === "unknown until hydration" ? null : "original";
    let rosterId: string | null = scenario === "unknown until hydration" ? null : "original";
    coordinator.setForegroundRoute("agent:main:current");
    coordinator.setForegroundPane(pane, {
      sessionKey: "agent:main:current",
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => runId,
      replyScope: () => ({
        ownerKey: "account",
        sessionId: currentId ?? rosterId,
        rosterSessionId: rosterId,
      }),
      unattemptedSend: () => true,
    });
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("models.list", read, { background: true });
    expect(ownsPendingReconnectReply(client, host, "old-run")).toBe(true);
    if (scenario === "unknown until hydration") {
      currentId = "original";
      coordinator.reconcileReply(pane);
      expect(ownsPendingReconnectReply(client, host, "old-run")).toBe(true);
      currentId = "replacement";
    } else {
      rosterId = "replacement";
    }
    runId = "replacement-run";
    coordinator.reconcileReply(pane);
    expect(ownsPendingReconnectReply(client, host, "replacement-run")).toBe(false);
    await background;
    expect(read).toHaveBeenCalledOnce();
  },
);

it("does not transfer an unknown hold when identity and run change together", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const client = {};
  const pane = {};
  const host = {};
  let runId = "old-run";
  let sessionId: string | null = null;
  coordinator.setForegroundRoute("agent:main:current");
  coordinator.setForegroundPane(pane, {
    sessionKey: "agent:main:current",
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => runId,
    replyScope: () => ({ ownerKey: "account", sessionId }),
    unattemptedSend: () => true,
  });
  coordinator.prioritizeReconnect(client);
  coordinator.synchronize({ client, connected: true });
  const read = vi.fn(async () => {});
  const background = coordinator.run("models.list", read, { background: true });
  expect(ownsPendingReconnectReply(client, host, "old-run")).toBe(true);
  sessionId = "replacement";
  runId = "new-run";
  coordinator.reconcileReply(pane);
  expect(ownsPendingReconnectReply(client, host, "new-run")).toBe(false);
  await background;
  expect(read).toHaveBeenCalledOnce();
});

it("hands off when the original run was already bound to the same physical session", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const client = {};
  const pane = {};
  const host = {};
  let runId = "old-run";
  let sessionId: string | null = null;
  coordinator.setForegroundRoute("agent:main:current");
  coordinator.setForegroundPane(pane, {
    sessionKey: "agent:main:current",
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => runId,
    replyScope: () => ({ ownerKey: "account", sessionId }),
    unattemptedSend: () => true,
  });
  coordinator.prioritizeReconnect(client);
  coordinator.synchronize({ client, connected: true });
  const read = vi.fn(async () => {});
  const background = coordinator.run("models.list", read, { background: true });
  sessionId = "original";
  coordinator.reconcileReply(pane);
  expect(ownsPendingReconnectReply(client, host, "old-run")).toBe(true);
  runId = "next-run";
  coordinator.reconcileReply(pane);
  expect(ownsPendingReconnectReply(client, host, "next-run")).toBe(true);
  expect(read).not.toHaveBeenCalled();
  coordinator.setForegroundRoute(null);
  await background;
  expect(read).toHaveBeenCalledOnce();
});

it.each(["original", "replacement"])(
  "preserves known identity across an unidentified successor until %s is observed",
  async (restored) => {
    const coordinator = createConnectionBootstrapCoordinator();
    onTestFinished(() => coordinator.reset());
    const client = {};
    const host = {};
    let runId = "first";
    let sessionId: string | null = "original";
    coordinator.setForegroundRoute("agent:main:current");
    coordinator.setForegroundPane(host, {
      sessionKey: "agent:main:current",
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => runId,
      replyScope: () => ({ ownerKey: "account", sessionId }),
      unattemptedSend: () => true,
    });
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
    const read = vi.fn(async () => {});
    const background = coordinator.run("config.get", read, { background: true });
    const first = pendingReconnectDispatch(client)!;
    sessionId = null;
    runId = "successor";
    coordinator.reconcileReply(host);
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    sessionId = restored;
    coordinator.reconcileReply(host);
    if (restored === "original") {
      expect(ownsPendingReconnectReply(client, host, runId)).toBe(true);
      expect(read).not.toHaveBeenCalled();
      pendingReconnectDispatch(client)!.release();
      coordinator.setForegroundRoute(null);
    }
    expect(ownsPendingReconnectReply(client, host, runId)).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    await expect(first.ready).resolves.toBe(true);
    await background;
  },
);

it("does not let a retired dispatch chain release a later connection", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const client = {};
  const pane = {};
  const host = {};
  let runId = "first";
  const setPane = () => {
    coordinator.setForegroundRoute("agent:main:current");
    coordinator.setForegroundPane(pane, {
      sessionKey: "agent:main:current",
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => runId,
      replyScope: () => ({ ownerKey: "account", sessionId: "physical" }),
      unattemptedSend: () => true,
    });
    coordinator.prioritizeReconnect(client);
    coordinator.synchronize({ client, connected: true });
  };
  setPane();
  const first = pendingReconnectDispatch(client)!;
  runId = "second";
  coordinator.reconcileReply(pane);
  expect(pendingReconnectDispatch(client)?.runId).toBe("second");
  coordinator.synchronize({ client, connected: false });
  await expect(first.ready).resolves.toBe(false);
  runId = "new-connection";
  setPane();
  const replacement = pendingReconnectDispatch(client)!;
  let result: boolean | undefined;
  void replacement.ready.then((value) => {
    result = value;
  });
  first.release();
  await Promise.resolve();
  expect(result).toBeUndefined();
  replacement.release();
  await expect(replacement.ready).resolves.toBe(true);
});
