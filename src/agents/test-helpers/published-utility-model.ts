import { onTestFinished, vi } from "vitest";
import { createModelRuntimeChoiceOwnerFixture } from "../model-runtime-choice.test-support.js";
import * as preparedCatalog from "../prepared-model-catalog.js";

export function mockPublishedUtilityModel(provider: string, id: string, profileId: string) {
  const published = vi
    .spyOn(preparedCatalog, "getPublishedPreparedModelCatalogOwnerSnapshot")
    .mockReturnValue(
      createModelRuntimeChoiceOwnerFixture({}, undefined, {
        modelCatalog: {
          entries: [{ provider, id, name: id }],
          routeVariants: [],
          providerOutcomes: [{ provider, profileId, status: "ready", listedModelIds: [id] }],
        },
      }),
    );
  onTestFinished(() => published.mockRestore());
}
