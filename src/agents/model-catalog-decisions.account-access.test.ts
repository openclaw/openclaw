import { expect, it } from "vitest";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createModelCatalogDecisions } from "./model-catalog-decisions.js";
import { createPreparedAccountCatalogAccess } from "./prepared-model-runtime.catalog-auth.js";

it("keeps authenticated shared access through cold account selection but honors an empty publication", async () => {
  const profileId = "openai:fixture";
  const credential = { type: "token" as const, provider: "openai", token: "synthetic-token" };
  const outcome = {
    provider: "openai",
    profileId,
    status: "ready" as const,
    modelAccessPrograms: [
      { modelId: "fixture", runtimeId: "openclaw", cyber: ["daybreak_blue"] as const },
    ],
  };
  const accountCatalog = createPreparedAccountCatalogAccess(() => true);
  const prepare = () =>
    createModelCatalogDecisions({
      cfg: {},
      agentId: "main",
      preferredProfileId: profileId,
      profileProvider: "openai",
      snapshot: { entries: [], routeVariants: [], providerOutcomes: [outcome] },
      metadataSnapshot: createPluginMetadataSnapshotFixture({ plugins: [] }),
      preparedAuthStore: { version: 1, profiles: { [profileId]: credential } },
      accountCatalog,
      isCurrent: () => true,
    });
  const cold = prepare();
  await cold.prepareSelectedAccountCatalog(() => {}, {});
  expect(cold.snapshot.providerOutcomes).toEqual([outcome]);
  await accountCatalog.acquire({
    profileId,
    credential,
    allowDiscovery: true,
    load: async () => [],
  });
  const empty = prepare();
  await empty.prepareSelectedAccountCatalog(() => {}, {});
  expect(empty.snapshot.providerOutcomes).toEqual([]);
});

it("keeps refresh failures live through the selected-account pending filter", () => {
  const failures: { acquisition: "provider"; provider: string }[] = [];
  // Same shape as the catalog reporter: status fields are live getters on retained inventory.
  const snapshot = {
    entries: [],
    routeVariants: [],
    pendingProviders: ["anthropic"],
    get refreshFailures() {
      return failures.length ? [...failures] : undefined;
    },
    get refreshFailed() {
      return failures.length ? true : undefined;
    },
  };
  const decisions = createModelCatalogDecisions({
    cfg: {},
    agentId: "main",
    preferredProfileId: "openai:fixture",
    profileProvider: "openai",
    snapshot,
    metadataSnapshot: createPluginMetadataSnapshotFixture({ plugins: [] }),
    preparedAuthStore: { version: 1, profiles: {} },
    isCurrent: () => true,
  });
  expect(decisions.snapshot.refreshFailed).toBeUndefined();
  failures.push({ acquisition: "provider", provider: "openai" });
  expect(decisions.snapshot).toMatchObject({
    refreshFailed: true,
    refreshFailures: [{ acquisition: "provider", provider: "openai" }],
  });
  failures.length = 0;
  expect(decisions.snapshot.refreshFailures).toBeUndefined();
  expect(decisions.snapshot.refreshFailed).toBeUndefined();
});
