import { describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import { projectHelloFeatures } from "./hello-feature-catalog.js";

describe("hello feature catalog", () => {
  const optIn = GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG;
  const full = { methods: ["agent"], events: ["chat"], capabilities: ["profile-binding"] };

  it("does not alter a legacy hello", () => {
    expect(projectHelloFeatures(undefined, full)).toBe(full);
  });

  it("omits only an exact catalog match with explicit opt-in", () => {
    const first = projectHelloFeatures([optIn], full);
    expect(first).toMatchObject(full);
    expect(first.catalogRevision).toMatch(/^[\w-]{43}$/);
    const known = `${optIn}:${first.catalogRevision}`;
    expect(projectHelloFeatures([known], full)).toBe(full);
    expect(projectHelloFeatures([optIn, known], full)).toEqual({
      methods: [],
      events: [],
      catalogRevision: first.catalogRevision,
      catalogUnchanged: true,
    });
    for (const changed of [{ methods: [] }, { events: [] }, { capabilities: [] }]) {
      expect(
        projectHelloFeatures([optIn, known], { ...full, ...changed }).catalogRevision,
      ).not.toBe(first.catalogRevision);
    }
  });
});
