import fs from "node:fs/promises";
import path from "node:path";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { createConfigIO } from "../../config/io.js";
import { resolveGatewayPort } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isBunRuntime } from "../../daemon/runtime-binary.js";
import { resolvePinnedDaemonRuntimePath } from "../../daemon/runtime-paths.js";
import {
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
import { sha256Hex } from "../../infra/crypto-digest.js";
import { readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import { assertGatewayServiceMutationAllowed } from "../../infra/gateway-supervision.js";
// Read-only managed Gateway ownership and runtime selection for update planning.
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
import { formatCliCommand } from "../command-format.js";
import { resolveNodeRunner } from "./shared.js";
import type {
  ManagedGatewayUpdateVerdict,
  ManagedServicePackageUpdatePlan,
  ManagedServiceStopParams,
} from "./update-command-service-context-types.js";
import { resolveUpdateServiceHeapEnv } from "./update-command-service-env.js";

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
    // Permission to refresh a writable definition after install does not allow
    // its environment to change between database admission and native preparation.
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
    assertGatewayServiceManagementAllowedForUpdate(env);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function assertGatewayServiceManagementAllowedForUpdate(
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    assertGatewayServiceMutationAllowed("manage the gateway service during update", env);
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
  "Gateway service inspection is unavailable; automatic service restart was skipped. Any recorded service definition was left unchanged; inspect it with `openclaw gateway status --deep`.";

export async function serviceInspectionWarningMessage(
  state?: GatewayServiceState,
  env: NodeJS.ProcessEnv = state?.env ?? process.env,
): Promise<string> {
  const owner = await readActiveGatewayLockIdentity({ env, timeoutMs: 1_000 }).catch(
    () => undefined,
  );
  const runtime = state?.runtime;
  const warning = [
    GATEWAY_SERVICE_INSPECTION_WARNING,
    owner
      ? `A Gateway (pid ${owner.pid}, state owner since ${owner.createdAt}) holds the state.`
      : "",
    state?.installed || state?.command?.sourcePath
      ? "A service definition is present and was left unchanged."
      : "",
    `Stop the Gateway through its owner (\`${formatCliCommand("openclaw gateway stop --force")}\` for the managed service), then run \`${formatCliCommand("openclaw update repair")}\`.`,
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
    message: await serviceInspectionWarningMessage(state),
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
  // Direct Windows actions are readable, but the updater cannot restore them
  // through its managed CMD/VBS definition and control owners.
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
  // Updaters through 2026.9.4 omit selection provenance and known-empty systemd overrides.
  // Keep their fingerprint while discovery and runtime pinning retain the full snapshot.
  const { startupEntryPaths: _startupEntryPaths, ...fingerprintCommand } = command;
  if (!hasGatewayServiceDefinitionOverrides(fingerprintCommand)) {
    delete fingerprintCommand.managedDefinition;
    delete fingerprintCommand.managedOverrides;
  }
  const serialized = stableStringify(fingerprintCommand);
  if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) {
    return unavailable();
  }
  // The service's payload owner also controls updates invoked from another installation.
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
  // Early selection verifies the service's own package before it may redirect the invoker.
  const root = params.root ?? layout?.packageRootReal;
  if (!root) {
    return unavailable();
  }
  // Lifecycle authority follows the effective launcher, not the writable base
  // that a drop-in may replace with a different installation.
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
  return ownsRoot
    ? {
        kind: "owned",
        root,
        fingerprint,
        // Git releases switch behind a stable launcher; leaving Git for a package
        // instead requires rebinding the same owned definition.
        refreshDefinition:
          (state.definitionMutationCapability?.kind ?? "writable") === "writable" &&
          (params.updateInstallKind === "package" ||
            (!command.programArguments.some((arg) => path.basename(arg) === GIT_RELEASE_LAUNCHER) &&
              !isForwardedServiceEntrypoint(command))),
      }
    : { kind: "unresolved", root, fingerprint };
}

/** Update ownership requires the effective loaded command and an admitted manager route. */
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
      loadForInspection,
      validateEnvBeforeStatusRead: assertGatewayServiceManagementAllowedForUpdate,
      timeoutMs,
    })
      .then((state) => ({
        ...state,
        env: resolveUpdateServiceHeapEnv(state.env, env, state.command?.programArguments),
      }))
      .catch((error: unknown) => {
        if (error instanceof ServiceStartRefusalError) {
          throw new GatewayServiceUpdateOwnershipError(
            error.message,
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
  // systemd may collect a stopped unit; loading its metadata retains both owners.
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

/** Manager availability is distinct from a loaded unit; uncertain cleanup remains fatal. */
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

/** Recorded launchers cannot select an update's package, Node, or state without live inspection. */
export async function readManagedGatewayServiceForUpdate(
  env: NodeJS.ProcessEnv,
  root?: string,
  allowInstallRootChange = false,
) {
  return await withCommandProcessScope(async () => {
    let service: ReturnType<typeof resolveGatewayService> | undefined;
    try {
      service = resolveGatewayService();
      const state = await readGatewayServiceStateForUpdate(service, env);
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
          error.cause instanceof ServiceStartRefusalError)
      ) {
        throw error;
      }
      if (error instanceof GatewayServiceUpdateOwnershipError && service) {
        // Probe only the invoker's manager; rejected record selectors must not route it.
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

/** Explain how the update targets a managed service that runs elsewhere or on another runtime. */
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
  // Root and runtime planning share one effective command; mutation and restart
  // revalidate independently so this snapshot cannot grant later service authority.
  const inspected = await readManagedGatewayServiceForUpdate(process.env);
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
    // Only an owned, writable definition can move from serving A to invoking B.
    // Bun and protected definitions retain the existing service-root update path.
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
  // Another account's unit does not choose the port this caller probes with its own credentials.
  const serviceCommand = params.serviceCommand?.foreignServiceAccount
    ? null
    : params.serviceCommand;
  if (serviceCommand) {
    // Preserved launchers keep their explicit port and their own config context;
    // refresh callers omit the old command and use the intended new configuration.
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
