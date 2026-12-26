import type { SystemdUserUnitIdentity } from "../infra/gateway-supervision.js";
import type { DaemonRuntimePinUpdate } from "./runtime-pin-types.js";
import type { ScheduledTaskObservation } from "./schtasks-state-probe.js";
import type { ServiceInspectionReason } from "./service-inspection-error.js";
import type { GatewayServiceRuntime } from "./service-runtime.js";
import type { GatewayServiceDefinitionTransactionHooks } from "./service-stage.js";

export type GatewayServiceEnv = Record<string, string | undefined>;

export type GatewayService = {
  label: string;
  loadedText: string;
  notLoadedText: string;
  unsupportedReason?: string;
  stage: (args: GatewayServiceInstallArgs) => Promise<void>;
  install: (args: GatewayServiceInstallArgs) => Promise<void>;
  uninstall: (args: GatewayServiceManageArgs) => Promise<GatewayServiceUninstallResult>;
  start: (args: GatewayServiceControlArgs) => Promise<void>;
  stop: (args: GatewayServiceControlArgs) => Promise<void>;
  restart: (args: GatewayServiceControlArgs) => Promise<GatewayServiceRestartResult>;
  isLoaded: (args: GatewayServiceInspectionArgs) => Promise<boolean>;
  isEnabled?: (args: GatewayServiceEnvArgs) => Promise<boolean>;
  hasInstalledDefinition?: (args: GatewayServiceInspectionArgs) => Promise<boolean>;
  isAbsent?: (args: GatewayServiceEnvArgs & { strictCommandAbsent?: true }) => Promise<boolean>;
  readDefinitionMutationCapability?: (
    args: GatewayServiceEnvArgs & {
      environment?: GatewayServiceEnv;
      requireLoaded?: boolean;
      systemdReadBinding?: GatewayServiceReadOptions["systemdReadBinding"];
      systemdReadTarget?: GatewayServiceReadOptions["systemdReadTarget"];
    },
  ) => Promise<ServiceDefinitionMutationCapability>;
  readCommand: (
    env: GatewayServiceEnv,
    opts?: GatewayServiceReadOptions,
  ) => Promise<GatewayServiceCommandConfig | null>;
  readRuntime: (
    env: GatewayServiceEnv,
    opts?: GatewayServiceReadOptions,
  ) => Promise<GatewayServiceRuntime>;
};

export type GatewayServiceInstallArgs = {
  runtimePinUpdate?: DaemonRuntimePinUpdate;
  preserveAutoStart?: boolean;
  beforeMutation?: () => void | Promise<void>;
  beforeRecovery?: () => Promise<void>;
  assertCurrent?: () => void;
  env: GatewayServiceEnv;
  stdout: NodeJS.WritableStream;
  warn?: (message: string) => void;
  programArguments: string[];
  workingDirectory?: string;
  environment?: GatewayServiceEnv;
  environmentValueSources?: Record<string, GatewayServiceEnvironmentValueSource | undefined>;
  description?: string;
  startupFallbackTakeoverRuntime?: GatewayServiceRuntime;
  definitionTransaction?: GatewayServiceDefinitionTransactionHooks;
};

export type GatewayServiceManageArgs = Pick<GatewayServiceInstallArgs, "env" | "stdout" | "warn">;

export type GatewayServiceUninstallResult = "legacy-running" | void;

export type GatewayServiceControlArgs = {
  updateUserUnit?: SystemdUserUnitIdentity;
  deadline?: { remainingMs: () => number; signal: AbortSignal };
  onRestartAttempted?: () => void;
  updateHandoff?: { root: string; runId: string };
  beforeMutation?: () => void | Promise<void>;
  stdout: NodeJS.WritableStream;
  env?: GatewayServiceEnv;
  prepareRestart?: () => Promise<void>;
  disable?: boolean;
  preserveDefinition?: boolean;
  preserveAutoStart?: boolean;
  assertCurrent?: () => void;
  prepareEffect?: () => Promise<void>;
  beforeEffect?: () => void;
  systemdIdentity?: SystemdServiceIdentity;
  warn?: (message: string) => void;
  onMutation?: (mutation: GatewayLifecycleMutation) => void;
};

export type SystemdServiceIdentity = {
  scope: "user" | "system";
  unitName: string;
  unitPath: string;
  bus: { address: string } | { machine: string };
  busId: string;
  managerOwner: string;
  managerUid: number;
  serviceUser: string;
  rootServiceAccount?: string;
};

export type GatewayLifecycleMutationMode =
  | "enable"
  | "bootstrap"
  | "kickstart"
  | "bootout"
  | "disable"
  | "disable-bootout"
  | "handoff-kickstart"
  | "handoff-reload"
  | "systemctl-start"
  | "systemctl-stop"
  | "systemctl-restart"
  | "startup-entry-start"
  | "startup-entry-stop"
  | "startup-entry-restart"
  | "schtasks-start"
  | "schtasks-stop"
  | "schtasks-end"
  | "schtasks-restart"
  | "sigterm"
  | "sigusr1"
  | "rpc"
  | "launchd-bootstrap"
  | "service-repair"
  | "scheduled"
  | "deferred"
  | "coalesced"
  | "reload"
  | "start-after-exit";

export type GatewayLifecycleMutation = {
  mode: GatewayLifecycleMutationMode;
};

export type GatewayServiceRestartResult = { outcome: "completed" } | { outcome: "scheduled" };

export type GatewayServiceEnvArgs = {
  env?: GatewayServiceEnv;
  timeoutMs?: number;
  requireEffective?: boolean;
};

export type GatewayServiceInspectionArgs = GatewayServiceEnvArgs &
  Pick<GatewayServiceReadOptions, "commandInspection">;

export type GatewayServiceLoadStateReader = Pick<GatewayService, "isLoaded">;

export type GatewayServiceUnitInspection = {
  managerUid: number;
  assertCurrent: () => void;
  assertReadCurrent?: () => void;
};

export type SystemdServiceReadBinding = {
  readonly unit: string;
  readonly managerUid: number;
  readonly destination: string;
  verify: () => void;
  query: (
    args: string[],
    signatures: string[],
    deadline: number,
    inspection?: GatewayServiceUnitInspection,
  ) => Promise<unknown[] | null>;
  close: () => Promise<void>;
};

export type GatewayServiceCommandInspection =
  | { kind: "absent"; scheduledTask?: ScheduledTaskObservation }
  | {
      kind: "present";
      command?: GatewayServiceCommandConfig;
      systemdReadTarget?: SystemdServiceReadTarget;
      scheduledTask?: ScheduledTaskObservation;
    }
  | { kind: "unavailable"; error: unknown };

export type SystemdServiceReadTarget = Pick<
  SystemdServiceIdentity,
  "scope" | "unitName" | "unitPath"
>;

export type SystemdGatewayInstallation =
  | { kind: "none" }
  | { kind: "user"; user: SystemdServiceReadTarget }
  | { kind: "system"; system: SystemdServiceReadTarget }
  | {
      kind: "dueling";
      user: SystemdServiceReadTarget;
      system: SystemdServiceReadTarget;
    };

export type GatewayServiceReadOptions = {
  inspectStateIdentity?: boolean;
  checkDeadline?: () => number;
  systemdReadTarget?: SystemdServiceReadTarget;
  systemdReadBinding?: SystemdServiceReadBinding;
  timeoutMs?: number;
  requireEffective?: boolean;
  requireHostLauncher?: boolean;
  allowMissingDefinition?: boolean;
  commandInspection?: GatewayServiceCommandInspection;
  onCommandInspection?: (inspection: GatewayServiceCommandInspection) => void;
  onEffectiveExecutable?: (executable: string) => void;
  requireLoaded?: boolean;
  loadForInspection?: GatewayServiceUnitInspection;
};

export type ReadGatewayServiceStateArgs = GatewayServiceEnvArgs & {
  windowsStartupEntry?: string;
  systemdReadTarget?: GatewayServiceReadOptions["systemdReadTarget"];
  systemdInstallation?: GatewayServiceState["systemdInstallation"];
  requireEffective?: boolean;
  requireLoadedCommand?: boolean;
  requireExclusiveState?: true;
  loadForInspection?: GatewayServiceReadOptions["loadForInspection"];
  systemdReadBinding?: GatewayServiceReadOptions["systemdReadBinding"];
  validateEnvBeforeStatusRead?: (
    env: GatewayServiceEnv,
    inspection?: Pick<GatewayServiceState, "systemdInstallation" | "command">,
  ) => void;
};

export type GatewayServiceEnvironmentValueSource = "inline" | "file" | "inline-and-file";

export type GatewayServiceLoadState =
  | { status: "loaded" }
  | { status: "not-loaded" }
  | { status: "unknown"; detail: string; inspectionReason?: ServiceInspectionReason };

const SERVICE_DEFINITION_ARTIFACTS = {
  "service-directory":
    "service directory (~/.config/systemd/user) or its nearest existing ancestor",
  "state-directory": "service state directory or its nearest existing ancestor",
  "definition-directory": "loaded service definition directory",
  "service-file": "service file",
} as const;

const SERVICE_DEFINITION_REASONS = {
  "unsafe-permissions":
    "is group/world-writable. Inspect ownership and permissions locally. If the path is yours and not intentionally shared, remove group/other write access with chmod go-w <path>, then retry. Use 0700 for private directories; ask the deployment owner about shared paths. Do not use recursive chmod or sudo to bypass this check.",
  "invalid-artifact":
    "has an unexpected file type. Inspect the service directories and files locally; have their owner repair the layout before retrying. Changing permissions alone will not repair it.",
  symlink:
    "is a symbolic link. Ask the deployment owner to replace the managed file through the deployment process; OpenClaw will not rewrite the link or its target.",
  "foreign-owner":
    "belongs to another account. Ask the privileged deployment owner to repair or replace it; do not take ownership or use --force to bypass this check.",
  "sealed-mount":
    "cannot be replaced on its mount. Ask the deployment owner to update the mounted artifact or deployment; chmod and --force cannot make it replaceable.",
  "system-owned":
    "is owned by a system service. Ask the privileged deployment owner to update it; do not create a competing user service.",
  "system-ownership-unverified":
    "has unverifiable system-service ownership. Restore system service-manager and filesystem inspection access from the service account, then retry; do not create a competing user service.",
  "inspection-failed":
    "cannot be safely inspected. Inspect service definition access and native service-manager availability from the service account, then retry. Do not share config or environment contents.",
} as const;

export type ServiceDefinitionMutationArtifact = keyof typeof SERVICE_DEFINITION_ARTIFACTS;
export type ServiceDefinitionMutationCapability =
  | { kind: "writable" }
  | {
      kind: "sealed" | "unknown";
      reason: keyof typeof SERVICE_DEFINITION_REASONS;
      artifact?: ServiceDefinitionMutationArtifact;
      path?: string;
    };

export function assertServiceDefinitionWritable(capability: ServiceDefinitionMutationCapability) {
  if (capability.kind !== "writable") {
    throw new Error(formatServiceDefinitionRefusal(capability));
  }
}

export function formatServiceDefinitionRefusal(
  capability: Exclude<ServiceDefinitionMutationCapability, { kind: "writable" }>,
): string {
  const reason = Object.hasOwn(SERVICE_DEFINITION_REASONS, capability.reason)
    ? capability.reason
    : "inspection-failed";
  const artifact =
    capability.artifact && Object.hasOwn(SERVICE_DEFINITION_ARTIFACTS, capability.artifact)
      ? SERVICE_DEFINITION_ARTIFACTS[capability.artifact]
      : "service definition";
  const code =
    capability.kind === "sealed" ? "SERVICE_DEFINITION_SEALED" : "SERVICE_DEFINITION_UNKNOWN";
  const location = capability.path ? ` ${JSON.stringify(capability.path)}` : "";
  return `${code}: [${reason}] The ${artifact}${location} ${SERVICE_DEFINITION_REASONS[reason]}`;
}

export type GatewayServiceCommandSnapshot = {
  programArguments: string[];
  workingDirectory?: string;
  environment?: Record<string, string>;
  environmentValueSources?: Record<string, GatewayServiceEnvironmentValueSource>;
  stateIdentityUnverified?: true;
};

export type GatewayServiceManagedOverrides = {
  launcher?: "command" | "working-directory";
  environment?: true | { keys?: string[]; resetInline?: true; resetFiles?: true };
};

export type GatewayServiceCommandConfig = GatewayServiceCommandSnapshot & {
  sourcePath?: string;
  definitionPaths?: string[];
  startupEntryPaths?: string[];
  managedDefinition?: GatewayServiceCommandSnapshot;
  managedOverrides?: GatewayServiceManagedOverrides;
  reloadPending?: true;
  foreignServiceAccount?: string;
};

export function resolveManagedGatewayServiceCommand(
  command: GatewayServiceCommandConfig | null | undefined,
): GatewayServiceCommandSnapshot | null {
  return command?.managedDefinition ?? command ?? null;
}

export function hasGatewayServiceDefinitionOverrides(
  command: GatewayServiceCommandConfig | null | undefined,
): boolean {
  return command?.managedOverrides
    ? Object.keys(command.managedOverrides).length > 0
    : Boolean(command?.managedDefinition);
}

export function canPreserveGatewayServiceDefinitionOverrides(
  command: GatewayServiceCommandConfig | null | undefined,
): boolean {
  return (
    !hasGatewayServiceDefinitionOverrides(command) ||
    Boolean(
      command?.managedDefinition &&
      command.managedOverrides &&
      !hasGatewayServiceLauncherOverride(command) &&
      resolveManagedGatewayServiceProcessEnv(command, {}) !== null,
    )
  );
}

export function hasGatewayServiceLauncherOverride(
  command: GatewayServiceCommandConfig | null | undefined,
  options?: { includeWorkingDirectory?: boolean },
): boolean {
  const managedOverrides = command?.managedOverrides;
  const includeWorkingDirectory = options?.includeWorkingDirectory !== false;
  if (managedOverrides) {
    return Boolean(
      managedOverrides.launcher &&
      (includeWorkingDirectory || managedOverrides.launcher !== "working-directory"),
    );
  }
  const managedDefinition = command?.managedDefinition;
  return Boolean(
    managedDefinition &&
    ((includeWorkingDirectory && managedDefinition.workingDirectory !== command.workingDirectory) ||
      managedDefinition.programArguments.join("\0") !== command.programArguments.join("\0")),
  );
}

export function hasGatewayServiceEnvironmentOverride(
  command: GatewayServiceCommandConfig | null | undefined,
  keys: readonly string[],
  options?: {
    normalizeKey?: (key: string) => string | null;
    environmentValueSources?: Record<string, GatewayServiceEnvironmentValueSource | undefined>;
    ignoreResets?: boolean;
  },
): boolean {
  const managedOverrides = command?.managedOverrides;
  if (!managedOverrides) {
    return hasGatewayServiceEnvironmentDifference(command, keys);
  }
  const environment = managedOverrides.environment;
  if (environment === true || !environment) {
    return environment === true && keys.length > 0;
  }
  const normalize = options?.normalizeKey ?? ((key: string) => key);
  const ownedKeys = new Set(environment.keys?.map(normalize));
  const sources =
    options?.environmentValueSources ?? command.managedDefinition?.environmentValueSources;
  return keys.some((key) => {
    const normalized = normalize(key);
    if (normalized !== null && ownedKeys.has(normalized)) {
      return true;
    }
    if (options?.ignoreResets) {
      return false;
    }
    const source =
      sources?.[key] ??
      (options?.normalizeKey &&
        Object.entries(sources ?? {}).find(([rawKey]) => normalize(rawKey) === normalized)?.[1]) ??
      "inline";
    return Boolean(
      (environment.resetInline && source !== "file") ||
      (environment.resetFiles && source !== "inline"),
    );
  });
}

export function hasGatewayServiceEnvironmentDifference(
  command: GatewayServiceCommandConfig | null | undefined,
  keys: readonly string[],
): boolean {
  const managedDefinition = command?.managedDefinition;
  return Boolean(
    managedDefinition &&
    keys.some(
      (key) =>
        command.environment?.[key] !== managedDefinition.environment?.[key] ||
        (command.environmentValueSources?.[key] ?? "inline") !==
          (managedDefinition.environmentValueSources?.[key] ?? "inline"),
    ),
  );
}

export function resolveManagedGatewayServiceProcessEnv(
  command: GatewayServiceCommandConfig | null | undefined,
  processEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv | null {
  const overrides = command?.managedOverrides?.environment;
  if (overrides === true || overrides?.resetInline || overrides?.resetFiles) {
    return null;
  }
  const managedEnvironment = resolveManagedGatewayServiceCommand(command)?.environment;
  const environment = { ...processEnv, ...managedEnvironment };
  for (const key of [...Object.keys(command?.environment ?? {}), ...(overrides?.keys ?? [])]) {
    if (!Object.hasOwn(managedEnvironment ?? {}, key)) {
      delete environment[key];
    }
  }
  return environment;
}

export type GatewayServiceState = {
  systemdInstallation?: SystemdGatewayInstallation;
  inspectionReason?: ServiceInspectionReason;
  installed: boolean;
  loadState: GatewayServiceLoadState;
  running: boolean;
  env: GatewayServiceEnv;
  command: GatewayServiceCommandConfig | null;
  effectiveExecutable?: string;
  definitionMutationCapability?: ServiceDefinitionMutationCapability;
  runtime?: GatewayServiceRuntime;
};

export type GatewayServiceStartRepairIssue = {
  message: string;
  missingEntrypoint?: string;
};

export type GatewayServiceStartResult =
  | {
      outcome: "already-running";
      state: GatewayServiceState;
      issues: GatewayServiceStartRepairIssue[];
    }
  | { outcome: "started"; state: GatewayServiceState }
  | { outcome: "missing-install"; state: GatewayServiceState }
  | {
      outcome: "repair-required";
      state: GatewayServiceState;
      issues: GatewayServiceStartRepairIssue[];
    };

export type GatewayServiceRenderArgs = {
  description?: string;
  programArguments: string[];
  workingDirectory?: string;
  environment?: GatewayServiceEnv;
  environmentFiles?: string[];
};
