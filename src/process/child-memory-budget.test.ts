import { describe, expect, it } from "vitest";
import { computeHostExecMemoryBudget } from "./child-memory.js";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

describe("computeHostExecMemoryBudget", () => {
  const stockInputs = {
    totalBytes: 61.2 * GIB,
    swapTotalBytes: 8 * GIB,
    gatewayRssBytes: 4.5 * GIB,
    reserveBytes: 0,
    memAvailableBytes: undefined,
  };

  it("reproduces the stock budget when no reserve is configured", () => {
    const budget = computeHostExecMemoryBudget(stockInputs);
    const total = stockInputs.totalBytes;
    const hostReserve = Math.max(256 * MIB, total / 8);
    const gatewayReserve = Math.max(total / 8, stockInputs.gatewayRssBytes * 1.5);
    const singleCommandAllowance = Math.min(total / 4, (total - stockInputs.gatewayRssBytes) / 2);
    const expected = Math.max(
      1,
      Math.floor(Math.max(total - hostReserve - gatewayReserve, singleCommandAllowance)),
    );
    expect(budget.memoryBytes).toBe(Math.floor(expected / MIB) * MIB);
    expect(budget.throttleBytes).toBe(
      Math.floor(Math.max(expected, total - gatewayReserve) / MIB) * MIB,
    );
  });

  it("reduces the static budget by the co-tenant reserve", () => {
    const without = computeHostExecMemoryBudget({ ...stockInputs, memAvailableBytes: undefined });
    const withReserve = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: 10 * GIB,
      memAvailableBytes: 60 * GIB,
    });
    // Dynamic cap applies when MemAvailable is readable; static reduction alone:
    const staticReduction = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: 10 * GIB,
      memAvailableBytes: undefined,
    });
    expect(staticReduction.memoryBytes).toBeLessThanOrEqual(without.memoryBytes);
    expect(withReserve.memoryBytes).toBeLessThanOrEqual(without.memoryBytes);
  });

  it("shrinks the budget as co-tenant consumption lowers MemAvailable", () => {
    const reserve = 10 * GIB;
    const roomy = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: reserve,
      memAvailableBytes: 55 * GIB,
    });
    const tight = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: reserve,
      memAvailableBytes: 20 * GIB,
    });
    expect(tight.memoryBytes).toBeLessThan(roomy.memoryBytes);
  });

  it("never floors below 256 MiB even on a starved host", () => {
    const budget = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: 55 * GIB,
      memAvailableBytes: GIB,
    });
    expect(budget.memoryBytes).toBe(256 * MIB);
  });

  it("caps the dynamic budget at the static design budget", () => {
    const budget = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: GIB,
      memAvailableBytes: 60 * GIB,
    });
    const staticOnly = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: GIB,
      memAvailableBytes: undefined,
    });
    expect(budget.memoryBytes).toBeLessThanOrEqual(staticOnly.memoryBytes);
  });

  it("caps swap at total/4 like the stock budget", () => {
    const budget = computeHostExecMemoryBudget({ ...stockInputs, swapTotalBytes: 100 * GIB });
    expect(budget.swapBytes).toBe(Math.floor((61.2 * GIB) / 4));
  });

  it("fails open to the static budget when MemAvailable is unreadable", () => {
    const staticBudget = computeHostExecMemoryBudget({ ...stockInputs, reserveBytes: 10 * GIB });
    expect(staticBudget.memoryBytes).toBeGreaterThan(0);
    // Explicit undefined availability must equal the reserve-reduced static result.
    const explicit = computeHostExecMemoryBudget({
      ...stockInputs,
      reserveBytes: 10 * GIB,
      memAvailableBytes: undefined,
    });
    expect(explicit.memoryBytes).toBe(staticBudget.memoryBytes);
  });
});
