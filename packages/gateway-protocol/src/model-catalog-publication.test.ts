import { Check } from "typebox/schema";
import { expect, it } from "vitest";
import { ConnectParamsSchema } from "./schema/frames.js";
import { validateConnectParams } from "./validator-registry.js";

const revision = "x".repeat(43);
const target = { agentId: "main" };
const connect = {
  minProtocol: 4,
  maxProtocol: 4,
  client: { id: "openclaw-control-ui", version: "test", platform: "test", mode: "webchat" },
};

it("bounds the negotiated connect revision without opening the connect schema", () => {
  const { knownModelCatalogRevision: _, ...properties } = ConnectParamsSchema.properties;
  const legacySchema = { ...ConnectParamsSchema, properties };
  expect(Check(legacySchema, { ...connect, modelCatalog: target })).toBe(true);
  expect(
    Check(legacySchema, { ...connect, modelCatalog: target, knownModelCatalogRevision: revision }),
  ).toBe(false);
  expect(
    validateConnectParams({
      ...connect,
      modelCatalog: target,
      knownModelCatalogRevision: revision,
    }),
  ).toBe(true);
  expect(
    validateConnectParams({ ...connect, modelCatalog: target, knownModelCatalogRevision: "" }),
  ).toBe(true);
  for (const token of [revision + "x", "$".repeat(43), 123]) {
    expect(
      validateConnectParams({ ...connect, modelCatalog: target, knownModelCatalogRevision: token }),
    ).toBe(false);
  }
  expect(validateConnectParams({ ...connect, modelCatalog: { ...target, extra: true } })).toBe(
    false,
  );
});
