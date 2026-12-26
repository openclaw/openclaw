import { setImmediate } from "node:timers/promises";
import "./server-startup-module-mocks.test-support.js";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withClientVoiceSessionSettlement } from "../talk/client-voice-session-lifecycle.js";
import { createGatewayMetadataCloseFixture } from "./server-close.metadata.test-support.js";
import { createOperatorWsClient } from "./server/ws-connection/authenticated-request-dispatch.test-support.js";
import { activate, createControlFixture } from "./talk/client-control-fixture.test-support.js";
import { registerTalkConnectionCleanup } from "./talk/session-registry.js";

it("starts Talk provider cleanup early and joins relays registered during restart-marker persistence", async ({
  signal,
}) => {
  const fixture = await createGatewayMetadataCloseFixture("talk-start-order");
  const order: string[] = [];
  const providerStarted = createDeferredCore();
  const providerRelease = createDeferredCore();
  const markerStarted = createDeferredCore();
  const markerRelease = createDeferredCore();
  const lateRelease = createDeferredCore();
  let closing: Promise<unknown> | undefined;
  try {
    const { server, kernel } = await fixture.startServer();
    const prepareGatewayClose = kernel.shutdownRuntime.prepareGatewayClose.bind(
      kernel.shutdownRuntime,
    );
    kernel.shutdownRuntime.prepareGatewayClose = ((
      ...args: Parameters<typeof prepareGatewayClose>
    ) => {
      const [hooks, ...rest] = args;
      const persist = hooks.persistRunningSessionsForRestart;
      return prepareGatewayClose(
        {
          ...hooks,
          persistRunningSessionsForRestart: async (...persistArgs) => {
            markerStarted.resolve();
            await markerRelease.promise;
            const result = await persist?.(...persistArgs);
            order.push("session-teardown-done");
            return result;
          },
        },
        ...rest,
      );
    }) as typeof prepareGatewayClose;
    const client = createOperatorWsClient();
    kernel.clients.add(client);
    const control = createControlFixture({
      connId: client.connId,
      voiceSessionId: "voice-start-order",
      withCloseSettlement: withClientVoiceSessionSettlement,
    });
    await activate(control.owner, async () => {
      order.push("talk-cleanup-started");
      providerStarted.resolve();
      await providerRelease.promise;
    });
    closing = server.close();
    await withinTest(Promise.all([providerStarted.promise, markerStarted.promise]), signal);
    expect(order).toContain("talk-cleanup-started");
    expect(order).not.toContain("session-teardown-done");
    const lateCleanup = vi.fn(() =>
      withClientVoiceSessionSettlement(async () => {
        order.push("late-relay-cleanup-started");
        await lateRelease.promise;
        order.push("late-relay-cleanup-settled");
      }),
    );
    registerTalkConnectionCleanup(client.connId, "realtime-relay", lateCleanup);
    expect(lateCleanup).not.toHaveBeenCalled();
    markerRelease.resolve();
    await setImmediate();
    expect(order).toContain("session-teardown-done");
    expect(order.indexOf("talk-cleanup-started")).toBeLessThan(
      order.indexOf("session-teardown-done"),
    );
    providerRelease.resolve();
    expect(lateCleanup).toHaveBeenCalledOnce();
    expect(order).toContain("late-relay-cleanup-started");
    lateRelease.resolve();
    await withinTest(closing, signal);
    expect(order).toContain("late-relay-cleanup-settled");
    await control.owner.close();
  } finally {
    providerRelease.resolve();
    markerRelease.resolve();
    lateRelease.resolve();
    await Promise.allSettled([closing]);
    await fixture.cleanup();
  }
});
