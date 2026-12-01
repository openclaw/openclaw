import { describe, expect, it } from "vitest";
import { createCronTool } from "./cron-tool.js";

describe("automations execution budget", () => {
  it("publishes the run wait plus the Gateway enqueue allowance", () => {
    const tool = createCronTool();
    expect(tool.getExecutionTimeoutMs?.({ action: "run", timeoutMs: 10_000 })).toBe(70_000);
    expect(tool.getExecutionTimeoutMs?.({ action: "run" })).toBe(120_000);
    expect(tool.getExecutionTimeoutMs?.({ action: "run", timeoutMs: 900_000 })).toBe(660_000);
  });

  it("leaves actions that do not wait on the Gateway without a budget", () => {
    const tool = createCronTool();
    expect(tool.getExecutionTimeoutMs?.({ action: "list" })).toBeUndefined();
    expect(tool.getExecutionTimeoutMs?.(undefined)).toBeUndefined();
  });
  it("never throws for an invalid timeout while the watchdog resolves the budget", () => {
    const tool = createCronTool();
    for (const timeoutMs of [0, -1, 1.5, "soon"]) {
      expect(() =>
        tool.getExecutionTimeoutMs?.({ action: "run", timeoutMs }),
      ).not.toThrow();
    }
  });
});
