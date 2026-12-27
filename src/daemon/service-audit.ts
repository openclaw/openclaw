import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveInlineCommandMatch } from "../infra/shell-inline-command.js";
import { POSIX_SHELL_WRAPPERS } from "../infra/shell-wrapper-resolution.js";
import { detectRespawnSupervisor } from "../infra/supervisor-markers.js";
import { parseTcpPort } from "../infra/tcp-port.js";
import {
  auditGatewayNodeVersionChange,
  GATEWAY_NODE_PREFIX_SKEW,
  GATEWAY_NODE_VERSION_INSPECT_FAILED,
  GATEWAY_NODE_VERSION_MISSING,
} from "./node-version-prefix.js";
import { resolveTaskName } from "./schtasks-layout.js";
import { probeScheduledTaskExists } from "./schtasks-state-probe.js";
import { auditLaunchdDefinition } from "./service-audit-launchd.js";
import { auditGatewayInstallPreservation } from "./service-audit-preservation.js";
import { auditGatewayRuntime, SERVICE_RUNTIME_AUDIT_CODES } from "./service-audit-runtime.js";
import { auditScheduledTaskDefinition } from "./service-audit-schtasks.js";
import {
  auditSystemdUnit,
  isUnmanagedSystemdDefinition,
  readInheritedSystemdMallocArenaMaxState,
  SYSTEMD_SERVICE_AUDIT_CODES,
  type SystemdInheritedMallocArenaMaxState,
} from "./service-audit-systemd.js";
import type {
  GatewayServiceCommand,
  GatewayServiceExpectedCommand,
  ServiceConfigIssue,
  ServiceDefinitionDrift,
} from "./service-audit-types.js";
import { getMinimalServicePathPartsFromEnv, SERVICE_PROXY_ENV_KEYS } from "./service-env.js";
import { resolveServiceEntrypoint } from "./service-layout.js";
import {
  collectInlineManagedServiceEnvKeys,
  collectInlineServiceEnvKeys,
  hasInlineEnvironmentSource,
  isEnvironmentFileOnlySource,
  isProcessLocalServiceEnv,
  normalizeServiceEnvKey,
  normalizeServiceEnvKeys,
  readEnvironmentValueSource,
  readManagedServiceEnvKeysFromEnvironment,
} from "./service-managed-env.js";
import { isNonMinimalServicePathEntry, normalizeServicePathEntry } from "./service-path-policy.js";
import { resolveManagedGatewayServiceCommand } from "./service-types.js";
import { isMallocArenaMaxUnset } from "./systemd-environment-files.js";

export type {
  GatewayServiceCommand,
  GatewayServiceExpectedCommand,
  ServiceConfigIssue,
  ServiceDefinitionDrift,
} from "./service-audit-types.js";

export type ServiceConfigAudit = {
  ok: boolean;
  issues: ServiceConfigIssue[];
  runtimeNote?: string;
  definitionDrift?: ServiceDefinitionDrift[];
  definitionDriftError?: string;
  definitionNotes?: string[];
  definitionUnmanaged?: true;
  preserveMissingMallocArenaMax?: true;
};

export function reportableDefinitionError(audit: ServiceConfigAudit): string | undefined {
  return audit.definitionUnmanaged ? undefined : audit.definitionDriftError;
}
export const SERVICE_AUDIT_CODES = {
  ...SERVICE_RUNTIME_AUDIT_CODES,
  ...SYSTEMD_SERVICE_AUDIT_CODES,
  gatewayCommandMissing: "gateway-command-missing",
  gatewayEntrypointMismatch: "gateway-entrypoint-mismatch",
  gatewayNodePrefixSkew: GATEWAY_NODE_PREFIX_SKEW,
  gatewayNodeVersionMissing: GATEWAY_NODE_VERSION_MISSING,
  gatewayNodeVersionInspectFailed: GATEWAY_NODE_VERSION_INSPECT_FAILED,
  gatewayPathMissing: "gateway-path-missing",
  gatewayPathMissingDirs: "gateway-path-missing-dirs",
  gatewayPathNonMinimal: "gateway-path-nonminimal",
  gatewayTokenEmbedded: "gateway-token-embedded",
  gatewayPasswordEmbedded: "gateway-password-embedded",
  gatewayManagedEnvEmbedded: "gateway-managed-env-embedded",
  gatewayPortMismatch: "gateway-port-mismatch",
  gatewayEgressProxyEnvEmbedded: "gateway-egress-proxy-env-embedded",
  gatewayMallocArenaMaxMissing: "gateway-malloc-arena-max-missing",
  gatewayProxyEnvEmbedded: "gateway-proxy-env-embedded",
  gatewayTokenMismatch: "gateway-token-mismatch",
  gatewayTokenDrift: "gateway-token-drift",
  gatewayEnvDrift: "gateway-env-drift",
} as const;

export function needsNodeRuntimeMigration(issues: ServiceConfigIssue[]): boolean {
  return issues.some(
    (issue) =>
      issue.code === SERVICE_AUDIT_CODES.gatewayRuntimeBun ||
      issue.code === SERVICE_AUDIT_CODES.gatewayRuntimeNode ||
      issue.code === SERVICE_AUDIT_CODES.gatewayRuntimeNodeVersionManager,
  );
}

const POSIX_SERVICE_INLINE_COMMAND_FLAGS = new Set(["-c"]);

function isOpaquePosixShellInlineCommand(programArguments: string[]): boolean {
  const executable = programArguments[0]?.trim();
  const shellName = executable ? path.posix.basename(executable).toLowerCase() : "";
  if (!POSIX_SHELL_WRAPPERS.has(shellName)) {
    return false;
  }
  return (
    resolveInlineCommandMatch(programArguments, POSIX_SERVICE_INLINE_COMMAND_FLAGS, {
      allowCombinedC: true,
    }).command !== null
  );
}

function auditGatewayCommand(programArguments: string[] | undefined, issues: ServiceConfigIssue[]) {
  if (
    programArguments?.length &&
    !programArguments.includes("gateway") &&
    !isOpaquePosixShellInlineCommand(programArguments)
  ) {
    issues.push({
      code: SERVICE_AUDIT_CODES.gatewayCommandMissing,
      message: "Service command does not include the gateway subcommand",
      level: "aggressive",
    });
  }
}

function readGatewayServiceCommandPort(programArguments: string[] = []): string {
  let latest: string | undefined;
  for (let index = 0; index < programArguments.length; index += 1) {
    const arg = programArguments[index];
    if (arg === "--port") {
      latest = programArguments[index + 1];
      index += 1;
      continue;
    }
    if (arg?.startsWith("--port=")) {
      latest = arg.slice("--port=".length);
    }
  }
  return latest?.trim() ?? "";
}

function auditGatewayServicePort(params: {
  programArguments: string[] | undefined;
  issues: ServiceConfigIssue[];
  expectedPort?: number;
}) {
  if (
    typeof params.expectedPort !== "number" ||
    !Number.isSafeInteger(params.expectedPort) ||
    params.expectedPort <= 0 ||
    params.expectedPort > 65535
  ) {
    return;
  }
  const rawPort = readGatewayServiceCommandPort(params.programArguments);
  if (!rawPort) {
    return;
  }
  const servicePort = parseTcpPort(rawPort);
  if (servicePort === params.expectedPort) {
    return;
  }
  params.issues.push({
    code: SERVICE_AUDIT_CODES.gatewayPortMismatch,
    message: "Gateway service port does not match current gateway config.",
    detail: `${servicePort ?? rawPort} -> ${params.expectedPort}`,
    level: "recommended",
  });
}

function auditGatewayToken(
  command: GatewayServiceCommand,
  issues: ServiceConfigIssue[],
  expectedGatewayToken?: string,
) {
  const serviceToken = readEmbeddedGatewayToken(command);
  if (!serviceToken) {
    return;
  }
  issues.push({
    code: SERVICE_AUDIT_CODES.gatewayTokenEmbedded,
    message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
    level: "recommended",
  });
  const expectedToken = normalizeOptionalString(expectedGatewayToken);
  if (!expectedToken || serviceToken === expectedToken) {
    return;
  }
  issues.push({
    code: SERVICE_AUDIT_CODES.gatewayTokenMismatch,
    message:
      "Gateway service OPENCLAW_GATEWAY_TOKEN does not match gateway.auth.token in openclaw.json",
    detail: "service token is stale",
    level: "recommended",
  });
}

function auditGatewayPassword(command: GatewayServiceCommand, issues: ServiceConfigIssue[]) {
  if (
    !command?.environment?.OPENCLAW_GATEWAY_PASSWORD?.trim() ||
    isEnvironmentFileOnlySource(command.environmentValueSources?.OPENCLAW_GATEWAY_PASSWORD)
  ) {
    return;
  }
  issues.push({
    code: SERVICE_AUDIT_CODES.gatewayPasswordEmbedded,
    message: "Gateway service embeds OPENCLAW_GATEWAY_PASSWORD and should be reinstalled.",
    detail: "Rotate the password after reinstalling because the service definition exposed it.",
    level: "recommended",
  });
}

function auditInlineServiceEnvironment(
  command: GatewayServiceCommand,
  issues: ServiceConfigIssue[],
  kind: "managed" | "proxy",
  expectedManagedServiceEnvKeys?: Iterable<string>,
) {
  const managed = kind === "managed";
  const inlineKeys = managed
    ? collectInlineManagedServiceEnvKeys(
        resolveManagedGatewayServiceCommand(command),
        expectedManagedServiceEnvKeys,
      )
    : collectInlineServiceEnvKeys(command, SERVICE_PROXY_ENV_KEYS);
  if (inlineKeys.length === 0) {
    return;
  }
  issues.push({
    code: managed
      ? SERVICE_AUDIT_CODES.gatewayManagedEnvEmbedded
      : SERVICE_AUDIT_CODES.gatewayProxyEnvEmbedded,
    message: managed
      ? "Gateway service embeds managed environment values that should load at runtime."
      : "Gateway service embeds proxy environment values that should not be persisted.",
    detail: `inline keys: ${inlineKeys.join(", ")}`,
    environmentKeys: managed
      ? inlineKeys
      : Object.entries(command?.environment ?? {})
          .filter(
            ([key, value]) =>
              value.trim() &&
              SERVICE_PROXY_ENV_KEYS.some((proxyKey) => proxyKey === key) &&
              hasInlineEnvironmentSource(
                readEnvironmentValueSource(command?.environmentValueSources, key),
              ),
          )
          .map(([key]) => key)
          .toSorted(),
    level: "recommended",
  });
}

export function readEmbeddedGatewayToken(command: GatewayServiceCommand): string | undefined {
  if (!command) {
    return undefined;
  }
  if (isEnvironmentFileOnlySource(command.environmentValueSources?.OPENCLAW_GATEWAY_TOKEN)) {
    return undefined;
  }
  return normalizeOptionalString(command.environment?.OPENCLAW_GATEWAY_TOKEN);
}

function auditGatewayServicePath(
  command: GatewayServiceCommand,
  issues: ServiceConfigIssue[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  expectedServicePath?: string,
) {
  if (!command || platform === "win32") {
    return;
  }
  const servicePath = command.environment?.PATH;
  if (!servicePath) {
    issues.push({
      code: SERVICE_AUDIT_CODES.gatewayPathMissing,
      message: "Gateway service PATH is not set; the daemon should use a minimal PATH.",
      level: "recommended",
    });
    return;
  }

  const expected = expectedServicePath?.trim()
    ? normalizeStringEntries(expectedServicePath.split(path.posix.delimiter))
    : getMinimalServicePathPartsFromEnv({
        platform,
        env,
        includeMissingUserBinDefaults: false,
      });
  const parts = normalizeStringEntries(servicePath.split(path.posix.delimiter));
  const normalizedParts = new Set(parts.map((entry) => normalizeServicePathEntry(entry, platform)));
  const normalizedExpected = new Set(
    expected.map((entry) => normalizeServicePathEntry(entry, platform)),
  );
  const missing = expected.filter((entry) => {
    const normalized = normalizeServicePathEntry(entry, platform);
    if (normalizedParts.has(normalized)) {
      return false;
    }
    if (platform !== "linux") {
      return true;
    }
    const equivalent = entry.endsWith("/aliases/default/bin")
      ? `${entry.slice(0, -"/aliases/default/bin".length)}/current/bin`
      : entry.endsWith("/current/bin")
        ? `${entry.slice(0, -"/current/bin".length)}/aliases/default/bin`
        : undefined;
    const normalizedEquivalent = equivalent && normalizeServicePathEntry(equivalent, platform);
    return !(
      normalizedEquivalent &&
      normalizedExpected.has(normalizedEquivalent) &&
      normalizedParts.has(normalizedEquivalent)
    );
  });
  if (missing.length > 0) {
    issues.push({
      code: SERVICE_AUDIT_CODES.gatewayPathMissingDirs,
      message: `Gateway service PATH missing required dirs: ${missing.join(", ")}`,
      level: "recommended",
    });
  }

  const nonMinimal = parts.filter((entry) => {
    const normalized = normalizeServicePathEntry(entry, platform);
    if (normalizedExpected.has(normalized)) {
      return false;
    }
    return isNonMinimalServicePathEntry(normalized, platform);
  });
  if (nonMinimal.length > 0) {
    issues.push({
      code: SERVICE_AUDIT_CODES.gatewayPathNonMinimal,
      message:
        "Gateway service PATH includes version managers or package managers; recommend a minimal PATH.",
      detail: nonMinimal.join(", "),
      level: "recommended",
    });
  }
}

export function checkTokenDrift(params: {
  serviceToken: string | undefined;
  configToken: string | undefined;
}): ServiceConfigIssue | null {
  const serviceToken = normalizeOptionalString(params.serviceToken);
  const configToken = normalizeOptionalString(params.configToken);

  if (serviceToken && configToken && serviceToken !== configToken) {
    return {
      code: SERVICE_AUDIT_CODES.gatewayTokenDrift,
      message:
        "Config token differs from service token. The daemon will use the old token after restart.",
      level: "recommended",
    };
  }

  return null;
}

export function checkManagedServiceEnvDrift(params: {
  command: GatewayServiceCommand;
  durableEnvironment: Record<string, string | undefined> | undefined;
  secretRefKeys?: Iterable<string>;
  platform?: NodeJS.Platform;
}): ServiceConfigIssue | null {
  const { command, durableEnvironment } = params;
  if (
    !command?.environment ||
    !durableEnvironment ||
    ((params.platform ?? process.platform) === "linux" &&
      detectRespawnSupervisor(command.environment, "linux") === "systemd")
  ) {
    return null;
  }
  const normalizeEnvironment = (environment: Record<string, string | undefined>) => {
    const values = new Map<string, string | undefined>();
    for (const [rawKey, value] of Object.entries(environment)) {
      const key = normalizeServiceEnvKey(rawKey);
      if (key && !values.has(key)) {
        values.set(key, value);
      }
    }
    return values;
  };
  const installed = normalizeEnvironment(command.environment);
  const durable = normalizeEnvironment(durableEnvironment);
  const excluded = new Set([
    "OPENCLAW_GATEWAY_TOKEN",
    "OPENCLAW_SERVICE_VERSION",
    "OPENCLAW_SERVICE_MANAGED_ENV_KEYS",
  ]);
  const secretRefs = normalizeServiceEnvKeys(params.secretRefKeys ?? []);
  const driftedKeys = [...readManagedServiceEnvKeysFromEnvironment(command.environment)]
    .filter(
      (key) =>
        !excluded.has(key) &&
        installed.get(key) !== undefined &&
        !(durable.get(key) === undefined && secretRefs.has(key)) &&
        installed.get(key) !== durable.get(key),
    )
    .toSorted();
  return driftedKeys.length === 0
    ? null
    : {
        code: SERVICE_AUDIT_CODES.gatewayEnvDrift,
        message: `Durable service environment differs from service definition for managed keys (${driftedKeys.join(", ")}). The daemon will use the old environment after restart.`,
        detail: `drifted keys: ${driftedKeys.join(", ")}`,
        environmentKeys: driftedKeys,
        level: "recommended",
      };
}

function hasOperatorMallocArenaMaxReset(
  command: GatewayServiceCommand,
  expectedValue: string,
): boolean {
  const managedEnvironment = command?.managedDefinition?.environment;
  if (managedEnvironment && Object.hasOwn(managedEnvironment, "MALLOC_ARENA_MAX")) {
    return true;
  }
  if (isMallocArenaMaxUnset(command?.mallocArenaMaxUnset, expectedValue)) {
    return true;
  }
  const overrides = command?.managedOverrides?.environment;
  if (overrides === true) {
    return true;
  }
  if (!overrides) {
    return false;
  }
  if (overrides.resetInline) {
    return true;
  }
  return Boolean(
    overrides.keys?.includes("MALLOC_ARENA_MAX") &&
    !overrides.unsetOnlyKeys?.includes("MALLOC_ARENA_MAX"),
  );
}

function isRepairableEnvironmentDriftKey(
  key: string,
  issues: readonly ServiceConfigIssue[],
): boolean {
  if (!key.startsWith("Environment.")) {
    return false;
  }
  const envKey = key.slice("Environment.".length);
  return issues.some((issue) => {
    if (
      envKey === "PATH" &&
      (issue.code === SERVICE_AUDIT_CODES.gatewayPathMissing ||
        issue.code === SERVICE_AUDIT_CODES.gatewayPathMissingDirs ||
        issue.code === SERVICE_AUDIT_CODES.gatewayPathNonMinimal)
    ) {
      return true;
    }
    if (
      envKey === "OPENCLAW_GATEWAY_TOKEN" &&
      (issue.code === SERVICE_AUDIT_CODES.gatewayTokenEmbedded ||
        issue.code === SERVICE_AUDIT_CODES.gatewayTokenMismatch)
    ) {
      return true;
    }
    if (
      envKey === "OPENCLAW_GATEWAY_PASSWORD" &&
      issue.code === SERVICE_AUDIT_CODES.gatewayPasswordEmbedded
    ) {
      return true;
    }
    return (
      (issue.code === SERVICE_AUDIT_CODES.gatewayProxyEnvEmbedded ||
        issue.code === SERVICE_AUDIT_CODES.gatewayManagedEnvEmbedded ||
        issue.code === SERVICE_AUDIT_CODES.gatewayEgressProxyEnvEmbedded) &&
      issue.environmentKeys?.some(
        (candidate) =>
          candidate === envKey ||
          (issue.code === SERVICE_AUDIT_CODES.gatewayManagedEnvEmbedded &&
            normalizeServiceEnvKey(candidate) === normalizeServiceEnvKey(envKey)),
      ) === true
    );
  });
}

export async function auditGatewayServiceConfig(params: {
  env: Record<string, string | undefined>;
  command: GatewayServiceCommand;
  windowsTaskAutoStartSuspended?: boolean;
  expectedCommand?: GatewayServiceExpectedCommand;
  plannedCommand?: GatewayServiceExpectedCommand;
  platform?: NodeJS.Platform;
  expectedGatewayToken?: string;
  expectedManagedServiceEnvKeys?: Iterable<string>;
  expectedServicePath?: string;
  expectedPort?: number;
  expectedDurableEnvironment?: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<ServiceConfigAudit> {
  const issues: ServiceConfigIssue[] = [];
  const definitionDrift: ServiceDefinitionDrift[] = [];
  const definitionNotes: string[] = [];
  let definitionDriftError: string | undefined;
  let definitionUnmanaged = false;
  let preserveMissingMallocArenaMax = false;
  const platform = params.platform ?? process.platform;
  if (params.expectedCommand) {
    auditGatewayInstallPreservation(
      params.command,
      params.expectedCommand,
      platform,
      definitionDrift,
    );
  }

  const environment = params.command?.environment ?? {};
  const egressKeys = Object.keys(environment).filter((key) =>
    isProcessLocalServiceEnv(environment, key, platform),
  );
  if (egressKeys.length > 0) {
    issues.push({
      code: SERVICE_AUDIT_CODES.gatewayEgressProxyEnvEmbedded,
      message:
        "Gateway service contains process-local secret references or proxy settings. Reinstall to remove them.",
      environmentKeys: egressKeys,
      level: "recommended",
    });
    for (const key of egressKeys) {
      definitionDrift.push({
        kind: "outdated",
        key: `Environment.${key}`,
        current: "<process-owned>",
        expected: "<removed>",
        sourcePath: params.command?.sourcePath,
        message: `Gateway service Environment.${key} belongs to an earlier process.`,
      });
    }
  }

  auditGatewayCommand(params.command?.programArguments, issues);
  auditGatewayServicePort({
    programArguments: params.command?.programArguments,
    issues,
    expectedPort: params.expectedPort,
  });
  auditInlineServiceEnvironment(
    params.command,
    issues,
    "managed",
    params.expectedManagedServiceEnvKeys,
  );
  auditInlineServiceEnvironment(params.command, issues, "proxy");
  auditGatewayToken(params.command, issues, params.expectedGatewayToken);
  auditGatewayPassword(params.command, issues);
  auditGatewayServicePath(params.command, issues, params.env, platform, params.expectedServicePath);
  const envDrift = checkManagedServiceEnvDrift({
    command: params.command,
    durableEnvironment: params.expectedDurableEnvironment,
    platform,
  });
  if (envDrift) {
    issues.push(envDrift);
  }
  const runtimeNote = await auditGatewayRuntime(
    params.env,
    params.command,
    issues,
    platform,
    params.timeoutMs,
  );
  if (params.command) {
    const nodeVersionChange = await auditGatewayNodeVersionChange({
      nodePath: params.command.programArguments[0],
      entrypointPath: resolveServiceEntrypoint(params.command),
    });
    if (nodeVersionChange) {
      issues.push(nodeVersionChange);
    }
  }

  if (platform === "linux") {
    definitionUnmanaged = isUnmanagedSystemdDefinition(params.env, params.command);
    const expectedMallocArenaMax = normalizeOptionalString(
      params.expectedDurableEnvironment?.MALLOC_ARENA_MAX,
    );
    const missingInlineMallocArenaMax = Boolean(
      params.command?.sourcePath &&
      expectedMallocArenaMax &&
      !definitionUnmanaged &&
      !Object.hasOwn(environment, "MALLOC_ARENA_MAX") &&
      !Object.hasOwn(params.command.managedDefinition?.environment ?? {}, "MALLOC_ARENA_MAX"),
    );
    const canRepairMissingMallocArenaMax = Boolean(
      missingInlineMallocArenaMax &&
      expectedMallocArenaMax &&
      !params.command?.stateIdentityUnverified &&
      !hasOperatorMallocArenaMaxReset(params.command, expectedMallocArenaMax),
    );
    let hasCustomRewriteEdit = false;
    if (
      canRepairMissingMallocArenaMax &&
      !params.expectedCommand &&
      params.plannedCommand &&
      params.command
    ) {
      const rewriteDrift: ServiceDefinitionDrift[] = [];
      auditGatewayInstallPreservation(
        params.command,
        params.plannedCommand,
        platform,
        rewriteDrift,
      );
      hasCustomRewriteEdit = rewriteDrift.some(
        (finding) =>
          finding.kind === "unknown-edit" && !isRepairableEnvironmentDriftKey(finding.key, issues),
      );
    }
    let hasCustomUnitDescription = false;
    let inheritedMallocArenaMaxState: Promise<SystemdInheritedMallocArenaMaxState> | undefined;
    const readInheritedMallocArenaMax = () =>
      (inheritedMallocArenaMaxState ??= readInheritedSystemdMallocArenaMaxState(
        params.env,
        params.command?.mallocArenaMaxUnset,
        params.timeoutMs,
      ));
    const isInheritedMallocArenaMaxAbsent = () =>
      canRepairMissingMallocArenaMax && !hasCustomRewriteEdit && !hasCustomUnitDescription
        ? readInheritedMallocArenaMax().then((state) => state === "absent")
        : Promise.resolve(false);
    definitionDriftError = await auditSystemdUnit(
      params.env,
      issues,
      params.timeoutMs,
      params.command,
      definitionDrift,
      Boolean(params.expectedCommand),
      {
        canPreserveMallocArenaMaxDropInUnset: isInheritedMallocArenaMaxAbsent,
        onCustomUnitDescription: () => {
          hasCustomUnitDescription = true;
        },
      },
    );
    if (missingInlineMallocArenaMax && params.command?.sourcePath && expectedMallocArenaMax) {
      const inheritedState =
        canRepairMissingMallocArenaMax && !definitionDriftError
          ? await readInheritedMallocArenaMax()
          : undefined;
      const hasUnknownEdit =
        hasCustomRewriteEdit ||
        hasCustomUnitDescription ||
        definitionDrift.some((finding) => finding.kind === "unknown-edit");
      if (inheritedState === "absent" && !hasUnknownEdit) {
        issues.push({
          code: SERVICE_AUDIT_CODES.gatewayMallocArenaMaxMissing,
          message: `Gateway service does not set MALLOC_ARENA_MAX (planned value ${expectedMallocArenaMax} on Linux); run \`${formatCliCommand("openclaw gateway install --force", params.env)}\` or set it in the service environment.`,
          environmentKeys: ["MALLOC_ARENA_MAX"],
          level: "recommended",
        });
        definitionDrift.push({
          kind: "outdated",
          key: "Environment.MALLOC_ARENA_MAX",
          current: null,
          expected: expectedMallocArenaMax,
          sourcePath: params.command.sourcePath,
          message: `Gateway service Environment.MALLOC_ARENA_MAX is missing; installer sets ${expectedMallocArenaMax}.`,
        });
      } else {
        preserveMissingMallocArenaMax = true;
        if (inheritedState === "absent" && hasUnknownEdit) {
          definitionNotes.push(
            `Gateway service does not set MALLOC_ARENA_MAX (planned value ${expectedMallocArenaMax} on Linux); Doctor will leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present. Set MALLOC_ARENA_MAX=${expectedMallocArenaMax} in the service environment or a systemd drop-in, or run \`${formatCliCommand("openclaw gateway install --force", params.env)}\` to replace the unit.`,
          );
        } else if (inheritedState === "unavailable") {
          definitionNotes.push(
            "Could not verify whether the systemd user manager inherits MALLOC_ARENA_MAX; the allocator check is incomplete, so Doctor will leave MALLOC_ARENA_MAX unchanged. Inspect the user manager environment or verify the running Gateway's MALLOC_ARENA_MAX setting before retrying.",
          );
        }
      }
    }
  }

  try {
    if (platform === "darwin") {
      await auditLaunchdDefinition(
        params.env,
        issues,
        definitionDrift,
        params.timeoutMs,
        Boolean(params.expectedCommand),
      );
    } else if (
      platform === "win32" &&
      params.command &&
      probeScheduledTaskExists(resolveTaskName(params.env), params.timeoutMs) !== false
    ) {
      await auditScheduledTaskDefinition(
        params.env,
        definitionDrift,
        params.timeoutMs,
        params.expectedCommand,
        undefined,
        params.windowsTaskAutoStartSuspended,
      );
    }
  } catch {
    definitionDriftError = "Service definition inspection could not be completed.";
  }

  return {
    ok: issues.length === 0,
    issues,
    ...(runtimeNote ? { runtimeNote } : {}),
    ...(definitionDrift.length ? { definitionDrift } : {}),
    ...(definitionDriftError ? { definitionDriftError } : {}),
    ...(definitionNotes.length ? { definitionNotes } : {}),
    ...(definitionUnmanaged ? { definitionUnmanaged: true as const } : {}),
    ...(preserveMissingMallocArenaMax ? { preserveMissingMallocArenaMax: true as const } : {}),
  };
}
