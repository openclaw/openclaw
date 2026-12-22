import { expect, it } from "vitest";
import { degradedFunctionFailure } from "../../extensions/nvidia/failover-api.js";
import { serviceFailures } from "../../src/agents/failover/service-failures.generated.js";

it("keeps the built-in service failure rules in sync with their provider definitions", () => {
  expect(serviceFailures, "Run node scripts/generate-provider-service-failures.mts").toEqual([
    degradedFunctionFailure,
  ]);
});
