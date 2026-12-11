import { describe, expect, it } from "vitest";
import { resolveModelCatalogConnect } from "../../../packages/gateway-client/src/model-catalog-connect.js";

describe("model catalog revision negotiation", () => {
  it.each([{ caps: [] }, { caps: ["model-catalog-snapshot"] }])(
    "keeps the old connect shape: %j",
    ({ caps }) => {
      expect(
        resolveModelCatalogConnect({
          modelCatalog: {},
          get knownModelCatalogRevision(): string {
            throw new Error("legacy peer must not read the revision");
          },
          serverCapabilities: caps,
        }),
      ).not.toHaveProperty("knownModelCatalogRevision");
    },
  );

  it("sends the optional validator only when the peer advertises both capabilities", () => {
    const serverCapabilities = ["model-catalog-snapshot", "model-catalog-revision"];
    for (const knownModelCatalogRevision of ["", "a".repeat(43)]) {
      expect(
        resolveModelCatalogConnect({
          modelCatalog: {},
          knownModelCatalogRevision,
          serverCapabilities,
        }),
      ).toEqual({
        modelCatalog: {},
        knownModelCatalogRevision,
        caps: ["model-catalog-snapshot"],
      });
    }
  });
});
