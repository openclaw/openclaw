import type { QaScenarioCommandExecution } from "./test-file-scenario-command-lifecycle.js";

export type QaSourceTransport = {
  prefix: string[];
  binary: string;
  env: Record<string, string>;
  cwd: string;
  gatewayProxy: [string, ...string[]];
  cleanupProxy: [string, ...string[]];
};

export function readQaSourceTransport(
  serialized = process.env.OPENCLAW_PERFORMANCE_TRANSPORT_JSON,
): QaSourceTransport | undefined {
  if (!serialized) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(serialized);
  if (!parsed || typeof parsed !== "object") {
    throw new Error("invalid source process transport");
  }
  const transport = parsed as Record<string, unknown>;
  const argv = (value: unknown): value is [string, ...string[]] =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item.length > 0 && !item.includes("\0"));
  if (
    !argv(transport.prefix) ||
    !argv(transport.gatewayProxy) ||
    !argv(transport.cleanupProxy) ||
    typeof transport.binary !== "string" ||
    typeof transport.cwd !== "string" ||
    !transport.env ||
    typeof transport.env !== "object" ||
    !Object.entries(transport.env).every(
      ([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) && typeof value === "string",
    )
  ) {
    throw new Error("invalid source process transport");
  }
  return {
    prefix: transport.prefix,
    binary: transport.binary,
    cwd: transport.cwd,
    env: transport.env as Record<string, string>,
    gatewayProxy: transport.gatewayProxy,
    cleanupProxy: transport.cleanupProxy,
  };
}

export function transportQaSourceCommand(
  transport: QaSourceTransport,
  execution: QaScenarioCommandExecution,
): QaScenarioCommandExecution {
  const [command, ...prefix] = transport.prefix;
  if (!command) {
    throw new Error("source process transport has no executable");
  }
  return {
    ...execution,
    command,
    args: [
      ...prefix,
      "/usr/bin/env",
      "-C",
      execution.cwd,
      "-i",
      ...Object.entries(transport.env).map(([key, value]) => `${key}=${value}`),
      execution.command === process.execPath ? transport.binary : execution.command,
      ...execution.args,
    ],
    env: { PATH: process.env.PATH },
  };
}
