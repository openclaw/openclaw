import "./server-startup-module-mocks.test-support.js";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withClientVoiceSessionSettlement } from "../talk/client-voice-session-lifecycle.js";
import { createGatewayMetadataCloseFixture } from "./server-close.metadata.test-support.js";
import { createOperatorWsClient } from "./server/ws-connection/authenticated-request-dispatch.test-support.js";
import { activate, createControlFixture } from "./talk/client-control-fixture.test-support.js";

it("starts Talk provider cleanup before shutdown preparation finishes tearing down session state", async ({
  signal,
}) => {
  const fixture = await createGatewayMetadataCloseFixture("talk-start-order");
  const order: string[] = [];
  const providerStarted = createDeferredCore();
  const providerRelease = createDeferredCore();
  const markerRelease = createDeferredCore();
  let closing: Promise<unknown> | undefined;
  try {
    const { server, kernel } = await fixture.startServer();
    const prepareGatewayClose = kernel.shutdownRuntime.prepareGatewayClose.bind(kernel.shutdownRuntime);
    kernel.shutdownRuntime.prepareGatewayClose = ((...args: Parameters<typeof prepareGatewayClose>) => {
      const [hooks, ...rest] = args;
      const persist = hooks.persistRunningSessionsForRestart;
      return prepareGatewayClose(
        {
          ...hooks,
          persistRunningSessionsForRestart: async (...persistArgs) => {
            // Hold the restart-marker write open while the provider is closing so a
            // prematurely advanced escalation would be observable here.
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
    await withinTest(providerStarted.promise, signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The provider is still pending and the marker write is held: cleanup must
    // already have started, and it must not have reported retained work.
    expect(order).toContain("talk-cleanup-started");
    expect(order).not.toContain("session-teardown-done");
    markerRelease.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toContain("session-teardown-done");
    expect(order.indexOf("talk-cleanup-started")).toBeLessThan(order.indexOf("session-teardown-done"));
    providerRelease.resolve();
    const failure = await withinTest(closing, signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeUndefined();
    await control.owner.close();
  } finally {
    providerRelease.resolve();
    markerRelease.resolve();
    await Promise.allSettled([closing]);
    await fixture.cleanup();
  }
});
