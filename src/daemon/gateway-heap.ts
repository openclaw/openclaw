import os from "node:os";
import { parseNodeOptionsEnvVar } from "../../node-runtime-env.mjs";
import type { GatewayDaemonRuntime } from "../commands/daemon-runtime.js";
import { readProcessMemory } from "../infra/host-memory.js";
import { resolveServiceEntrypointIndex } from "./service-layout.js";
import {
  hasGatewayServiceEnvironmentOverride,
  resolveManagedGatewayServiceCommand,
  type GatewayServiceCommandConfig,
} from "./service-types.js";

const MEBIBYTE_BYTES = 1024 * 1024;
const GATEWAY_HEAP_FLOOR_MIB = 2048;
const GATEWAY_HEAP_CAP_MIB = 8192;

type GatewayHeapMemorySource = "constrained" | "physical" | "unknown";

type GatewayHeapLimit = {
  maxOldSpaceSizeMiB: number | null;
  availableMemoryMiB: number | null;
  memorySource: GatewayHeapMemorySource;
  floorMiB: number;
  capMiB: number;
  headroomCapMiB: number | null;
};

export type GatewayHeapLimitReport = GatewayHeapLimit & {
  nodeOptions: string;
  execArgv: string[];
};

function readMemoryCapacity(constrainedMemoryBytes: number): {
  bytes: number | null;
  source: GatewayHeapMemorySource;
} {
  const physicalMemoryBytes = os.totalmem();
  const validPhysical = Number.isSafeInteger(physicalMemoryBytes) && physicalMemoryBytes > 0;
  if (
    Number.isSafeInteger(constrainedMemoryBytes) &&
    constrainedMemoryBytes > 0 &&
    (!validPhysical || constrainedMemoryBytes <= physicalMemoryBytes)
  ) {
    return { bytes: constrainedMemoryBytes, source: "constrained" };
  }
  return {
    bytes: validPhysical ? physicalMemoryBytes : null,
    source: validPhysical ? "physical" : "unknown",
  };
}

function resolveGatewayHeapLimit(runtime: GatewayDaemonRuntime = "node"): GatewayHeapLimit {
  const memory = readMemoryCapacity(
    runtime === "bun" ? process.constrainedMemory() : readProcessMemory().limitBytes,
  );
  const floorMiB = runtime === "bun" ? GATEWAY_HEAP_FLOOR_MIB : 0;
  if (memory.bytes === null || memory.bytes < 2 * MEBIBYTE_BYTES) {
    return {
      maxOldSpaceSizeMiB: null,
      availableMemoryMiB: null,
      memorySource: "unknown",
      floorMiB,
      capMiB: GATEWAY_HEAP_CAP_MIB,
      headroomCapMiB: null,
    };
  }
  const availableMemoryMiB = Math.floor(memory.bytes / MEBIBYTE_BYTES);
  const halfMemoryMiB = Math.floor(availableMemoryMiB / 2);
  const capMiB = Math.max(GATEWAY_HEAP_CAP_MIB, Math.floor(availableMemoryMiB / 4));
  const headroomCapMiB = Math.floor(availableMemoryMiB * 0.75);
  return {
    maxOldSpaceSizeMiB: Math.min(capMiB, Math.max(1, floorMiB, halfMemoryMiB), headroomCapMiB),
    availableMemoryMiB,
    memorySource: memory.source,
    floorMiB,
    capMiB,
    headroomCapMiB,
  };
}

function parseHeapControls(tokens: readonly string[]): string[] {
  const controls = new Map<string, number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token === "--") {
      break;
    }
    const match =
      /^(--max(?:[-_]old[-_]space[-_]size(?:[-_]percentage)?|[-_]heap[-_]size))(?:=(.*))?$/u.exec(
        token,
      );
    if (!match) {
      continue;
    }
    const flag = (match[1] ?? "").replaceAll("_", "-");
    const rawValue = match[2] ?? tokens[++index] ?? "";
    const value = Number(rawValue);
    const valid = flag.endsWith("-percentage")
      ? Number.isFinite(value) && value > 0 && value <= 100
      : /^\+?\d+$/u.test(rawValue) && Number.isSafeInteger(value) && value >= 0;
    if (valid) {
      controls.set(flag, value);
    }
  }
  return Array.from(controls, ([flag, value]) => `${flag}=${value}`);
}

export function resolveGatewayHeapNodeOptions(
  existingNodeOptions: string | undefined,
  runtime: GatewayDaemonRuntime = "node",
): string {
  const controls = parseHeapControls(parseNodeOptionsEnvVar(existingNodeOptions) ?? []).join(" ");
  if (controls || runtime !== "bun") {
    return controls;
  }
  const limit = resolveGatewayHeapLimit(runtime).maxOldSpaceSizeMiB;
  return limit === null ? "" : `--max-old-space-size=${Math.min(GATEWAY_HEAP_CAP_MIB, limit)}`;
}

export function readServiceHeapExecArgv(programArguments: readonly string[]): string[] {
  const entrypointIndex = resolveServiceEntrypointIndex(programArguments);
  return parseHeapControls(programArguments.slice(1, entrypointIndex ?? 1));
}

export function resolveGatewayHeapExecArgv(
  existingCommand?: GatewayServiceCommandConfig | null,
): string[] {
  const managed = resolveManagedGatewayServiceCommand(existingCommand);
  const existing = readServiceHeapExecArgv(managed?.programArguments ?? []);
  if (
    existing.length ||
    resolveGatewayHeapNodeOptions(managed?.environment?.NODE_OPTIONS) ||
    hasGatewayServiceEnvironmentOverride(existingCommand, ["NODE_OPTIONS"])
  ) {
    return existing;
  }
  const limit = resolveGatewayHeapLimit().maxOldSpaceSizeMiB;
  return limit === null ? [] : [`--max-old-space-size=${limit}`];
}

export function inspectGatewayHeapLimit(
  nodeOptions: string | undefined,
  programArguments: readonly string[] = [],
): GatewayHeapLimitReport {
  return {
    ...resolveGatewayHeapLimit(),
    nodeOptions: resolveGatewayHeapNodeOptions(nodeOptions),
    execArgv: readServiceHeapExecArgv(programArguments),
  };
}

export function formatGatewayHeapLimitReport(report: GatewayHeapLimitReport): string {
  const configured =
    [
      report.nodeOptions ? `service NODE_OPTIONS: ${report.nodeOptions}` : "",
      report.execArgv.length ? `service argv: ${report.execArgv.join(" ")}` : "",
    ]
      .filter(Boolean)
      .join("; ") || "no service heap control";
  const recommendation =
    report.maxOldSpaceSizeMiB === null
      ? "unavailable (unknown capacity; use Node default)"
      : `${report.maxOldSpaceSizeMiB} MiB old space (${report.availableMemoryMiB} MiB ${report.memorySource} capacity; adaptive cap ${report.capMiB} MiB; native headroom cap ${report.headroomCapMiB} MiB)`;
  return `${configured}; installer recommendation: ${recommendation}; runtime V8 ceiling: not measured`;
}
