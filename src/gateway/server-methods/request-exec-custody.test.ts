import { expect, it } from "vitest";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createMemoryOperatorClient } from "./memory-provider.test-support.js";
import { withGatewayRequestExecCustody } from "./request-exec-custody.js";

it("fences a standalone request after its recorded requester loses access", async () => {
  const context = createDirectChatContext({ getRuntimeConfig: () => ({}) });
  const release = Promise.withResolvers<void>();
  const begin = (profileId: string) => {
    const entered = Promise.withResolvers<() => void>();
    const client = createMemoryOperatorClient(["operator.admin"]);
    client.authenticatedUserProfile = {
      profileId,
      displayName: profileId,
      hasAvatar: false,
      updatedAt: 1,
    };
    const result = withGatewayRequestExecCustody(
      { req: { type: "req", id: profileId, method: "plugins.sessionAction" }, client },
      async (assertCurrent) => {
        entered.resolve(assertCurrent);
        await release.promise;
        assertCurrent();
      },
    );
    void result.catch(() => {});
    return { entered: entered.promise, result };
  };
  const removed = begin("removed");
  const unaffected = begin("unaffected");
  const [assertRemoved, assertUnaffected] = await Promise.all([
    removed.entered,
    unaffected.entered,
  ]);
  try {
    await stopWorkStartedBy(context, { profileId: "removed", stopReason: "access-reduced" });
    expect(assertRemoved).toThrow();
    expect(assertUnaffected).not.toThrow();
  } finally {
    release.resolve();
  }
  await expect(removed.result).rejects.toThrow();
  await expect(unaffected.result).resolves.toBeUndefined();
});
