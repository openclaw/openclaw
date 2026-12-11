import { expect, it, vi } from "vitest";
import { createSessionEventSubscriptionOwner } from "./session-event-subscription.ts";
import type { SessionConnectionScope } from "./session-types.ts";

it("serializes view replacement behind admission and leaves unchanged views alone", async () => {
  const first = Promise.withResolvers<{ subscribed: true }>();
  const request = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ subscribed: true });
  const scope = { epoch: 1, client: { request } } as unknown as SessionConnectionScope;
  let eventSessionKeys: string[] | null = ["child", "parent"];
  const owner = createSessionEventSubscriptionOwner({
    eventParams: () => (eventSessionKeys ? { eventSessionKeys } : {}),
    isCurrent: () => true,
    retryDelayMs: () => null,
    onError: vi.fn(),
  });
  const admission = owner.ensure(scope);
  eventSessionKeys = null;
  void owner.ensure(scope);
  expect(request).toHaveBeenCalledTimes(1);
  first.resolve({ subscribed: true });
  await admission;
  await owner.ensure(scope);
  expect(request.mock.calls.map((args) => args[1])).toEqual([
    { eventSessionKeys: ["child", "parent"] },
    {},
  ]);
  owner.dispose();
});

it("does not replace the observer while a send owns the connection", async () => {
  const request = vi.fn().mockResolvedValue({ subscribed: true });
  const scope = { epoch: 7, client: { request } } as unknown as SessionConnectionScope;
  let keys = ["one"];
  let sending = false;
  const owner = createSessionEventSubscriptionOwner({
    eventParams: () => ({ eventSessionKeys: keys }),
    deferRebind: () => sending,
    isCurrent: () => true,
    retryDelayMs: () => null,
    onError: vi.fn(),
  });
  await owner.ensure(scope);
  sending = true;
  keys = ["two"];
  await owner.ensure(scope);
  expect(request).toHaveBeenCalledTimes(1);
  sending = false;
  await owner.ensure(scope);
  expect(request.mock.calls.at(-1)?.[1]).toEqual({ eventSessionKeys: ["two"] });
  owner.dispose();
});

it("retains the legacy broad request without a filter provider", async () => {
  const request = vi.fn().mockResolvedValue({ subscribed: true });
  const scope = { epoch: 1, client: { request } } as unknown as SessionConnectionScope;
  const owner = createSessionEventSubscriptionOwner({
    isCurrent: () => true,
    retryDelayMs: () => null,
    onError: vi.fn(),
  });
  await owner.ensure(scope);
  await owner.ensure(scope);
  expect(request.mock.calls.map((call) => call[1])).toEqual([{}]);
  owner.dispose();
});
