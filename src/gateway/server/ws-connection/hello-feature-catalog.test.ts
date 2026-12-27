import { describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import type { ConnectParams } from "../../../../packages/gateway-protocol/src/index.js";
import { projectHelloFeatures, takeHelloFeatureCatalogOffer } from "./hello-feature-catalog.js";

describe("hello feature catalog", () => {
  const optIn = GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
  const full = { methods: ["agent"], events: ["chat"], capabilities: ["profile-binding"] };

  it("takes the offer without leaving handshake tokens in registered connect params", () => {
    const revision = "a".repeat(43);
    const connect = { caps: ["behavior", optIn, `${optIn}:${revision}`] } as ConnectParams;
    expect(takeHelloFeatureCatalogOffer(connect)).toBe(revision);
    expect(connect.caps).toEqual(["behavior"]);
    const suffixOnly = { caps: ["behavior", `${optIn}:${revision}`] } as ConnectParams;
    expect(takeHelloFeatureCatalogOffer(suffixOnly)).toBeUndefined();
    expect(suffixOnly.caps).toEqual(connect.caps);
  });

  it("does not alter a legacy hello", () => {
    expect(projectHelloFeatures(undefined, full)).toBe(full);
  });

  it("omits only an exact catalog match with explicit opt-in", () => {
    const first = projectHelloFeatures("", full);
    expect(first).toMatchObject(full);
    expect(first.catalogRevision).toMatch(/^[\w-]{43}$/);
    expect(projectHelloFeatures(undefined, full)).toBe(full);
    expect(projectHelloFeatures(first.catalogRevision, full)).toEqual({
      methods: [],
      events: [],
      catalogRevision: first.catalogRevision,
      catalogUnchanged: true,
    });
    expect(
      projectHelloFeatures(first.catalogRevision, {
        capabilities: full.capabilities,
        events: full.events,
        methods: full.methods,
      }).catalogUnchanged,
    ).toBe(true);
    for (const changed of [{ methods: [] }, { events: [] }, { capabilities: [] }]) {
      const actual = projectHelloFeatures(first.catalogRevision, { ...full, ...changed });
      expect(actual).toMatchObject({ ...full, ...changed });
      expect(actual.catalogUnchanged).toBeUndefined();
      expect(actual.catalogRevision).not.toBe(first.catalogRevision);
    }
  });
});
