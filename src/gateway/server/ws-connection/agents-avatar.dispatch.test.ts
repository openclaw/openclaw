import { expect, it, vi } from "vitest";
import { expectRpcFailure } from "../../rpc-frame.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
} from "./authenticated-request-dispatch.test-support.js";

it("rejects avatar generation from a read-only WebSocket operator before invoking the method", async () => {
  const generation = vi.fn();
  const harness = createDispatchTestHarness({
    extraHandlers: { "agents.avatar.generate": generation },
  });
  const client = createOperatorWsClient({ scopes: ["operator.read"] });
  await harness.dispatcher.dispatch(
    {
      type: "req",
      id: "read-only-avatar",
      method: "agents.avatar.generate",
      params: { agentId: "main", prompt: "A gardener" },
    },
    client,
  );
  expectRpcFailure(await harness.awaitResponseFrame("read-only-avatar"), { code: "FORBIDDEN" });
  expect(generation).not.toHaveBeenCalled();
});
