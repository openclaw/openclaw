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
  const release = createDeferredCore();
  let prepare: Promise<unknown> | undefined;
  try {
    const { kernel } = await fixture.startServer();
    const prepareGatewayClose = kernel.shutdownRuntime.prepareGatewayClose.bind(kernel.shutdownRuntime);
    kernel.shutdownRuntime.prepareGatewayClose = ((...args: Parameters<typeof prepareGatewayClose>) => {
      const [hooks, ...rest] = args;
      const persist = hooks.persistRunningSessionsForRestart;
      return prepareGatewayClose(
        {
          ...hooks,
          persistRunningSessionsForRestart: async (...persistArgs) => {
            await new Promise<void>((resolve) => setImmediate(resolve));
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
      await release.promise;
    });
    const prepared = kernel.prepareClose({ exitAfterClose: false });
    prepare = prepared;
    release.resolve();
    const close = await withinTest(prepared, signal);
    expect(order).toContain("talk-cleanup-started");
    expect(order).toContain("session-teardown-done");
    expect(order.indexOf("talk-cleanup-started")).toBeLessThan(order.indexOf("session-teardown-done"));
    await control.owner.close();
    await close();
  } finally {
    release.resolve();
    await Promise.allSettled([prepare]);
    await fixture.cleanup();
  }
});
