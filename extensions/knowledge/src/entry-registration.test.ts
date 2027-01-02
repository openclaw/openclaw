import {
  createPluginRegistryFixture,
  registerVirtualTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { expect, it } from "vitest";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { contract } from "./contract.js";
import plugin from "./index.js";

it("registers every Knowledge operation as a session action without schema errors", () => {
  const { config, registry } = createPluginRegistryFixture();
  registerVirtualTestPlugin({
    registry,
    config,
    id: manifest.id,
    name: manifest.name,
    kind: "memory",
    contracts: manifest.contracts,
    register: (api) => plugin.register(api),
  });
  expect(
    registry.registry.diagnostics.filter((diagnostic) => diagnostic.level === "error"),
  ).toEqual([]);
  expect(
    registry.registry.sessionActions
      .filter((entry) => entry.pluginId === manifest.id)
      .map((entry) => entry.action.id)
      .toSorted(),
  ).toEqual(Object.keys(contract.operations).toSorted());
});
