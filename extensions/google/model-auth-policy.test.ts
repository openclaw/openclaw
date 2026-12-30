import { describe, expect, it } from "vitest";
import { resolveModelAuthPolicy } from "./provider-policy-api.js";

describe("Google model authentication policy", () => {
  it.each([
    "image-generation",
    "music-generation",
    "video-generation",
    "embedding",
    "audio",
    "video",
    "decision",
  ])("rejects the Google AI Ultra plan sign-in for %s", (capability) => {
    expect(resolveModelAuthPolicy({ provider: "google", mode: "oauth", capability })).toEqual({
      authRequirement: "api-key",
      compatible: false,
      incompatibilityReason: expect.stringContaining("Google AI Ultra plan sign-in"),
    });
  });

  it("keeps chat on the plan sign-in", () => {
    expect(resolveModelAuthPolicy({ provider: "google", mode: "oauth" })).toBeUndefined();
  });

  it("keeps image understanding on the plan sign-in", () => {
    expect(
      resolveModelAuthPolicy({ provider: "google", mode: "oauth", capability: "image" }),
    ).toBeUndefined();
  });

  it.each(["web-search"])("keeps %s on the plan sign-in", (capability) => {
    expect(
      resolveModelAuthPolicy({ provider: "google", mode: "oauth", capability }),
    ).toBeUndefined();
  });

  it.each(["api-key", "token"] as const)("keeps %s credentials for generation", (mode) => {
    expect(
      resolveModelAuthPolicy({ provider: "google", mode, capability: "image-generation" }),
    ).toBeUndefined();
  });

  it.each(["google-vertex", "google-gemini-cli"])("leaves %s sign-ins alone", (provider) => {
    expect(
      resolveModelAuthPolicy({ provider, mode: "oauth", capability: "image-generation" }),
    ).toBeUndefined();
  });
});
