import {
  getSessionBindingService,
  testing as sessionBindingTesting,
} from "openclaw/plugin-sdk/conversation-runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createTestThreadBindingManager,
  installThreadBindingLifecycleTestHooks,
} from "./thread-bindings.lifecycle.test-support.js";
import { getThreadBindingManager } from "./thread-bindings.manager.js";
import { resetThreadBindingsForTests } from "./thread-bindings.test-support.js";

const service = getSessionBindingService();
const scope = { channel: "discord", accountId: "default" };
const bind = () =>
  service.bind({
    conversation: { ...scope, conversationId: "user:123" },
    targetSessionKey: "agent:main:subagent:replacement",
    targetKind: "session",
    placement: "current",
  });

installThreadBindingLifecycleTestHooks();
beforeEach(() => sessionBindingTesting.resetSessionBindingAdaptersForTests());
afterEach(async () => {
  await resetThreadBindingsForTests();
  sessionBindingTesting.resetSessionBindingAdaptersForTests();
});

async function expectLiveAdapter() {
  expect(getThreadBindingManager("default")).not.toBeNull();
  expect(service.getCapabilities(scope).adapterAvailable).toBe(true);
  await expect(bind()).resolves.toMatchObject({
    targetSessionKey: "agent:main:subagent:replacement",
  });
}

// Two provider lifetimes overlap when a channel stop times out and a restart begins before the
// aborted attempt settles. Whichever lifetime cleans up first must not retire the other's adapter.
it.each([
  ["an aborted start that acquires after the replacement", "late"],
  ["the previous lifetime finishing cleanup after the replacement started", "previous"],
] as const)("keeps the Discord binding adapter when %s stops", async (_label, order) => {
  const first = await createTestThreadBindingManager();
  const second = await createTestThreadBindingManager();
  const [obsolete, live] = order === "late" ? [second, first] : [first, second];

  await obsolete.stop();
  await obsolete.stop();

  await expectLiveAdapter();
  expect(live.isStopping()).toBe(false);

  await live.stop();
  expect(getThreadBindingManager("default")).toBeNull();
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
});

it("starts a fresh manager once every overlapping lifetime has stopped", async () => {
  const first = await createTestThreadBindingManager();
  const second = await createTestThreadBindingManager();
  await Promise.all([first.stop(), second.stop()]);
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);

  const next = await createTestThreadBindingManager();
  try {
    await expectLiveAdapter();
  } finally {
    await next.stop();
  }
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
});
