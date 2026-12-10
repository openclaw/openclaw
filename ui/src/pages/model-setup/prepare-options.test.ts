import { describe, expect, it } from "vitest";
import { candidate, detection as emptyDetection } from "./model-setup-first-run.test-support.ts";
import {
  findPreparedModelCandidate,
  listModelSetupPrepareOptions,
  preparedModelActivation,
} from "./prepare-options.ts";

function detection(
  candidates: typeof emptyDetection.candidates,
  prepareOptions: typeof emptyDetection.prepareOptions,
) {
  return { ...emptyDetection, candidates, prepareOptions };
}

describe("model setup prepare options", () => {
  it.each([{ prepareOptions: undefined }, { prepareOptions: [] }])(
    "does not invent preparation choices when discovery returns $prepareOptions",
    ({ prepareOptions }) => {
      expect(listModelSetupPrepareOptions(detection([], prepareOptions))).toEqual([]);
    },
  );

  it.each([undefined, "utility"] as const)(
    "encodes prepared activation for target %s",
    (modelTarget) => {
      const choiceId = "vendor/local:v1%beta?x#y";
      const kind = "provider-auto:vendor%2Flocal%3Av1%25beta%3Fx%23y";
      const option = { id: choiceId, brandId: "vendor", label: "Vendor Local", modelTarget };
      const activation = preparedModelActivation(option, "vendor/model");
      expect(activation).toEqual(
        modelTarget
          ? { kind, modelRef: "vendor/model", modelTarget: "utility" }
          : { kind, modelRef: "vendor/model" },
      );
      const prepared = candidate(kind, "vendor/model", true);
      const result = detection([prepared], [option]);

      expect(listModelSetupPrepareOptions(result)).toEqual([]);
      expect(findPreparedModelCandidate(result, choiceId)).toEqual(prepared);
    },
  );

  it("does not treat raw reserved choice ids as canonical kinds", () => {
    const result = detection([candidate("provider-auto:local/provider%beta", "local/model")], []);
    expect(findPreparedModelCandidate(result, "local/provider%beta")).toBeUndefined();
  });

  it.each([
    { credentials: true, kind: "provider-auto:other-choice", id: "lmstudio-local", count: 0 },
    { credentials: false, kind: "provider-auto:lmstudio", id: "lmstudio", count: 1 },
    { credentials: true, kind: "existing-model", id: "lmstudio", count: 1, current: true },
  ] as const)(
    "offers preparation unless discovery offers another usable model ($kind)",
    ({ credentials, kind, id, count, current }) => {
      const modelRef = "lmstudio/qwen3-8b-instruct";
      const result = {
        ...detection(
          [candidate(kind, modelRef, credentials)],
          [{ id, brandId: "lmstudio", label: "LM Studio" }],
        ),
        configuredModel: current ? modelRef : undefined,
      };
      expect(listModelSetupPrepareOptions(result)).toHaveLength(count);
      expect(findPreparedModelCandidate(result, id)).toBeUndefined();
    },
  );
});
