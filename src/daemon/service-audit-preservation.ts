import path from "node:path";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { parseNodeOptionsEnvVar } from "../../node-runtime-env.mjs";
import { resolveNodeStartupTlsEnvironment } from "../bootstrap/node-startup-env.js";
import { isSecretEgressProxyEnv } from "../secrets/egress-proxy/environment.js";
import {
  NODE_SERVICE_DESCRIPTION,
  NODE_SERVICE_KIND,
  resolveGatewayServiceDescription,
} from "./constants.js";
import { readServiceHeapExecArgv, resolveGatewayHeapNodeOptions } from "./gateway-heap.js";
import { isNodeRuntime } from "./runtime-binary.js";
import type {
  GatewayServiceCommand,
  GatewayServiceExpectedCommand,
  ServiceDefinitionDrift,
} from "./service-audit-types.js";
import { resolveServiceEntrypointIndex } from "./service-layout.js";
import { readManagedServiceEnvKeysFromEnvironment } from "./service-managed-env.js";
import { createServicePathPolicy, normalizeServicePathEntry } from "./service-path-policy.js";
import { resolveManagedGatewayServiceCommand, type GatewayServiceEnv } from "./service-types.js";

export function serviceDefinitionPreserved(
  key: string,
  sourcePath?: string,
): ServiceDefinitionDrift {
  return { kind: "preserved", key, sourcePath, message: `Custom ${key}; not changed.` };
}

export function serviceDefinitionUnknown(
  key: string,
  reason: string,
  sourcePath?: string,
): ServiceDefinitionDrift {
  return {
    kind: "unknown-edit",
    key,
    reason,
    sourcePath,
    message: `Gateway service ${key}: ${reason}`,
  };
}

export function isInstallerServiceDescription(value: unknown, env: GatewayServiceEnv): boolean {
  if (env.OPENCLAW_SERVICE_KIND === NODE_SERVICE_KIND) {
    return value === undefined || value === NODE_SERVICE_DESCRIPTION;
  }
  const current = resolveGatewayServiceDescription({ env });
  if (value === undefined || value === current) {
    return true;
  }
  const prefix = current.endsWith(")") ? `${current.slice(0, -1)}, v` : `${current} (v`;
  return (
    typeof value === "string" &&
    value.startsWith(prefix) &&
    /^\d{4}\.\d+\.\d+(?:[-+][\w.-]+)?\)$/u.test(value.slice(prefix.length))
  );
}

function preservedArguments(argv: readonly string[]): string[] | undefined {
  const entrypoint = resolveServiceEntrypointIndex(argv);
  if (entrypoint === undefined) {
    return undefined;
  }
  const native = argv.slice(1, entrypoint);
  const retained: string[] = [];
  for (let index = 0; index < native.length; index++) {
    const arg = native[index]!;
    const heap = resolveGatewayHeapNodeOptions(
      arg.includes("=") ? arg : `${arg} ${native[index + 1] ?? ""}`,
    );
    if (heap.startsWith(`${arg.split("=")[0]!.replaceAll("_", "-")}=`)) {
      index += arg.includes("=") ? 0 : 1;
    } else {
      retained.push(arg);
    }
  }
  return [
    ...retained,
    ...argv
      .slice(entrypoint + 1)
      .filter(
        (arg, index, args) =>
          arg !== "--allow-unconfigured" &&
          arg !== "--port" &&
          !arg.startsWith("--port=") &&
          (args[index - 1] !== "--port" || arg.startsWith("--")),
      ),
    ...readServiceHeapExecArgv(argv),
  ];
}

function retains(
  current: readonly string[] | undefined,
  expected: readonly string[] | undefined,
): boolean {
  if (!current || !expected) {
    return false;
  }
  let index = 0;
  for (const value of expected) {
    if (value === current[index]) {
      index++;
    }
  }
  return index === current.length;
}

function describeEnvironmentValue(key: string, value: string | undefined): string {
  if (value === undefined) {
    return "<absent>";
  }
  // Arbitrary operator environment values may be credentials, regardless of key name.
  if (
    key !== "PATH" &&
    !(key === "OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS" && /^\d+$/u.test(value))
  ) {
    return "<redacted>";
  }
  const display = JSON.stringify(value);
  return display.length > 240 ? `${truncateUtf16Safe(display, 240)}…` : display;
}

/** Compare prepared installer output; reporting-only audit never constructs a rewrite plan. */
export function auditGatewayInstallPreservation(
  command: GatewayServiceCommand,
  expected: GatewayServiceExpectedCommand,
  platform: NodeJS.Platform,
  findings: ServiceDefinitionDrift[],
): void {
  const current = resolveManagedGatewayServiceCommand(command);
  if (!current) {
    return;
  }
  const unknown = (key: string, detail = "") =>
    findings.push(
      serviceDefinitionUnknown(
        key,
        `The installer would discard or change an operator setting.${detail}`,
        command?.sourcePath,
      ),
    );
  if (
    !retains(
      preservedArguments(current.programArguments),
      preservedArguments(expected.programArguments),
    )
  ) {
    unknown("ProgramArguments");
  }
  if (
    current.workingDirectory !== undefined &&
    (expected.workingDirectory === undefined ||
      normalizeServicePathEntry(current.workingDirectory, platform) !==
        normalizeServicePathEntry(expected.workingDirectory, platform))
  ) {
    unknown("WorkingDirectory");
  }
  const normalize = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
  const next = new Map(
    Object.entries(expected.environment ?? {}).map(([key, value]) => [normalize(key), value]),
  );
  const managed = readManagedServiceEnvKeysFromEnvironment(current.environment);
  for (const [key, value] of Object.entries(current.environment ?? {})) {
    const upper = key.toUpperCase();
    const replacement = next.get(normalize(key));
    if (platform === "win32" && upper === "PATH") {
      unknown(`Environment.${key}`);
      continue;
    }
    if (
      replacement === value ||
      isSecretEgressProxyEnv(current.environment ?? {}, key, platform) ||
      managed.has(upper) ||
      upper === "OPENCLAW_SERVICE_MANAGED_ENV_KEYS" ||
      upper === "OPENCLAW_GATEWAY_PORT" ||
      (platform === "linux" && key === "MALLOC_ARENA_MAX" && replacement !== undefined) ||
      (upper === "OPENCLAW_SERVICE_VERSION" && /^\d{4}\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(value))
    ) {
      continue;
    }
    if (
      platform === "darwin" &&
      key === "NODE_EXTRA_CA_CERTS" &&
      value.trim() &&
      replacement === undefined &&
      resolveNodeStartupTlsEnvironment({ env: current.environment, platform })
        .NODE_EXTRA_CA_CERTS === undefined
    ) {
      // Startup TLS policy retires the historical bundle; distinct operator CA paths survive.
      findings.push({
        kind: "outdated",
        key: `Environment.${key}`,
        current: "<redacted>",
        expected: "<removed>",
        sourcePath: command?.sourcePath,
        message: `Gateway service Environment.${key} uses the outdated macOS CA bundle.`,
      });
      continue;
    }
    if (upper === "PATH" && replacement !== undefined) {
      const nextEntries = replacement.split(":");
      const previousEntries =
        platform === "linux"
          ? createServicePathPolicy(
              platform,
              expected.environment?.TMPDIR,
              expected.environment?.HOME,
            ).prioritizeRuntime(value.split(":"), expected.programArguments[0], nextEntries[0])
          : value.split(":");
      const normalizeEntry = (part: string) => normalizeServicePathEntry(part, platform);
      const previousPaths = previousEntries.map(normalizeEntry);
      const nextPaths = nextEntries.map(normalizeEntry);
      const previousNode = current.programArguments[0] ?? "";
      const nextNode = expected.programArguments[0] ?? "";
      if (
        platform === "darwin" &&
        path.posix.isAbsolute(previousNode) &&
        path.posix.isAbsolute(nextNode) &&
        isNodeRuntime(previousNode) &&
        isNodeRuntime(nextNode) &&
        previousPaths[0] === path.posix.dirname(previousNode) &&
        nextPaths[0] === path.posix.dirname(nextNode)
      ) {
        // The installer owns the leading runtime bin; all other entries must survive in order.
        previousPaths[0] = nextPaths[0]!;
      }
      if (retains(previousPaths, nextPaths)) {
        continue;
      }
    }
    if (upper === "NODE_OPTIONS" && replacement !== undefined) {
      const args = (text: string) => {
        const tokens = parseNodeOptionsEnvVar(text);
        return tokens
          ? preservedArguments(["node", ...tokens, "/service/index.js", "gateway"])
          : undefined;
      };
      if (retains(args(value), args(replacement))) {
        continue;
      }
    }
    unknown(
      `Environment.${key}`,
      ` Current: ${describeEnvironmentValue(key, value)}; installer: ${describeEnvironmentValue(key, replacement)}.`,
    );
  }
  const expectedManaged = readManagedServiceEnvKeysFromEnvironment(expected.environment);
  const effective = new Set(Object.keys(command?.environment ?? {}).map(normalize));
  for (const [key, value] of Object.entries(expected.environment ?? {})) {
    if (
      value === undefined ||
      !expectedManaged.has(key.toUpperCase()) ||
      effective.has(normalize(key))
    ) {
      continue;
    }
    const installer = describeEnvironmentValue(key, value);
    findings.push({
      kind: "outdated",
      key: `Environment.${key}`,
      current: null,
      expected: installer,
      sourcePath: command?.sourcePath,
      message: `Gateway service Environment.${key} is missing. Current: <absent>; installer: ${installer}.`,
    });
  }
}
