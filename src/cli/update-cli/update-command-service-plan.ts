import fs from "node:fs/promises";
import path from "node:path";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { createConfigIO } from "../../config/io.js";
import { isNamedProfile, resolveGatewayPort } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveLegacyGatewayProfileUnit } from "../../daemon/constants.js";
import { isBunRuntime } from "../../daemon/runtime-binary.js";
import { resolvePinnedDaemonRuntimePath } from "../../daemon/runtime-paths.js";
import {
  ServiceOwnershipRefusalError,
  formatServiceInspectionReason,
  ServiceStartRefusalError,
  type ServiceInspectionReason,
} from "../../daemon/service-inspection-error.js";
import {
  gatewayServiceCommandMatchesRoot,
  resolveGatewayServiceInstallationRefreshRoot,
  resolveManagedServiceNodeRunner,
  resolveServiceEntrypointIndex,
  summarizeGatewayServiceLayout,
} from "../../daemon/service-layout.js";
import { withGatewayServiceOperationLock } from "../../daemon/service-operation-lock.js";
import {
  canPreserveGatewayServiceDefinitionOverrides,
  formatServiceDefinitionRefusal,
  hasGatewayServiceDefinitionOverrides,
  resolveManagedGatewayServiceCommand,
  type GatewayServiceCommandConfig,
  type GatewayServiceState,
  type GatewayServiceUnitInspection,
} from "../../daemon/service-types.js";
import {
  readGatewayServiceState,
  resolveGatewayService,
  type GatewayService,
} from "../../daemon/service.js";
import {
  assertLegacySystemdLauncher,
  findSystemdGatewayScope,
} from "../../daemon/systemd-scope.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import {
  assertGatewayServiceMutationAllowed,
  resolveGatewayServiceInspectionIdentity,
  SystemdProfileConflictError,
} from "../../infra/gateway-supervision.js";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleaseEntrypointForForwardingTree,
} from "../../infra/git-release-paths.js";
import { formatInstallOwnerMessage, readInstallOwner } from "../../infra/install-owner.js";
import { probePortUsage } from "../../infra/ports-probe.js";
import { parseTcpPortFromArgs } from "../../infra/tcp-port.js";
import {
  createUpdateFailureFact,
  type UpdateFailureFact,
} from "../../infra/update-failure-facts.js";
import type { UPDATE_PREFLIGHT_DETAILS } from "../../infra/update-preflight-details.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "../../infra/update-run-timeouts.js";
import {
  createSystemPackageOwnershipInspection,
  type SystemPackageOwnershipInspection,
} from "../../infra/update-system-package-ownership.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import { defaultRuntime } from "../../runtime.js";
import { isSystemServiceSource } from "../../update/convert-service.js";
import { formatRecoveryCommand } from "../command-format.js";
import { resolveNodeRunner } from "./shared.js";
import type {
  ManagedGatewayUpdateVerdict,
  ManagedServicePackageUpdatePlan,
  ManagedServiceStopParams,
} from "./update-command-service-context-types.js";
import {
  resolveRecoveryCommandEnv,
  resolveUpdateServiceHeapEnv,
} from "./update-command-service-env.js";

export class GatewayServiceUpdateOwnershipError extends Error {
  readonly failureFacts: UpdateFailureFact[];

  constructor(
    message: string | { message: string; failureFacts: UpdateFailureFact[] },
    cause: unknown,
    inspectionReason?: ServiceInspectionReason,
    code?: keyof typeof UPDATE_PREFLIGHT_DETAILS,
  ) {
    super(typeof message === "string" ? message : message.message, { cause });
    this.name = "GatewayServiceUpdateOwnershipError";
    this.failureFacts =
      typeof message !== "string"
        ? message.failureFacts
        : serviceFailureFacts(message, inspectionReason ?? code ?? "service-ownership-unverified");
  }
}

function serviceFailureFacts(message: string, code: string): UpdateFailureFact[] {
  return message
    .split("\n")
    .filter((line, index) => index === 0 || !line.startsWith(GATEWAY_SERVICE_INSPECTION_WARNING))
    .slice(0, 5)
    .map((line) => createUpdateFailureFact({ check: "managed-service", code, message: line }));
}

export function collectServiceInspectionFailureFacts(
  verdict: ManagedGatewayUpdateVerdict | undefined,
): UpdateFailureFact[] | undefined {
  return verdict?.kind === "unavailable"
    ? serviceFailureFacts(
        verdict.message,
        verdict.inspectionReason ?? "service-inspection-unavailable",
      )
    : undefined;
}

export function assertGatewayServiceAdmissionUnchanged(
  expectedService: { serviceUpdateVerdict?: ManagedGatewayUpdateVerdict } | undefined,
  serviceUpdateVerdict: ManagedGatewayUpdateVerdict,
): void {
  const expectedVerdict = expectedService?.serviceUpdateVerdict;
  if (expectedVerdict && expectedVerdict.kind !== serviceUpdateVerdict.kind) {
    throw new GatewayServiceUpdateOwnershipError(
      serviceUpdateVerdict.kind === "unavailable"
        ? `Gateway service inspection is unavailable. Run \`systemctl --user status openclaw-gateway\` and \`openclaw gateway status --deep\` before retrying.\n${serviceUpdateVerdict.message}`
        : "Gateway service ownership changed after database admission; run `openclaw gateway status --deep` and retry.",
      undefined,
      serviceUpdateVerdict.kind === "unavailable"
        ? serviceUpdateVerdict.inspectionReason
        : undefined,
      serviceUpdateVerdict.kind === "unavailable" ? undefined : "service-ownership-changed",
    );
  }
  if (
    expectedVerdict?.kind === "owned" &&
    serviceUpdateVerdict.kind === "owned" &&
    expectedVerdict.fingerprint !== serviceUpdateVerdict.fingerprint
  ) {
    throw new GatewayServiceUpdateOwnershipError(
      "Gateway service definition changed after database admission; retry against its current configuration.",
      undefined,
      undefined,
      "service-definition-changed",
    );
  }
}

export function resolveGatewayServiceManagementBlockMessageForUpdate(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    assertGatewayServiceManagementAllowedForUpdate(resolveGatewayServiceInspectionIdentity(env));
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function inspectedUpdateUserUnit(
  inspection?: Pick<GatewayServiceState, "systemdInstallation" | "command">,
) {
  const installation = inspection?.systemdInstallation;
  return installation?.kind === "user"
    ? {
        unitName: installation.user.unitName,
        savedUnit: inspection?.command?.environment?.OPENCLAW_SYSTEMD_UNIT,
      }
    : undefined;
}

export function assertGatewayServiceManagementAllowedForUpdate(
  env: NodeJS.ProcessEnv = process.env,
  inspection?: Pick<GatewayServiceState, "systemdInstallation" | "command">,
): void {
  try {
    assertGatewayServiceMutationAllowed(
      "manage the gateway service during update",
      env,
      undefined,
      inspectedUpdateUserUnit(inspection),
    );
  } catch (err) {
    throw new GatewayServiceUpdateOwnershipError(
      err instanceof Error ? err.message : String(err),
      err,
      undefined,
      "service-mutation-refused",
    );
  }
}

export function isGatewayServiceManagementAllowedForUpdate(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveGatewayServiceManagementBlockMessageForUpdate(env) === undefined;
}

export const GATEWAY_SERVICE_INSPECTION_WARNING =
  "Gateway service inspection is unavailable; automatic service restart was skipped. Any recorded service definition was left unchanged.";

export function gatewayServiceInspectionWarning(env: NodeJS.ProcessEnv = process.env): string {
  return `${GATEWAY_SERVICE_INSPECTION_WARNING} Inspect it with \`${formatRecoveryCommand("openclaw gateway status --deep", env)}\`.`;
}

export async function serviceInspectionWarningMessage(
  state?: GatewayServiceState,
  env: NodeJS.ProcessEnv = state?.env ?? process.env,
  renderEnv: NodeJS.ProcessEnv = env,
): Promise<string> {
  const owner = await readActiveGatewayLockIdentity({ env, timeoutMs: 1_000 }).catch(
    () => undefined,
  );
  const recoveryEnv = resolveRecoveryCommandEnv(renderEnv);
  const runtime = state?.runtime;
  const warning = [
    gatewayServiceInspectionWarning(recoveryEnv),
    owner
      ? `A Gateway (pid ${owner.pid}, state owner since ${owner.createdAt}) holds the state.`
      : "",
    state?.installed || state?.command?.sourcePath
      ? "A service definition is present and was left unchanged."
      : "",
    `Stop the Gateway through its owner (\`${formatRecoveryCommand("openclaw gateway stop --force", recoveryEnv)}\` for the managed service), then run \`${formatRecoveryCommand("openclaw update repair", recoveryEnv)}\`.`,
  ]
    .filter(Boolean)
    .join(" ");
  if (state?.inspectionReason) {
    return `${state.runtime?.inspectionFailure?.detail ?? formatServiceInspectionReason(state.inspectionReason)}\n${warning}`;
  }
  if (process.platform === "freebsd") {
    return `${warning} On FreeBSD, use the Gateway's rc.d or foreground process owner for service management.`;
  }
  const tasksCurrent = runtime?.systemd?.tasksCurrent;
  if (
    process.platform === "linux" &&
    runtime?.status === "unknown" &&
    (runtime.state === "inactive" || runtime.state === "failed") &&
    !runtime.pid &&
    tasksCurrent !== undefined &&
    tasksCurrent > 0
  ) {
    return `${warning} Processes remain in the systemd service cgroup (${tasksCurrent} tasks). Have their owner stop them before state maintenance.`;
  }
  const detail = runtime?.inspectionFailure?.detail;
  return detail && (process.platform !== "linux" || /^(?:systemctl|busctl) --/.test(detail))
    ? `${detail}\n${warning}`
    : warning;
}

export function observedSystemdManagerUid(state: GatewayServiceState): number | undefined {
  const uid = state.runtime?.systemd?.managerUid;
  return typeof uid === "number" && Number.isInteger(uid) && uid >= 0 && uid < 0xffffffff
    ? uid
    : undefined;
}

export async function inspectManagedGatewayServiceBeforeUpdate(params: {
  root?: string;
  state: GatewayServiceState;
  updateInstallKind?: ManagedServiceStopParams["updateInstallKind"];
  retainedCommand?: boolean;
  allowIncompleteInspection?: boolean;
  allowInstallRootChange?: boolean;
  renderEnv?: NodeJS.ProcessEnv;
}): Promise<ManagedGatewayUpdateVerdict> {
  const { state } = params;
  const refusal = state.runtime?.systemd?.startRefusal;
  if (refusal) {
    throw new GatewayServiceUpdateOwnershipError(
      refusal.message,
      new ServiceStartRefusalError(refusal),
      undefined,
      "service-mutation-refused",
    );
  }
  const { command } = state;
  const unavailable = async (): Promise<ManagedGatewayUpdateVerdict> => ({
    kind: "unavailable",
    message: await serviceInspectionWarningMessage(
      state,
      state.env,
      params.renderEnv ?? process.env,
    ),
    ...(state.inspectionReason ? { inspectionReason: state.inspectionReason } : {}),
  });
  if (!command) {
    return !state.installed &&
      state.loadState.status === "not-loaded" &&
      !state.running &&
      state.runtime?.missingUnit &&
      (await readActiveGatewayLockIdentity({ env: state.env, requireInspection: true }).then(
        (identity) => !identity,
        () => false,
      )) &&
      (await probePortUsage(await resolveUpdatedGatewayRestartPort({ serviceEnv: state.env }))) ===
        "free"
      ? { kind: "absent" }
      : unavailable();
  }
  if (process.platform === "win32" && !command.sourcePath) {
    return unavailable();
  }
  if (
    !params.allowIncompleteInspection &&
    (state.loadState.status === "unknown" ||
      (state.runtime?.status !== "running" && state.runtime?.status !== "stopped") ||
      (process.platform === "linux" && observedSystemdManagerUid(state) === undefined))
  ) {
    return unavailable();
  }
  const { startupEntryPaths: _startupEntryPaths, ...fingerprintCommand } = command;
  if (!hasGatewayServiceDefinitionOverrides(fingerprintCommand)) {
    delete fingerprintCommand.managedDefinition;
    delete fingerprintCommand.managedOverrides;
  }
  const serialized = stableStringify(fingerprintCommand);
  if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) {
    return unavailable();
  }
  const layout = await summarizeGatewayServiceLayout(command);
  const installOwner = await readInstallOwner(layout?.packageRootReal ?? null);
  if (installOwner) {
    throw new GatewayServiceUpdateOwnershipError(
      formatInstallOwnerMessage(installOwner),
      undefined,
      undefined,
      "service-mutation-refused",
    );
  }
  const root = params.root ?? layout?.packageRootReal;
  if (!root) {
    return unavailable();
  }
  const ownsRoot = await gatewayServiceCommandUsesRoot({ root, command });
  if (ownsRoot === null && !params.retainedCommand) {
    return unavailable();
  }
  if (ownsRoot === false) {
    const serviceRoot = params.allowInstallRootChange
      ? await resolveGatewayServiceInstallationRefreshRoot({ root, state })
      : undefined;
    if (serviceRoot) {
      return {
        kind: "owned",
        root: serviceRoot,
        fingerprint: sha256Hex(serialized),
        refreshDefinition: true,
        requiresInstallRootRefresh: true,
      };
    }
    return { kind: "foreign" };
  }
  const fingerprint = sha256Hex(serialized);
  if (!ownsRoot) {
    return { kind: "unresolved", root, fingerprint };
  }
  const capability = state.definitionMutationCapability ?? { kind: "writable" };
  const attached =
    command.programArguments.some((arg) => path.basename(arg) === GIT_RELEASE_LAUNCHER) ||
    isForwardedServiceEntrypoint(command);
  return {
    kind: "owned",
    root,
    fingerprint,
    refreshDefinition:
      capability.kind === "writable" && (params.updateInstallKind === "package" || !attached),
    ...(!attached &&
    !isSystemServiceSource(command.sourcePath) &&
    capability.kind !== "writable" &&
    (capability.kind === "unknown" ||
      (capability.reason !== "system-owned" && isNamedProfile(state.env)))
      ? { definitionRefusal: formatServiceDefinitionRefusal(capability) }
      : {}),
  };
}

export function readGatewayServiceStateForUpdate(
  service: GatewayService,
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs?: number,
  inspection?: { managerUid: number | undefined; assertCurrent: () => void },
): Promise<GatewayServiceState> {
  const read = (loadForInspection?: GatewayServiceUnitInspection) =>
    readGatewayServiceState(service, {
      env,
      requireEffective: true,
      requireLoadedCommand: true,
      requireExclusiveState: true,
      loadForInspection,
      validateEnvBeforeStatusRead: assertGatewayServiceManagementAllowedForUpdate,
      timeoutMs,
    })
      .then((state) => ({
        ...state,
        env: resolveUpdateServiceHeapEnv(state.env, env, state.command?.programArguments),
      }))
      .catch((error: unknown) => {
        if (
          error instanceof ServiceStartRefusalError ||
          (error instanceof ServiceOwnershipRefusalError &&
            error.reason === "systemd-competing-managers")
        ) {
          throw new GatewayServiceUpdateOwnershipError(
            error instanceof ServiceOwnershipRefusalError
              ? `Update stopped. ${error.message}`
              : error.message,
            error,
            undefined,
            "service-mutation-refused",
          );
        }
        throw error;
      });
  if (process.platform !== "linux" || inspection?.managerUid === undefined) {
    return read();
  }
  const { managerUid } = inspection;
  return withGatewayServiceOperationLock(env ?? process.env, async (assertNative) => {
    const assertCurrent = () => {
      assertNative();
      inspection.assertCurrent();
    };
    assertCurrent();
    const state = await read({ managerUid, assertCurrent, assertReadCurrent: assertNative });
    assertCurrent();
    return state;
  });
}

export function isUpdateServiceManagerAvailable(inspect: Promise<boolean>): Promise<boolean> {
  return inspect.then(
    () => true,
    (error: unknown) => {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      return false;
    },
  );
}

export async function readManagedGatewayServiceForUpdate(
  env: NodeJS.ProcessEnv,
  root?: string,
  allowInstallRootChange = false,
) {
  return await withCommandProcessScope(async () => {
    let service: ReturnType<typeof resolveGatewayService> | undefined;
    try {
      service = resolveGatewayService();
      const identity = resolveGatewayServiceInspectionIdentity(env);
      if (identity !== env) {
        const user = await findSystemdGatewayScope(identity, "user", { requireLoaded: true });
        assertGatewayServiceManagementAllowedForUpdate(
          env,
          user ? { systemdInstallation: { kind: "user", user }, command: null } : undefined,
        );
      }
      const state = await readGatewayServiceStateForUpdate(service, identity);
      if (identity !== env) {
        assertGatewayServiceManagementAllowedForUpdate(env, state);
      }
      if (!state.command) {
        return null;
      }
      const inspection = await inspectManagedGatewayServiceBeforeUpdate({
        state,
        root,
        allowInstallRootChange,
      });
      return inspection.kind === "owned"
        ? { ...state, command: state.command, verdict: inspection }
        : null;
    } catch (error) {
      if (
        hasCommandProcessCleanupError(error) ||
        (error instanceof GatewayServiceUpdateOwnershipError &&
          (error.cause instanceof ServiceStartRefusalError ||
            error.cause instanceof ServiceOwnershipRefusalError ||
            error.cause instanceof SystemdProfileConflictError))
      ) {
        throw error;
      }
      if (error instanceof GatewayServiceUpdateOwnershipError && service) {
        const available = await isUpdateServiceManagerAvailable(service.isLoaded({ env }));
        if (available) {
          throw error;
        }
      }
      return null;
    }
  });
}

export async function tryRealpathOrResolve(value: string): Promise<string> {
  return await fs.realpath(path.resolve(value)).catch(() => path.resolve(value));
}

export function logManagedServicePackageUpdatePlan(plan: ManagedServicePackageUpdatePlan): void {
  const { rootRedirect, nodeRunner } = plan;
  if (rootRedirect) {
    defaultRuntime.log(
      theme.muted(`Targeting managed gateway service package root: ${rootRedirect.root}`),
    );
    defaultRuntime.log(
      theme.warn(
        `Shell OpenClaw root differs from the managed gateway service root: ${rootRedirect.previousRoot}`,
      ),
    );
    if (nodeRunner) {
      defaultRuntime.log(theme.muted(`Managed gateway service runtime: ${nodeRunner}`));
    }
  } else if (plan.serviceRoot) {
    defaultRuntime.log(
      theme.muted(
        `Updating this installation and rebinding the managed Gateway from ${plan.serviceRoot} after ownership and runtime verification.`,
      ),
    );
  } else if (nodeRunner) {
    defaultRuntime.log(
      theme.warn(
        `Current runtime (${resolveNodeRunner()}) differs from the managed gateway service runtime (${nodeRunner}).`,
      ),
    );
    defaultRuntime.log(
      theme.muted(
        "Using the managed service runtime for this update so the gateway can start after the upgrade.",
      ),
    );
  }
}

export async function resolveManagedServicePackageUpdatePlan(params: {
  root: string;
  pkgOwnership?: SystemPackageOwnershipInspection;
  rebind?: boolean;
}): Promise<ManagedServicePackageUpdatePlan> {
  const pkgOwnership =
    params.pkgOwnership ?? createSystemPackageOwnershipInspection(UPDATE_RUNNER_TIMEOUT_MS);
  await pkgOwnership.assertUnowned(params.root);
  const plan: ManagedServicePackageUpdatePlan = {
    rootRedirect: null,
    serviceUnitTarget: "not inspected (service management unavailable)",
  };
  if (!isGatewayServiceManagementAllowedForUpdate(process.env)) {
    return plan;
  }
  const inspected = await readManagedGatewayServiceForUpdate(process.env);
  if (inspected?.systemdInstallation?.kind === "user") {
    if (
      inspected.verdict.refreshDefinition &&
      inspected.systemdInstallation.user.unitName ===
        resolveLegacyGatewayProfileUnit(process.env.OPENCLAW_PROFILE)
    ) {
      assertLegacySystemdLauncher(inspected.command);
    }
  }
  const command = inspected?.command ?? null;
  const layout = await summarizeGatewayServiceLayout(command);
  plan.serviceUnitTarget = layout?.entrypoint ?? "no service entrypoint found";
  if (!inspected || !layout?.packageRootReal) {
    return plan;
  }
  const serviceRoot = layout?.packageRoot;
  await pkgOwnership.assertUnowned(serviceRoot);
  const differentRoot = (await tryRealpathOrResolve(params.root)) !== layout.packageRootReal;
  if (layout.entrypointSourceCheckout && differentRoot) {
    return plan;
  }
  const executable = command?.programArguments[0];
  const serviceBun = executable && isBunRuntime(executable);
  const serviceNode = serviceBun
    ? await resolvePinnedDaemonRuntimePath(executable, "bun", inspected.env)
    : resolveManagedServiceNodeRunner(command);
  plan.service = {
    running: inspected.running,
    serviceUpdateVerdict: inspected.verdict,
    serviceEnv: inspected.env,
    serviceDefinitionEnv: resolveManagedGatewayServiceCommand(command)?.environment ?? {},
    serviceNodeRunner: serviceNode,
  };
  if (
    serviceNode &&
    (differentRoot ||
      serviceBun ||
      (await tryRealpathOrResolve(serviceNode)) !==
        (await tryRealpathOrResolve(resolveNodeRunner())))
  ) {
    plan.nodeRunner = serviceNode;
  }
  if (serviceRoot && differentRoot) {
    if (
      !serviceBun &&
      params.rebind !== false &&
      process.platform !== "win32" &&
      canPreserveGatewayServiceDefinitionOverrides(command) &&
      inspected.verdict.refreshDefinition
    ) {
      plan.serviceRoot = serviceRoot;
    } else {
      plan.rootRedirect = { root: serviceRoot, previousRoot: params.root };
    }
  }
  return plan;
}

function isForwardedServiceEntrypoint(command: GatewayServiceCommandConfig): boolean {
  const index = resolveServiceEntrypointIndex(command.programArguments);
  const entrypoint = index === undefined ? undefined : command.programArguments[index];
  return (
    entrypoint !== undefined &&
    path.isAbsolute(entrypoint) &&
    resolveGitReleaseEntrypointForForwardingTree(entrypoint) !== null
  );
}

export async function gatewayServiceCommandUsesRoot(params: {
  root: string | undefined;
  env?: NodeJS.ProcessEnv;
  command?: GatewayServiceCommandConfig | null;
}): Promise<boolean | null> {
  const expectedRoot = normalizeOptionalString(params.root);
  if (!expectedRoot) {
    return null;
  }
  const command =
    params.command === undefined
      ? isGatewayServiceManagementAllowedForUpdate(params.env ?? process.env)
        ? ((await readManagedGatewayServiceForUpdate(params.env ?? process.env))?.command ?? null)
        : null
      : params.command;
  return await gatewayServiceCommandMatchesRoot(expectedRoot, command);
}

export async function resolveUpdatedGatewayRestartPort(params: {
  config?: OpenClawConfig;
  processEnv?: NodeJS.ProcessEnv;
  serviceEnv?: NodeJS.ProcessEnv;
  serviceCommand?: GatewayServiceCommandConfig | null;
}): Promise<number> {
  const env = params.serviceEnv ?? params.processEnv ?? process.env;
  let config = params.config;
  const serviceCommand = params.serviceCommand?.foreignServiceAccount
    ? null
    : params.serviceCommand;
  if (serviceCommand) {
    const port = parseTcpPortFromArgs(serviceCommand.programArguments);
    if (port !== null) {
      return port;
    }
  }
  if (serviceCommand || !config) {
    config = await createConfigIO({
      env,
      observe: false,
      pluginValidation: "skip",
      suppressFutureVersionWarning: true,
    }).readBestEffortConfig();
  }
  return resolveGatewayPort(config, env);
}
