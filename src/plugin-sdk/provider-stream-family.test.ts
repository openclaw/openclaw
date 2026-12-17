import { describe, expect, it } from "vitest";
import * as providerStreamFamily from "./provider-stream-family.js";
import * as providerStream from "./provider-stream.js";

describe("provider-stream-family compatibility exports", () => {
  it("re-exports the provider stream family builder", () => {
    expect(providerStreamFamily.buildProviderStreamFamilyHooks).toBe(
      providerStream.buildProviderStreamFamilyHooks,
    );
    expect(providerStreamFamily.buildProviderStreamFamilyHooks("moonshot-thinking")).toHaveProperty(
      "wrapStreamFn",
    );
  });
});
