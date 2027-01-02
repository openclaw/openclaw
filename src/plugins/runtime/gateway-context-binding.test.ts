import { expect, it, vi } from "vitest";
import { prepareGatewayContextBindingOwner } from "./gateway-context-binding-owner.js";
import * as bindings from "./gateway-context-binding.js";

it("preserves nested Gateway bindings and terminal lifetimes across module reloads", async () => {
  const gateway = vi.fn(() => undefined);
  const first = vi.fn(() => undefined);
  const second = vi.fn(() => undefined);
  const otherGateway = vi.fn(() => undefined);
  bindings.bindGatewayContextResolver(first, gateway);
  bindings.bindGatewayContextResolver(second, first);
  const owner = Object.freeze(prepareGatewayContextBindingOwner({}));
  bindings.bindGatewayContextResolver(owner, second);
  const lifetime = bindings.getGatewayContextLifetime(gateway);
  lifetime.abort();
  vi.resetModules();
  const reloaded = await import("./gateway-context-binding.js");

  expect(reloaded.hasGatewayContextOwner(owner, gateway)).toBe(true);
  expect(reloaded.hasGatewayContextOwner(owner, otherGateway)).toBe(false);
  expect(reloaded.clearGatewayContextResolver(owner)).toBe(true);
  expect(bindings.getGatewayContextResolver(owner)).toBeUndefined();
  reloaded.bindGatewayContextResolver(owner, second);
  expect(bindings.hasGatewayContextOwner(owner, gateway)).toBe(true);
  for (const resolver of [gateway, first, second, otherGateway]) {
    expect(resolver).not.toHaveBeenCalled();
  }
  expect(reloaded.getGatewayContextLifetime(gateway)).toBe(lifetime);
  expect(reloaded.getGatewayContextLifetime(gateway).signal.aborted).toBe(true);
  expect(reloaded.getGatewayContextLifetime(otherGateway).signal.aborted).toBe(false);
});

it("keeps warmed ownership current when resolver bindings change", () => {
  const gateway = () => undefined;
  const otherGateway = () => undefined;
  const parent = () => undefined;
  const nested = () => undefined;
  const owner = {};
  const sibling = {};

  bindings.bindGatewayContextResolver(parent, gateway);
  bindings.bindGatewayContextResolver(nested, parent);
  bindings.bindGatewayContextResolver(owner, nested);
  bindings.bindGatewayContextResolver(sibling, otherGateway);
  expect(bindings.hasGatewayContextOwner(owner, gateway)).toBe(true);
  expect(bindings.hasGatewayContextOwner(sibling, otherGateway)).toBe(true);

  bindings.bindGatewayContextResolver(gateway, otherGateway);
  expect(bindings.hasGatewayContextOwner(owner, gateway)).toBe(false);
  expect(bindings.hasGatewayContextOwner(owner, otherGateway)).toBe(true);

  bindings.bindGatewayContextResolver(parent, nested);
  expect(bindings.getCanonicalGatewayContextResolver(nested)).toBeUndefined();
  expect(bindings.hasGatewayContextOwner(owner, otherGateway)).toBe(false);
  expect(bindings.hasGatewayContextOwner(sibling, otherGateway)).toBe(true);

  expect(bindings.clearGatewayContextResolver(parent)).toBe(true);
  expect(bindings.hasGatewayContextOwner(owner, parent)).toBe(true);
  expect(bindings.hasGatewayContextOwner(owner, otherGateway)).toBe(false);

  bindings.bindGatewayContextResolver(owner, otherGateway);
  expect(bindings.hasGatewayContextOwner(owner, parent)).toBe(false);
  expect(bindings.hasGatewayContextOwner(owner, otherGateway)).toBe(true);
  expect(bindings.clearGatewayContextResolver(owner)).toBe(true);
  expect(bindings.hasGatewayContextOwner(owner, otherGateway)).toBe(false);
});

it("skips resolver binding reads across warmed, interleaved owner checks", () => {
  const first = () => undefined;
  const second = () => undefined;
  const nested = () => undefined;
  const firstOwner = {};
  const secondOwner = {};
  bindings.bindGatewayContextResolver(nested, first);
  bindings.bindGatewayContextResolver(firstOwner, nested);
  bindings.bindGatewayContextResolver(secondOwner, second);
  expect(bindings.hasGatewayContextOwner(firstOwner, first)).toBe(true);
  expect(bindings.hasGatewayContextOwner(secondOwner, second)).toBe(true);

  const read = vi.spyOn(Object, "getOwnPropertyDescriptor");
  try {
    expect(bindings.hasGatewayContextOwner(firstOwner, first)).toBe(true);
    expect(bindings.hasGatewayContextOwner(secondOwner, first)).toBe(false);
    expect(bindings.hasGatewayContextOwner(secondOwner, second)).toBe(true);
    expect(bindings.hasGatewayContextOwner(firstOwner, second)).toBe(false);
    expect(
      read.mock.calls.filter(
        ([target]) => target === first || target === second || target === nested,
      ),
    ).toEqual([]);
  } finally {
    read.mockRestore();
  }
});
