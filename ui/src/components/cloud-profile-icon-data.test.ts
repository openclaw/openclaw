import { describe, expect, it } from "vitest";
import { cloudProfileLabel } from "./cloud-profile-icon-data.ts";

describe("cloudProfileLabel", () => {
  it("names a profile saved under its backend id after the provider", () => {
    expect(
      cloudProfileLabel({ id: "hetzner", providerId: "crabbox", providerDisplayId: "hetzner" }),
    ).toBe("Hetzner");
    expect(
      cloudProfileLabel({ id: "gcp", providerId: "crabbox", providerDisplayId: "google" }),
    ).toBe("Google Cloud");
  });

  it("keeps operator-chosen profile names", () => {
    expect(
      cloudProfileLabel({ id: "build-box", providerId: "crabbox", providerDisplayId: "aws" }),
    ).toBe("build-box");
    expect(cloudProfileLabel({ id: "crabbox", providerId: "crabbox" })).toBe("crabbox");
  });
});
