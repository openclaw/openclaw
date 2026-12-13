import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { createChannelIngressQueue } from "../channels/message/ingress-queue.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import * as stateRead from "../state/openclaw-state-db-readonly.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
} from "./test-helpers.server.js";

installGatewayTestHooks({ scope: "suite" });

it("returns passive health, clean session descriptions, and PR subscription acknowledgments before SQLite work finishes", async ({
  signal,
}) => {
  vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "0");
  const token = "resident-rpc-proof-token";
  const key = "agent:main:resident";
  const otherKey = "agent:main:dirty";
  for (const sessionKey of [key, otherKey]) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey },
      {
        sessionId: sessionKey,
        updatedAt: 1,
        label: sessionKey,
      },
    );
  }

  const { collectGatewayHealthSnapshot } = await import("./health/collector.js");
  const collector = vi.mocked(collectGatewayHealthSnapshot);
  const originalCollector = collector.getMockImplementation()!;
  const actual =
    await vi.importActual<typeof import("./health/collector.js")>("./health/collector.js");
  collector.mockImplementation(actual.collectGatewayHealthSnapshot);
  const gateway = await createGatewaySuiteHarness({
    serverOptions: { bind: "loopback", auth: { mode: "token", token } },
  });
  try {
    await gateway.server.startupSettled;
    const ws = await gateway.openWs();
    await connectOk(ws, { token, scopes: ["operator.read"] });
    const describe = () => rpcReq(ws, "sessions.describe", { key }, signal);
    const subscribe = () =>
      rpcReq(ws, "controlUi.sessionPullRequests.subscribe", { sessionKeys: [key] }, signal);
    const subscription = await subscribe();
    expect(subscription.ok, JSON.stringify(subscription.error)).toBe(true);
    expect(subscription.payload).toEqual({ subscribed: true });
    const warm = await describe();
    expect(warm).toMatchObject({ ok: true, payload: { session: { key, label: key } } });

    const held = createDeferred();
    const stalled: Array<() => void> = [];
    const post = vi.spyOn(Worker.prototype, "postMessage");
    Worker.prototype.postMessage = function (this: Worker, ...args) {
      const request: unknown = args[0];
      const kind = isRecord(request) && isRecord(request.input) ? request.input.kind : undefined;
      if (kind === "session-row-facts" || kind === "session-target-inventory") {
        stalled.push(() => this.postMessage(...args));
        if (kind === "session-row-facts") {
          held.resolve();
        }
        return;
      }
      Reflect.apply(post, this, args);
    };
    try {
      sessionChanges.emit({
        agentId: "main",
        sessionKey: otherKey,
        storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
        factsInvalidated: true,
      });
      await withinTest(held.promise, signal);
      const reply = await withinTest(describe(), signal);
      expect(reply.ok).toBe(true);
      expect(reply.payload).toEqual(warm.payload);
      const ack = await withinTest(subscribe(), signal);
      expect(ack).toMatchObject({ ok: true, payload: { subscribed: true } });
    } finally {
      post.mockRestore();
      for (const resume of stalled) {
        resume();
      }
    }
    expect((await describe()).payload).toEqual(warm.payload);

    const health = (probe = false) => rpcReq(ws, "health", { probe }, signal);
    const published = await health(true);
    expect(published.ok, JSON.stringify(published.error)).toBe(true);
    expect(published.payload).toHaveProperty("sessions");
    expect(published.payload?.ts).toBeGreaterThan(0);
    const ingress = createChannelIngressQueue<{ text: string }>({
      channelId: "telegram",
      accountId: "synthetic",
    });
    await ingress.enqueue("queued", { text: "synthetic" });
    const claim = await ingress.claim("queued", { ownerId: "fixture" });
    if (!claim) {
      throw new Error("Expected an ingress claim for the synthetic event");
    }
    await ingress.fail(claim, { reason: "handler-error", failedAt: 50_000 });
    const reading = createDeferred();
    const release = createDeferred();
    const execute = stateRead.executeExistingOpenClawStateRead;
    const read = vi
      .spyOn(stateRead, "executeExistingOpenClawStateRead")
      .mockImplementation(async (...args) => {
        if (args[1].type === "channelIngress.health") {
          reading.resolve();
          await release.promise;
        }
        return execute(...args);
      });
    const probe = health(true);
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          reading.promise,
          probe,
          "Health probe did not read ingress SQLite",
        ),
        signal,
      );
      const passive = await withinTest(health(), signal);
      expect(passive).toMatchObject({
        ok: true,
        payload: { coreReady: expect.any(Boolean) },
      });
      expect(passive.payload?.ts).toBeGreaterThan(0);
      expect(passive.payload?.deliveryQueues).toEqual(published.payload?.deliveryQueues);
    } finally {
      release.resolve();
      await Promise.allSettled([probe]);
      read.mockRestore();
    }
    const refreshed = await probe;
    const healthy = await health();
    expect(healthy).toMatchObject({
      ok: true,
      payload: {
        deliveryQueues: { ingressFailed: [{ count: 1 }] },
      },
    });
    expect(healthy.payload?.deliveryQueues).toEqual(refreshed.payload?.deliveryQueues);
  } finally {
    await gateway.close();
    collector.mockImplementation(originalCollector);
  }
});
