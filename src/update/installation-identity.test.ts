import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayService } from "../daemon/service.js";
import { isNodeOnlyUpdateInstallation } from "./installation-identity.js";

// `isNodeOnlyUpdateInstallation` decides whether a node-only package install
// stays with its package installer instead of being forced into a Gateway
// release trial. It reads each platform adapter's optional
// `hasInstalledDefinition`; a missing method reads as `undefined`, which never
// satisfies the `=== false` / `=== true` checks and misroutes macOS/Windows
// installs (#213569). These cases pin that contract against the adapters the
// routing depends on.
const gateway = vi.hoisted(() => ({
  hasInstalledDefinition: undefined as GatewayService["hasInstalledDefinition"],
}));
const node = vi.hoisted(() => ({
  hasInstalledDefinition: undefined as GatewayService["hasInstalledDefinition"],
}));
const lock = vi.hoisted(() => ({ owner: undefined as unknown }));

vi.mock("../daemon/service.js", async (original) => ({
  ...(await original<typeof import("../daemon/service.js")>()),
  resolveGatewayService: () => ({ hasInstalledDefinition: gateway.hasInstalledDefinition }),
}));
vi.mock("../daemon/node-service.js", async (original) => ({
  ...(await original<typeof import("../daemon/node-service.js")>()),
  resolveNodeService: () => ({ hasInstalledDefinition: node.hasInstalledDefinition }),
}));
vi.mock("../infra/gateway-lock.js", async (original) => ({
  ...(await original<typeof import("../infra/gateway-lock.js")>()),
  readActiveGatewayLockIdentity: async () => lock.owner,
}));

beforeEach(() => {
  gateway.hasInstalledDefinition = undefined;
  node.hasInstalledDefinition = undefined;
  lock.owner = undefined;
});

describe("isNodeOnlyUpdateInstallation", () => {
  it("classifies a node-only install when the Gateway has no definition and the node does", async () => {
    gateway.hasInstalledDefinition = async () => false;
    node.hasInstalledDefinition = async () => true;

    await expect(isNodeOnlyUpdateInstallation({})).resolves.toBe(true);
  });

  it("does not classify when the Gateway has an installed definition", async () => {
    gateway.hasInstalledDefinition = async () => true;
    node.hasInstalledDefinition = async () => true;

    await expect(isNodeOnlyUpdateInstallation({})).resolves.toBe(false);
  });

  it("does not classify when the node adapter cannot confirm a definition", async () => {
    gateway.hasInstalledDefinition = async () => false;
    // Undefined is what a missing method yields; it must not be read as `true`.
    node.hasInstalledDefinition = undefined;

    await expect(isNodeOnlyUpdateInstallation({})).resolves.toBe(false);
  });

  it("does not classify while a local Gateway holds the lock", async () => {
    gateway.hasInstalledDefinition = async () => false;
    node.hasInstalledDefinition = async () => true;
    lock.owner = { pid: 1234, port: 18789 };

    await expect(isNodeOnlyUpdateInstallation({})).resolves.toBe(false);
  });
});
