import { expect, it } from "vitest";
import { GatewayConfigSchema } from "./zod-schema.gateway.js";

it.each(["callTimeoutMs", "agentWaitTimeoutMs"])(
  "validates the optional Gateway %s deadline",
  (key) => {
    for (const value of [undefined, 1, 2_147_000_000]) {
      expect(GatewayConfigSchema.safeParse({ [key]: value }).success).toBe(true);
    }
    for (const value of [0, -1, 1.5, 2_147_000_001, "1000", null]) {
      expect(GatewayConfigSchema.safeParse({ [key]: value }).success).toBe(false);
    }
  },
);
