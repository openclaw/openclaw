import os from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as hostMemory from "../infra/host-memory.js";
import {
  formatGatewayHeapLimitReport,
  inspectGatewayHeapLimit,
  resolveGatewayHeapExecArgv,
  resolveGatewayHeapNodeOptions,
} from "./gateway-heap.js";

const MIB = 1024 * 1024;

describe("Gateway service heap controls", () => {
  it.each([
    [1024, 768],
    [4096, 2048],
  ])("sizes service heaps from the %s MiB ancestor capacity", (capacity, expected) => {
    const native = vi.spyOn(process, "constrainedMemory").mockReturnValue(2 ** 64);
    const memory = vi.spyOn(hostMemory, "readProcessMemory").mockReturnValue({
      limitBytes: capacity * MIB,
      availableBytes: undefined,
    });
    const physical = vi.spyOn(os, "totalmem").mockReturnValue(65536 * MIB);
    onTestFinished(() => native.mockRestore());
    onTestFinished(() => memory.mockRestore());
    onTestFinished(() => physical.mockRestore());
    expect(resolveGatewayHeapExecArgv()).toEqual([`--max-old-space-size=${expected}`]);
    expect(resolveGatewayHeapNodeOptions(undefined, "bun")).toBe(
      `--max-old-space-size=${expected}`,
    );
  });

  it.each([
    ["--max-old-space-size 6144", "--max-old-space-size=6144"],
    [
      "--require /tmp/preload.js --max-old-space-size=24576 --inspect=9229",
      "--max-old-space-size=24576",
    ],
  ])("preserves only native heap controls from %s", (input, expected) => {
    expect(resolveGatewayHeapNodeOptions(input)).toBe(expected);
    expect(
      resolveGatewayHeapExecArgv({ programArguments: [], environment: { NODE_OPTIONS: input } }),
    ).toEqual([]);
  });

  it.each(['--max-old-space-size="6144'])(
    "clears absent, unsafe, or invalid service options: %s",
    (input) => {
      expect(resolveGatewayHeapNodeOptions(input)).toBe("");
    },
  );

  it("preserves argv controls after a named gateway preload and ignores application flags", () => {
    const command = [
      "node",
      "--require",
      "gateway",
      "--max_old_space_size=24576",
      "--max-heap-size=32768",
      "cli.js",
      "gateway",
      "--max-old-space-size=1024",
    ];
    const nodeOptions = "--max-old-space-size-percentage=25 --max-old-space-size=4096";
    expect(
      resolveGatewayHeapExecArgv({
        programArguments: command,
        environment: { NODE_OPTIONS: nodeOptions },
      }),
    ).toEqual(["--max-old-space-size=24576", "--max-heap-size=32768"]);
    expect(inspectGatewayHeapLimit(nodeOptions, command)).toMatchObject({
      nodeOptions,
      execArgv: ["--max-old-space-size=24576", "--max-heap-size=32768"],
    });
  });

  it("does not infer automatic provenance when configured heap matches the recommendation", () => {
    const constrained = vi.spyOn(hostMemory, "readProcessMemory").mockReturnValue({
      limitBytes: 8192 * MIB,
      availableBytes: 8192 * MIB,
    });
    const physical = vi.spyOn(os, "totalmem").mockReturnValue(16384 * MIB);
    onTestFinished(() => constrained.mockRestore());
    onTestFinished(() => physical.mockRestore());
    const report = inspectGatewayHeapLimit("--max-old-space-size=4096");
    const text = formatGatewayHeapLimitReport(report);
    expect(text).toContain("service NODE_OPTIONS: --max-old-space-size=4096");
    expect(text).toContain("installer recommendation: 4096 MiB old space");
    expect(text).toContain("runtime V8 ceiling: not measured");
    expect(text).not.toContain("adaptive default");
  });

  it("reports unavailable capacity without inventing a recommendation", () => {
    const constrained = vi.spyOn(hostMemory, "readProcessMemory").mockReturnValue({
      limitBytes: 0,
      availableBytes: undefined,
    });
    const physical = vi.spyOn(os, "totalmem").mockReturnValue(Number.NaN);
    onTestFinished(() => constrained.mockRestore());
    onTestFinished(() => physical.mockRestore());
    expect(formatGatewayHeapLimitReport(inspectGatewayHeapLimit(undefined))).toContain(
      "installer recommendation: unavailable (unknown capacity; use Node default)",
    );
  });
});
