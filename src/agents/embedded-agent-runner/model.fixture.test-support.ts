import { expect, vi } from "vitest";
import { isPathInside } from "../../infra/path-guards.js";
import * as pluginDiscovery from "../../plugins/discovery.js";
import * as authProfileStore from "../auth-profiles/store-runtime.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.types.js";

export function guardModelFixtureAuth(root: string) {
  const violations: Array<string | undefined> = [];
  const loadAuthProfileStoreForRuntimeAsync = authProfileStore.loadAuthProfileStoreForRuntimeAsync;
  const spy = vi
    .spyOn(authProfileStore, "loadAuthProfileStoreForRuntimeAsync")
    .mockImplementation(async (dir, options) => {
      if (!dir || !isPathInside(root, dir)) {
        violations.push(dir);
        throw new Error("Auth profile request escaped the model fixture");
      }
      if (options?.readOnly !== true) {
        violations.push(dir);
        throw new Error("Model fixture auth request must be read-only");
      }
      return loadAuthProfileStoreForRuntimeAsync(dir, options);
    });
  return { spy, verify: () => expect(violations).toEqual([]) };
}

export function guardModelFixtureWorkspace(root: string) {
  const violations: string[] = [];
  const discoverOpenClawPlugins = pluginDiscovery.discoverOpenClawPlugins;
  const spy = vi.spyOn(pluginDiscovery, "discoverOpenClawPlugins").mockImplementation((params) => {
    if (params.workspaceDir && !isPathInside(root, params.workspaceDir)) {
      violations.push(params.workspaceDir);
      throw new Error("Workspace discovery escaped the model fixture");
    }
    return discoverOpenClawPlugins(params);
  });
  return { spy, verify: () => expect(violations).toEqual([]) };
}

export function createEmptyPreparedModelRuntimeFixture(
  input: Pick<
    PreparedModelRuntimeSnapshot,
    "agentDir" | "config" | "metadataSnapshot" | "createStores"
  >,
): PreparedModelRuntimeSnapshot {
  return {
    catalogOwner: undefined,
    ...input,
    activeProjectKeys: [],
    allowGatewaySubagentBinding: false,
    observationConfig: input.config,
    isCurrent: () => true,
    authModes: {},
    modelCatalog: { entries: [], routeVariants: [] },
    configuredRuntimeModels: [],
    findConfiguredRuntimeModel: () => undefined,
    inlineProviderModels: [],
  };
}
