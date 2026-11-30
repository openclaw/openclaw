import { expect, it } from "vitest";
import { GatewayConfigSchema } from "./zod-schema.gateway.js";

it("accepts optional whole-MiB budgets without treating zero swap as unlimited", () => {
  for (const hostExec of [{}, { ramMiB: 4096 }, { swapMiB: 0 }, { ramMiB: 4096, swapMiB: 3072 }]) {
    expect(GatewayConfigSchema.parse({ resources: { hostExec } }).resources?.hostExec).toEqual(
      hostExec,
    );
  }
  for (const hostExec of [{ ramMiB: 0 }, { ramMiB: 1.5 }, { swapMiB: -1 }, { swapMiB: "auto" }]) {
    expect(GatewayConfigSchema.safeParse({ resources: { hostExec } }).success).toBe(false);
  }
});
