import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import JSON5 from "json5";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { applyConfigEnvVars, isConfigRuntimeEnvVarAllowed } from "../config/config-env-vars.js";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../config/gateway-env-selection.js";
import { resolveConfigIncludes } from "../config/includes.js";
import { resolveConfigForRead } from "../config/io.read-helpers.js";
import {
  normalizeStateDirEnv,
  resolveConfigPath,
  resolveGatewayPort,
  resolveIncludeRoots,
} from "../config/paths.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.js";
import { loadGlobalRuntimeDotEnvFilesAsync } from "../infra/dotenv-global.js";
import { readLockPayloadSync, resolveGatewayLockPaths } from "../infra/gateway-lock.js";
import { readGatewayOwnerLeaseAsync } from "../infra/gateway-owner-lease.js";
import { readGatewayOwnerLeaseFromDatabase } from "../infra/gateway-owner-lease.read.js";
import { formatPortDiagnostics } from "../infra/ports-format.js";
import { inspectPortUsage } from "../infra/ports-inspect.js";
import { probePortUsage } from "../infra/ports-probe.js";
import { GatewayRestartPreparationError } from "../infra/restart-intent-error.js";
import {
  prepareGatewayRestartIntentLegacyProcess,
  writeGatewayServiceRestartIntentSync,
} from "../infra/restart-intent.js";
import { cleanStaleGatewayProcesses } from "../infra/restart-stale-pids.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { parseTcpPort, parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { resolveUpdateInstallRoot } from "../infra/update-install-root.js";
import { createManagedHandoffLeaseStore } from "../infra/update-managed-service-handoff-lease.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import {
  getFileLockProcessStartTime,
  isPidAlive,
  isPidDefinitelyDead,
} from "../shared/pid-alive.js";
import { sleep } from "../utils.js";
import {
  isCurrentProcessInsideLaunchdService,
  probeCurrentProcessLaunchdService,
} from "./launchd-current-service.js";
import {
  execLaunchctl,
  formatLaunchctlResultDetail,
  isLaunchctlNotLoaded,
} from "./launchd-exec.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { recordLaunchAgentOperatorDisable } from "./launchd-operator-disable.js";
import {
  LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS,
  resolveGeneratedEnvWrapperLayout,
} from "./launchd-plist.js";
import { scheduleDetachedLaunchdMaintenancePark } from "./launchd-restart-handoff.js";
import {
  probeLaunchAgentState,
  readCorrespondingLaunchAgentCommandForProbe,
  readLaunchAgentProgramArguments,
  readLaunchAgentRuntime,
  resolveLaunchAgentGatewayContext,
  resolveLaunchAgentGuiDomain,
  type LaunchAgentProbeResult,
} from "./launchd-runtime.js";
import { resolveLaunchAgentPlistPath } from "./launchd-service-files.js";
import { formatLine } from "./output.js";
import { mergeGatewayServiceEnv } from "./service-env-merge.js";
import { resolveServiceEntrypointIndex } from "./service-layout.js";
import { createGatewayLifecycleMutationReporter } from "./service-mutation.js";
import type { GatewayServiceControlArgs, GatewayServiceEnv } from "./service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  isUpdateOwnedGatewayServiceCommand,
} from "./service-update-authority.js";

const LAUNCH_AGENT_STOP_PORT_RELEASE_TIMEOUT_MS = LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS * 1_000;
const LAUNCH_AGENT_STOP_PORT_RELEASE_POLL_MS = 100;
// launchd owns the graceful-exit deadline; allow teardown bookkeeping afterward.
const LAUNCH_AGENT_STOP_TIMEOUT_MS = (LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS + 10) * 1_000;

function launchAgentStopError(serviceTarget: string, detail: string): Error {
  return new Error(
    `${detail}. Run \`launchctl bootout ${serviceTarget}\` from an external terminal in the service owner's logged-in macOS GUI session.`,
  );
}

function verifyLaunchAgentStopProbe(
  serviceTarget: string,
  probe: Awaited<ReturnType<typeof probeLaunchAgentState>>,
): number | undefined {
  if (probe.state === "unknown") {
    throw launchAgentStopError(
      serviceTarget,
      `launchctl print could not verify LaunchAgent stop: ${probe.detail ?? "unknown error"}`,
    );
  }
  if (probe.state !== "running") {
    return undefined;
  }
  if (probe.runtime.pid === undefined) {
    throw launchAgentStopError(
      serviceTarget,
      "launchctl print reported a running job without a PID",
    );
  }
  return probe.runtime.pid;
}

/** Waits until launchd unloads the job and every PID it ran has exited. */
export async function waitForLaunchAgentUnloaded(
  serviceTarget: string,
  initialPids: readonly number[],
  assertCurrent?: () => void,
  onWait?: (pids: readonly number[]) => void,
): Promise<void> {
  const pids = new Set(initialPids);
  const deadline = performance.now() + LAUNCH_AGENT_STOP_TIMEOUT_MS;
  let warned = false;
  for (;;) {
    const probe = await probeLaunchAgentState(serviceTarget, 5_000);
    assertCurrent?.();
    const observedPid = verifyLaunchAgentStopProbe(serviceTarget, probe);
    if (observedPid !== undefined) {
      pids.add(observedPid);
    }
    const alivePids = [...pids].filter((pid) => !isPidDefinitelyDead(pid));
    if (probe.state === "not-loaded" && alivePids.length === 0) {
      return;
    }
    if (probe.state === "not-loaded" && !warned) {
      warned = true;
      onWait?.(alivePids);
    }
    if (performance.now() >= deadline) {
      throw launchAgentStopError(
        serviceTarget,
        `LaunchAgent stop did not complete: ${serviceTarget} is ${probe.state === "not-loaded" ? "unloaded" : "still loaded"}${alivePids.length ? `; PID ${alivePids.join(", ")} is still alive` : ""}`,
      );
    }
    await sleep(Math.min(100, Math.max(0, deadline - performance.now())));
  }
}

async function waitForGatewayPortRelease(
  port: number,
  probeHosts: readonly string[],
): Promise<boolean> {
  const deadline = performance.now() + LAUNCH_AGENT_STOP_PORT_RELEASE_TIMEOUT_MS;
  while (performance.now() < deadline) {
    await sleep(Math.min(LAUNCH_AGENT_STOP_PORT_RELEASE_POLL_MS, deadline - performance.now()));
    const status = await probePortUsage(port, probeHosts);
    if (status === "free") {
      return true;
    }
  }
  return false;
}

async function assertGatewayPortReleasedAfterStop(
  env: GatewayServiceEnv,
  assertCurrent: () => Promise<void>,
  assertNativeCurrent: () => void,
): Promise<void> {
  const { env: cleanupEnv, port, probeHosts } = await resolveLaunchAgentGatewayContext(env);
  if (port === null) {
    return;
  }
  await assertCurrent();
  assertGatewayServiceUpdateCurrent();
  await cleanStaleGatewayProcesses(port, {
    env: cleanupEnv,
    assertCurrent: assertNativeCurrent,
  });
  const diagnostics = await inspectPortUsage(port, {
    probeHosts,
  }).catch(() => null);
  if (diagnostics?.status !== "busy") {
    return;
  }
  if (await waitForGatewayPortRelease(port, probeHosts)) {
    return;
  }
  throw new Error(
    [
      `gateway port ${port} is still busy after LaunchAgent stop`,
      ...formatPortDiagnostics(diagnostics),
    ].join("\n"),
  );
}

export async function stopLaunchAgent({
  stdout,
  env,
  disable: persistDisable,
  onMutation,
  assertCurrent,
  updateHandoff,
}: GatewayServiceControlArgs): Promise<void> {
  const signal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  const serviceEnv = env ?? (process.env as GatewayServiceEnv);
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(serviceEnv);
  const serviceTarget = `${domain}/${label}`;
  const reportMutation = createGatewayLifecycleMutationReporter(onMutation);

  const updateOwned = isUpdateOwnedGatewayServiceCommand();
  let intentEnv = serviceEnv;
  const assertNativeCurrent = () => {
    signal?.throwIfAborted();
    assertCurrent?.();
    assertGatewayServiceUpdateCurrent();
  };
  const insideService = await isCurrentProcessInsideLaunchdService(label);
  const assertStopCurrent = async () => {
    assertNativeCurrent();
    // Classify from the live lease too: losing an inherited marker cannot turn a
    // transferred executor into a direct-original updater. The row is not a grant;
    // both the captured caller fence and the handoff owner must still be current.
    const handoff =
      updateOwned && updateHandoff
        ? createManagedHandoffLeaseStore().read(resolveUpdateInstallRoot(updateHandoff.root))
        : undefined;
    const transferred =
      handoff?.kind === "current" &&
      (handoff.lease.helper.pid !== handoff.lease.executor.pid ||
        handoff.lease.helper.startIdentity !== handoff.lease.executor.startIdentity);
    if (
      insideService ||
      transferred ||
      (updateOwned && intentEnv.OPENCLAW_UPDATE_RUN_HANDOFF === "1")
    ) {
      // Retain the ancestry decision after bootout; losing the label does not
      // make a delegated updater an independent operator.
      const authorized =
        updateOwned &&
        updateHandoff &&
        (await (
          await import("../infra/update-managed-service-handoff-current.js")
        ).isCurrentManagedServiceUpdateHandoffProcess({ ...updateHandoff, env: intentEnv }));
      if (!authorized) {
        throw launchAgentStopError(
          serviceTarget,
          `Refusing to stop LaunchAgent ${label} from inside the same launchd service`,
        );
      }
    }
    assertNativeCurrent();
  };
  await assertStopCurrent();
  const initialPid = verifyLaunchAgentStopProbe(
    serviceTarget,
    await probeLaunchAgentState(serviceTarget, 5_000),
  );
  const stoppingPids = new Set(initialPid === undefined ? [] : [initialPid]);
  let clearIntent: (() => void) | undefined;
  let assertServingCurrent = async () => assertNativeCurrent();
  let warning: string | undefined;
  try {
    if (updateOwned) {
      const command = await readLaunchAgentProgramArguments(serviceEnv, { requireEffective: true });
      assertNativeCurrent();
      if (!command) {
        throw new GatewayRestartPreparationError("service-command");
      }
      intentEnv = mergeGatewayServiceEnv(serviceEnv, command);
      await assertStopCurrent();
      const owner = await readGatewayOwnerLeaseAsync({ env: intentEnv, signal });
      assertNativeCurrent();
      const legacyLockPath = owner ? undefined : resolveGatewayLockPaths(intentEnv).stateLockPath;
      const legacyLock = legacyLockPath ? readLockPayloadSync(legacyLockPath, true) : undefined;
      const legacyProcess = await prepareGatewayRestartIntentLegacyProcess({
        env: intentEnv,
        command,
        runtimePid: initialPid,
        readRuntime: () => readLaunchAgentRuntime(serviceEnv),
        assertCurrent: assertNativeCurrent,
      });
      const currentProbe = await probeLaunchAgentState(serviceTarget, 5_000);
      await assertStopCurrent();
      if (verifyLaunchAgentStopProbe(serviceTarget, currentProbe) !== initialPid) {
        throw new GatewayRestartPreparationError("serving-owner");
      }
      const assertServingPhysicalCurrent = () => {
        assertNativeCurrent();
        // Published Gateways can have only a file lock. An absent SQLite owner
        // cannot attest that the native wrapper or its serving child is unchanged.
        if (
          legacyProcess &&
          (!legacyLock ||
            !legacyLockPath ||
            !isPidAlive(legacyProcess.pid) ||
            getFileLockProcessStartTime(legacyProcess.pid, intentEnv) !== legacyProcess.startTime ||
            !isPidAlive(legacyLock.pid) ||
            getFileLockProcessStartTime(legacyLock.pid, intentEnv) !== legacyLock.startTime ||
            !isDeepStrictEqual(legacyLock, readLockPayloadSync(legacyLockPath, true)))
        ) {
          throw new GatewayRestartPreparationError("serving-owner");
        }
      };
      const assertOwnerMatches = (
        currentOwner: ReturnType<typeof readGatewayOwnerLeaseFromDatabase>,
      ) => {
        if (
          currentOwner?.owner !== owner?.owner ||
          currentOwner?.pid !== owner?.pid ||
          currentOwner?.startedAt !== owner?.startedAt ||
          currentOwner?.state !== owner?.state
        ) {
          throw new GatewayRestartPreparationError("serving-owner");
        }
      };
      const assertIntentCurrent = (database?: EngineConnection) => {
        assertServingPhysicalCurrent();
        if (database) {
          assertOwnerMatches(readGatewayOwnerLeaseFromDatabase(database));
        }
      };
      assertServingCurrent = async () => {
        const currentOwner = await readGatewayOwnerLeaseAsync({ env: intentEnv, signal });
        assertServingPhysicalCurrent();
        assertOwnerMatches(currentOwner);
      };
      // False means a verified stopped service with no serving owner. Recording
      // failure for a serving process throws; never treat it as best-effort.
      writeGatewayServiceRestartIntentSync({
        env: intentEnv,
        service: { kind: "launchd", name: label },
        nativePid: initialPid,
        nativeStopped: currentProbe.state !== "running",
        legacyProcess,
        reason: "update.run",
        assertCurrent: assertIntentCurrent,
        onRecorded: (clear) => {
          clearIntent = clear;
        },
      });
      // Intent admission verifies the serving child's membership in this job.
      // Its listener and launchd wrapper can disappear before database cleanup.
      const servingPid = owner?.pid ?? legacyLock?.pid;
      if (servingPid !== undefined) {
        stoppingPids.add(servingPid);
      }
    }
    if (persistDisable) {
      await assertStopCurrent();
      // Commit the operator's intent even if the updater has already unloaded the job.
      // A persistence failure must surface before we change the native service.
      if (!updateOwned) {
        await recordLaunchAgentOperatorDisable(serviceEnv);
      }
      await assertServingCurrent();
      const disabled = await execLaunchctl(["disable", serviceTarget]);
      if (disabled.code === 0) {
        reportMutation("disable");
      } else {
        warning = `launchctl disable failed; used bootout fallback without persisting disable: ${formatLaunchctlResultDetail(disabled)}`;
      }
    }

    // A stopped but loaded job can still respawn. Both stop modes must boot it out;
    // --disable additionally preserves the operator's policy across login/reboot.
    await assertStopCurrent();
    await assertServingCurrent();
    const bootout = await execLaunchctl(["bootout", serviceTarget], LAUNCH_AGENT_STOP_TIMEOUT_MS);
    if (bootout.code !== 0 && !isLaunchctlNotLoaded(bootout)) {
      throw launchAgentStopError(
        serviceTarget,
        `launchctl bootout failed: ${formatLaunchctlResultDetail(bootout)}`,
      );
    }
  } catch (error) {
    // Revocation can close native authority; compare-and-clear still owns only our row.
    clearIntent?.();
    throw error;
  }
  reportMutation(persistDisable ? "disable-bootout" : "bootout");
  await waitForLaunchAgentUnloaded(serviceTarget, [...stoppingPids], assertCurrent, (pids) => {
    stdout.write(
      `${formatLine("Warning", `Waiting for Gateway PID ${pids.join(", ")} to exit and release its databases before continuing.`)}\n`,
    );
  });
  if (warning) {
    stdout.write(`${formatLine("Warning", warning)}\n`);
  }
  await assertGatewayPortReleasedAfterStop(serviceEnv, assertStopCurrent, assertNativeCurrent);
  assertCurrent?.();
  stdout.write(
    `${formatLine(warning ? "Stopped LaunchAgent (degraded)" : "Stopped LaunchAgent", serviceTarget)}\n`,
  );
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let cursor = resolved;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return suffix.length > 0 ? path.join(real, ...suffix.toReversed()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function inferHomeFromLaunchAgentPlistPath(sourcePath: string): string | undefined {
  const resolved = path.resolve(sourcePath);
  const parent = path.dirname(resolved);
  if (path.basename(parent) !== "LaunchAgents") {
    return undefined;
  }
  const libraryDir = path.dirname(parent);
  if (path.basename(libraryDir) !== "Library") {
    return undefined;
  }
  const home = path.dirname(libraryDir);
  return home && home !== path.parse(home).root ? home : undefined;
}

function unwrapLaunchAgentProgramArguments(
  programArguments: readonly string[] | undefined,
  label: string,
): string[] | undefined {
  if (!programArguments?.length) {
    return undefined;
  }
  const args = [...programArguments];
  const layout = resolveGeneratedEnvWrapperLayout(args, { generatedEnvironmentLabel: label });
  return layout ? args.slice(layout.commandStartIndex) : args;
}

function restoreSupersededJobSelectionEnv(params: {
  env: NodeJS.ProcessEnv;
  before: Record<string, string | undefined>;
  preservedKeys: ReadonlySet<string>;
}): void {
  const keys = new Set([...Object.keys(params.before), ...Object.keys(params.env)]);
  for (const key of keys) {
    if (params.preservedKeys.has(key.toUpperCase())) {
      continue;
    }
    const previous = params.before[key];
    if (previous === undefined) {
      delete params.env[key];
    } else {
      params.env[key] = previous;
    }
  }
}

function resolveRelativeSelectorValue(value: string, baseDir: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    path.isAbsolute(trimmed)
  ) {
    return value;
  }
  return path.resolve(baseDir, trimmed);
}

function resolveRelativeSelectorPaths(env: NodeJS.ProcessEnv, baseDir?: string): void {
  if (!baseDir) {
    return;
  }
  for (const key of ["HOME", "OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
    const raw = env[key];
    if (typeof raw === "string" && raw.trim()) {
      env[key] = resolveRelativeSelectorValue(raw, baseDir);
    }
  }
  const includeRoots = env.OPENCLAW_INCLUDE_ROOTS;
  if (typeof includeRoots === "string" && includeRoots.trim()) {
    env.OPENCLAW_INCLUDE_ROOTS = includeRoots
      .split(path.delimiter)
      .map((entry) => (entry.trim() ? resolveRelativeSelectorValue(entry, baseDir) : entry))
      .join(path.delimiter);
  }
}

async function readResolvedConfigForComparison(
  configPath: string,
  env: NodeJS.ProcessEnv,
): Promise<OpenClawConfig | undefined> {
  const rawConfig = await fsPromises.readFile(configPath, "utf8").catch(() => null);
  if (!rawConfig) {
    return undefined;
  }
  try {
    const parsedConfig = JSON5.parse(rawConfig);
    const resolvedIncludes = resolveConfigIncludes(parsedConfig, configPath, undefined, {
      allowedRoots: resolveIncludeRoots(env),
    });
    const resolvedConfig = resolveConfigForRead(resolvedIncludes, { ...env }).resolvedConfigRaw;
    if (!resolvedConfig || typeof resolvedConfig !== "object" || Array.isArray(resolvedConfig)) {
      return undefined;
    }
    return resolvedConfig as OpenClawConfig;
  } catch {
    return undefined;
  }
}

async function resolveLaunchAgentEffectiveJobEnv(
  jobEnv: NodeJS.ProcessEnv,
  jobWorkingDirectory?: string,
): Promise<OpenClawConfig | undefined> {
  let targetSelectedByConfig = false;
  let resolvedConfig: OpenClawConfig | undefined;
  const seenSignatures = new Set<string>();
  for (let hop = 0; hop < 4; hop++) {
    resolveRelativeSelectorPaths(jobEnv, jobWorkingDirectory);
    normalizeStateDirEnv(jobEnv);
    const stateDir = resolveStateDir(jobEnv);
    const configPath = resolveConfigPath(jobEnv, stateDir);
    const signature = `${normalizePathForCompare(stateDir)}\0${normalizePathForCompare(configPath)}`;
    if (seenSignatures.has(signature)) {
      break;
    }
    seenSignatures.add(signature);

    const envBeforePass = { ...jobEnv };
    const stateEnvPath = path.join(stateDir, ".env");
    const configEnvPath = path.join(path.dirname(configPath), ".env");
    const loadedDotEnv = await loadGlobalRuntimeDotEnvFilesAsync({
      env: jobEnv,
      ...(targetSelectedByConfig ? { entryFilter: isConfigRuntimeEnvVarAllowed } : {}),
      stateEnvPath,
      ...(path.resolve(stateEnvPath) === path.resolve(configEnvPath)
        ? {}
        : { additionalEnvPaths: [configEnvPath] }),
    }).catch(() => undefined);
    resolveRelativeSelectorPaths(jobEnv, jobWorkingDirectory);
    normalizeStateDirEnv(jobEnv);

    const afterDotEnvStateDir = resolveStateDir(jobEnv);
    const afterDotEnvConfigPath = resolveConfigPath(jobEnv, afterDotEnvStateDir);
    const afterDotEnvSignature = `${normalizePathForCompare(afterDotEnvStateDir)}\0${normalizePathForCompare(afterDotEnvConfigPath)}`;
    if (afterDotEnvSignature !== signature) {
      let preservedKeys: ReadonlySet<string> = GATEWAY_CONFIG_SELECTION_ENV_KEYS;
      if (
        loadedDotEnv?.stateEnvAppliedKeys.some((key) =>
          GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key.toUpperCase()),
        )
      ) {
        const fallbackSelectorKeys = new Set(
          loadedDotEnv.gatewayEnvAppliedKeys
            .map((key) => key.toUpperCase())
            .filter((key) => GATEWAY_CONFIG_SELECTION_ENV_KEYS.has(key)),
        );
        if (fallbackSelectorKeys.size > 0) {
          preservedKeys = new Set(
            [...GATEWAY_CONFIG_SELECTION_ENV_KEYS].filter((key) => !fallbackSelectorKeys.has(key)),
          );
        }
      }
      restoreSupersededJobSelectionEnv({
        env: jobEnv,
        before: envBeforePass,
        preservedKeys,
      });
      continue;
    }

    resolvedConfig = await readResolvedConfigForComparison(afterDotEnvConfigPath, jobEnv);
    if (!resolvedConfig) {
      break;
    }
    applyConfigEnvVars(resolvedConfig, jobEnv);
    resolveRelativeSelectorPaths(jobEnv, jobWorkingDirectory);
    normalizeStateDirEnv(jobEnv);

    const afterConfigStateDir = resolveStateDir(jobEnv);
    const afterConfigPath = resolveConfigPath(jobEnv, afterConfigStateDir);
    const afterConfigSignature = `${normalizePathForCompare(afterConfigStateDir)}\0${normalizePathForCompare(afterConfigPath)}`;
    if (afterConfigSignature !== afterDotEnvSignature) {
      targetSelectedByConfig = true;
      restoreSupersededJobSelectionEnv({
        env: jobEnv,
        before: envBeforePass,
        preservedKeys: GATEWAY_CONFIG_SELECTION_ENV_KEYS,
      });
      continue;
    }
    break;
  }
  return resolvedConfig;
}

async function matchesLaunchAgentMaintenanceTarget(params: {
  label: string;
  serviceEnv: GatewayServiceEnv;
  probe: Extract<LaunchAgentProbeResult, { state: "running" }>;
  port?: string | number;
}): Promise<boolean> {
  const { label, serviceEnv, probe, port } = params;
  const sourcePath =
    probe.sourcePath && path.isAbsolute(probe.sourcePath) ? probe.sourcePath : undefined;
  const inferredHome = sourcePath ? inferHomeFromLaunchAgentPlistPath(sourcePath) : undefined;
  const plistReadEnv = inferredHome ? { ...serviceEnv, HOME: inferredHome } : serviceEnv;
  const plistCommand = await readCorrespondingLaunchAgentCommandForProbe({
    env: plistReadEnv,
    label,
    probe,
  }).catch(() => null);

  const loadedEnv = probe.environment;
  const loadedArgs = probe.programArguments;
  const hasJobIdentity = Boolean(
    sourcePath ||
    plistCommand ||
    (loadedEnv && Object.keys(loadedEnv).length > 0) ||
    (loadedArgs && loadedArgs.length > 0),
  );
  if (!hasJobIdentity) {
    return false;
  }

  if (sourcePath && inferredHome && serviceEnv.HOME?.trim()) {
    const expectedPlistPath = resolveLaunchAgentPlistPath(serviceEnv);
    if (normalizePathForCompare(expectedPlistPath) !== normalizePathForCompare(sourcePath)) {
      return false;
    }
  }

  const jobWorkingDirectory = probe.workingDirectory ?? plistCommand?.workingDirectory ?? "/";
  const jobEnv: NodeJS.ProcessEnv = {
    ...(inferredHome ? { HOME: inferredHome } : {}),
    ...plistCommand?.environment,
    ...loadedEnv,
  };
  if (!jobEnv.HOME && serviceEnv.HOME) {
    jobEnv.HOME = serviceEnv.HOME;
  }
  const jobArgs =
    unwrapLaunchAgentProgramArguments(loadedArgs, label) ?? plistCommand?.programArguments;
  // Startup applies root `--profile`/`--dev` before loading dotenv and config.
  const jobEntrypoint = jobArgs ? resolveServiceEntrypointIndex(jobArgs) : undefined;
  if (jobArgs && jobEntrypoint !== undefined) {
    const jobProfile = parseCliProfileArgs(["node", ...jobArgs.slice(jobEntrypoint)]);
    if (!jobProfile.ok) {
      return false;
    }
    if (jobProfile.profile) {
      try {
        applyCliProfileEnv({ profile: jobProfile.profile, env: jobEnv });
      } catch {
        return false;
      }
    }
  }
  const jobConfig = await resolveLaunchAgentEffectiveJobEnv(jobEnv, jobWorkingDirectory);

  const currentStateDir = normalizePathForCompare(resolveStateDir(serviceEnv));
  const serviceStateDir = normalizePathForCompare(resolveStateDir(jobEnv));
  if (currentStateDir !== serviceStateDir) {
    return false;
  }

  const currentConfigPath = normalizePathForCompare(resolveConfigPath(serviceEnv, currentStateDir));
  const serviceConfigPath = normalizePathForCompare(resolveConfigPath(jobEnv, serviceStateDir));
  if (currentConfigPath !== serviceConfigPath) {
    return false;
  }

  const currentConfig =
    (await readResolvedConfigForComparison(currentConfigPath, serviceEnv)) ?? jobConfig;
  const currentPort =
    (port !== undefined ? parseTcpPort(String(port)) : null) ??
    parseTcpPortFromArgs(process.argv) ??
    resolveGatewayPort(currentConfig, serviceEnv);
  const servicePort = parseTcpPortFromArgs(jobArgs) ?? resolveGatewayPort(jobConfig, jobEnv);
  if (currentPort !== servicePort) {
    return false;
  }

  return true;
}

export async function parkCurrentLaunchAgentForMaintenance(options?: {
  port?: string | number;
}): Promise<boolean> {
  const serviceEnv = process.env as GatewayServiceEnv;
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(serviceEnv);
  const membership = await probeCurrentProcessLaunchdService(label);
  if (!membership.inside) {
    return false;
  }
  if (
    !membership.directPid &&
    !(await matchesLaunchAgentMaintenanceTarget({
      label,
      serviceEnv,
      probe: membership.probe,
      port: options?.port,
    }))
  ) {
    return false;
  }
  const serviceTarget = `${domain}/${label}`;
  // Disable before exit so KeepAlive cannot spawn a replacement before the
  // detached handoff can boot the current job out of launchd.
  const disable = await execLaunchctl(["disable", serviceTarget]);
  if (disable.code !== 0) {
    throw new Error(
      `launchctl disable failed while parking ${serviceTarget}: ${formatLaunchctlResultDetail(disable)}`,
    );
  }
  const handoff = scheduleDetachedLaunchdMaintenancePark({
    env: serviceEnv,
    waitForPid: process.pid,
  });
  const handoffError = !handoff.ok
    ? handoff.error
    : (await handoff.value)
      ? undefined
      : "helper failed to spawn";
  if (handoffError) {
    const rollback = await execLaunchctl(["enable", serviceTarget]);
    const rollbackDetail =
      rollback.code === 0
        ? "restored launchd enable state"
        : `launchctl enable rollback failed: ${formatLaunchctlResultDetail(rollback)}`;
    throw new Error(`launchd maintenance park handoff failed: ${handoffError}; ${rollbackDetail}`);
  }
  return true;
}
