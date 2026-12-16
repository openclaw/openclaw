import { afterEach, expect, it } from "vitest";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { expectCollected } from "../../test-utils/retention.js";
import { registerOwnedNativeHookRelay, testing } from "./native-hook-relay.js";

afterEach(async () => {
  await testing.clearNativeHookRelaysForTests();
});

async function completeRelayOwner(close: boolean) {
  const operation = createReplyOperation({
    sessionKey: "agent:main:relay-retention",
    sessionId: "relay-retention",
    resetTriggered: false,
  });
  const references = [new WeakRef(operation), new WeakRef(operation.abortSignal)];
  const relay = withSessionControllerOwner(operation, () =>
    registerOwnedNativeHookRelay({
      provider: "codex",
      sessionId: "relay-retention",
      runId: "relay-retention",
      allowedEvents: ["pre_tool_use"],
    }),
  );
  try {
    await relay.ready;
    await relay.drain();
  } finally {
    operation.complete();
    await operation.ownerSettlement;
  }
  if (close) {
    relay.unregister();
    await relay.drain();
    return { references, relay: undefined };
  }
  return { references, relay };
}

it.each([false, true])(
  "collects a completed reply owner with relay closed=%s",
  async (close) => {
    await withOpenClawTestState({ label: "native-hook-relay-retention" }, async () => {
      const { references, relay } = await completeRelayOwner(close);
      try {
        if (relay) {
          expect(testing.getNativeHookRelayRegistrationForTests(relay.relayId)).toBeDefined();
          expect(await testing.getNativeHookRelayBridgeRecordForTests(relay.relayId)).toBeDefined();
        }
        await expectCollected(...references);
      } finally {
        relay?.unregister();
        await relay?.drain();
      }
    });
  },
);
