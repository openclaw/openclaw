import { expect, it, vi } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import { useSandboxRegistryState } from "./registry.test-support.js";

useSandboxRegistryState("sandbox-runtime-retirement-");

it("declines competing active uses without waiting on the requester's own leases", async () => {
  using first = await acquireSandboxRuntimeUse({ scopeKey: "scope", workspaceDir: "/workspace" });
  using second = await acquireSandboxRuntimeUse({ scopeKey: "scope", workspaceDir: "/workspace" });
  const remove = vi.fn(async () => {});
  expect(await first.retireUnused(remove)).toBe(false);
  expect(await second.retireUnused(remove)).toBe(false);
  expect(remove).not.toHaveBeenCalled();
});

it("blocks a concurrent entrant only until the committed removal releases custody", async () => {
  using first = await acquireSandboxRuntimeUse({ scopeKey: "scope", workspaceDir: "/workspace" });
  const entered = createDeferredCore();
  const finish = createDeferredCore();
  const removing = first.retireUnused(async (assertCurrent) => {
    assertCurrent();
    entered.resolve();
    await finish.promise;
    assertCurrent();
  });
  await entered.promise;
  let acquired = false;
  const entering = acquireSandboxRuntimeUse({ workspaceDir: "/workspace" }).then((use) => {
    acquired = true;
    return use;
  });
  try {
    await Promise.resolve();
    expect(acquired).toBe(false);
  } finally {
    finish.resolve();
  }
  expect(await removing).toBe(true);
  using next = await entering;
  expect(acquired).toBe(true);
  expect(await next.retireUnused(async () => {})).toBe(false);
});

it("rejects authority lost during removal and releases waiting users in finally", async () => {
  const first = await acquireSandboxRuntimeUse({ workspaceDir: "/workspace" });
  const entered = createDeferredCore();
  const finish = createDeferredCore();
  const removing = first.retireUnused(async (assertCurrent) => {
    entered.resolve();
    await finish.promise;
    assertCurrent();
  });
  const rejected = expect(removing).rejects.toThrow("lost its sole runtime use");
  await entered.promise;
  const entering = acquireSandboxRuntimeUse({ workspaceDir: "/workspace" });
  first[Symbol.dispose]();
  finish.resolve();
  await rejected;
  using next = await entering;
  expect(await first.retireUnused(async () => {})).toBe(false);
  expect(await next.retireUnused(async (assertCurrent) => assertCurrent())).toBe(true);
});
