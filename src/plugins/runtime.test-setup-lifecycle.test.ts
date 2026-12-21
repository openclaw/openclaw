import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { PluginRegistry } from "./registry.js";
import {
  createPluginRegistryOwner,
  getActivePluginRegistry,
  setActivePluginRegistry,
} from "./runtime.js";

const owners: Array<ReturnType<typeof createPluginRegistryOwner>> = [];

afterAll(async () => {
  for (const owner of owners.toReversed()) {
    await owner.close();
  }
});

describe("runtime setup case-owned registry cleanup", () => {
  let caseRegistry: PluginRegistry | undefined;

  it("creates an owner within the case", () => {
    caseRegistry = createEmptyPluginRegistry();
    setActivePluginRegistry(caseRegistry);
    owners.push(createPluginRegistryOwner(caseRegistry));
    expect(getActivePluginRegistry()).toBe(caseRegistry);
  });

  it("restores the default registry after a case-created owner", () => {
    expect(caseRegistry).toBeDefined();
    expect(getActivePluginRegistry()).not.toBeNull();
    expect(getActivePluginRegistry()).not.toBe(caseRegistry);
  });
});

describe("runtime setup suite-owned registry cleanup", () => {
  let suiteRegistry: PluginRegistry;
  let replacementRegistry: PluginRegistry | undefined;

  beforeAll(() => {
    suiteRegistry = createEmptyPluginRegistry();
    setActivePluginRegistry(suiteRegistry);
    owners.push(createPluginRegistryOwner(suiteRegistry));
  });

  it("uses the owner created before the suite", () => {
    expect(getActivePluginRegistry()).toBe(suiteRegistry);
  });

  it("preserves that same owner across case cleanup", () => {
    expect(getActivePluginRegistry()).toBe(suiteRegistry);
  });

  it("replaces the suite owner within a case", () => {
    replacementRegistry = createEmptyPluginRegistry();
    setActivePluginRegistry(replacementRegistry);
    owners.push(createPluginRegistryOwner(replacementRegistry));
    expect(getActivePluginRegistry()).toBe(replacementRegistry);
  });

  it("restores the default instead of retaining the replacement owner", () => {
    expect(replacementRegistry).toBeDefined();
    expect(getActivePluginRegistry()).not.toBeNull();
    expect(getActivePluginRegistry()).not.toBe(replacementRegistry);
    expect(getActivePluginRegistry()).not.toBe(suiteRegistry);
  });
});
