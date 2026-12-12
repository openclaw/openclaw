import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  normalizeWindowsTaskIdentity,
  resolveGatewayProfileSuffix,
} from "../../daemon/constants.js";
import { resolveLaunchAgentLabel } from "../../daemon/launchd-label.js";
import {
  discoverManagedGatewayBindings,
  readManagedGatewayBindingState,
  type ManagedGatewayBinding,
} from "../../daemon/managed-gateway-bindings.js";
import { resolveTaskName } from "../../daemon/schtasks-layout.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import {
  gatewayServiceCommandOverlapsPhysicalInstallation,
  summarizeGatewayServiceLayout,
} from "../../daemon/service-layout.js";
import { fingerprintGatewayServiceDefinition } from "../../daemon/service-rebind.js";
import { isGatewayServiceStateLive } from "../../daemon/service-runtime.js";
import type { GatewayServiceState } from "../../daemon/service-types.js";
import { resolveSystemdServiceName } from "../../daemon/systemd-service-files.js";
import { readGatewayLockProcessCmdline } from "../../infra/gateway-lock-process.js";
import {
  readActiveGatewayLockIdentity,
  type GatewayLockIdentity,
} from "../../infra/gateway-lock.js";
import { classifyOpenClawArgv } from "../../infra/gateway-process-argv.js";
import { createUpdatePreflightDiagnostics } from "../../infra/update-failure-facts.js";
import { updateInstallRootsMatch } from "../../infra/update-install-root.js";
import { createUpdatePreflightFailure } from "../../infra/update-preflight-details.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { formatCliCommand } from "../command-format.js";
import { UpdatePreMutationError } from "./shared.js";
import type {
  ManagedGatewayUpdateVerdict,
  ManagedGatewayServiceObservation,
  ManagedServiceStopParams,
  PreManagedServiceStop,
} from "./update-command-service-context-types.js";
import {
  assertGatewayServiceManagementAllowedForUpdate,
  collectServiceInspectionFailureFacts,
  GatewayServiceUpdateOwnershipError,
  GATEWAY_SERVICE_INSPECTION_WARNING,
  inspectManagedGatewayServiceBeforeUpdate,
  observedSystemdManagerUid,
  tryRealpathOrResolve,
} from "./update-command-service-plan.js";

function matchesStoppedService(
  before: ManagedGatewayServiceObservation,
  state: GatewayServiceState,
  inspection: ManagedGatewayUpdateVerdict,
  allowIncompleteInspection = false,
  matchesRecordedDefinition = false,
): boolean {
  const verdict = before.serviceUpdateVerdict;
  const refreshDefinition = verdict?.kind === "owned" && verdict.refreshDefinition;
  const resolveName =
    process.platform === "darwin"
      ? resolveLaunchAgentLabel
      : process.platform === "win32"
        ? (env: GatewayServiceState["env"]) => normalizeWindowsTaskIdentity(resolveTaskName(env))
        : resolveSystemdServiceName;
  // Explicit default metadata selects the same manager; protected command hashes
  // still pin the effective launcher and its environment through normalization.
  // Stable 2026.9.2/2026.9.3 handoffs omit the UID; compare it when recorded.
  return Boolean(
    before.serviceEnv &&
    state.command &&
    verdict &&
    "fingerprint" in verdict &&
    resolveGatewayProfileSuffix(before.serviceEnv.OPENCLAW_PROFILE) ===
      resolveGatewayProfileSuffix(state.env.OPENCLAW_PROFILE) &&
    resolveName(before.serviceEnv) === resolveName(state.env) &&
    (process.platform !== "linux" ||
      before.serviceManagerUid === undefined ||
      (allowIncompleteInspection && observedSystemdManagerUid(state) === undefined) ||
      before.serviceManagerUid === observedSystemdManagerUid(state)) &&
    (matchesRecordedDefinition ||
      refreshDefinition ||
      ("fingerprint" in inspection && inspection.fingerprint === verdict.fingerprint)),
  );
}

/** Unavailable package inspection still requires an offline owner; Git reports a restart warning. */
export async function inspectGatewayArtifactConsumer(params: {
  roots: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  assertCurrent: () => void;
  verdict?: Extract<ManagedGatewayUpdateVerdict, { kind: "unavailable" }>;
}): Promise<string | undefined> {
  let owner: GatewayLockIdentity | undefined;
  let packageRoot: string | undefined;
  let cause: unknown;
  try {
    owner = await readActiveGatewayLockIdentity({
      env: params.env,
      requireInspection: true,
      timeoutMs: params.timeoutMs,
    });
    params.assertCurrent();
    if (!owner) {
      return undefined;
    }
    const argv = readGatewayLockProcessCmdline(
      owner.pid,
      process.platform,
      params.timeoutMs,
      undefined,
      params.env,
    );
    const entry = classifyOpenClawArgv(argv ?? [], {
      requirePackageIdentity: true,
      pid: owner.pid,
    });
    // A rewritten title loses the installation path, not the recorded ownership.
    // Only a positively identified disjoint installation can be ignored.
    const ownerRoot = entry.kind === "openclaw" ? entry.packageIdentity?.root : undefined;
    packageRoot = ownerRoot;
    if (ownerRoot && params.roots.every((root) => !updateInstallRootsMatch(root, ownerRoot))) {
      return undefined;
    }
  } catch (error) {
    params.assertCurrent();
    cause = error;
  }
  if (params.verdict) {
    const failure = createUpdatePreflightFailure("gateway-stop-unverified", params.verdict.message);
    throw new UpdatePreMutationError("gateway-stop-unverified", failure.message, {
      failureFacts: [
        ...failure.failureFacts,
        ...(collectServiceInspectionFailureFacts(params.verdict) ?? []),
      ],
      cause,
    });
  }
  return `Git update is continuing in ${packageRoot ?? params.roots.join(", ")} while a Gateway${owner ? ` (PID ${owner.pid})` : " owner"} is live or its persisted ownership cannot be verified. The Gateway keeps running the previous runtime and may fail to load lazily loaded chunks until restarted. After the update, restart it through its actual service manager, or press Ctrl+C in its original terminal and rerun the original Gateway command.`;
}

/** Observe other consumers; discovery never grants permission to stop them. */
export async function assertManagedGatewayArtifactPublication(params: {
  roots: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  assertCurrent: () => void;
  selected?: PreManagedServiceStop;
  updateInstallKind: "git" | "package" | "unknown";
  shouldRestart: boolean;
  phase?: "before-stop" | "publication";
  inspectOverlap?: typeof gatewayServiceCommandOverlapsPhysicalInstallation;
}): Promise<string | undefined> {
  params.assertCurrent();
  const serving = params.selected;
  const servingVerdict = serving?.serviceUpdateVerdict;
  if (params.updateInstallKind === "package" && servingVerdict?.kind === "unavailable") {
    await inspectGatewayArtifactConsumer({ ...params, verdict: servingVerdict });
  }
  if (
    (params.phase !== "before-stop" || !params.shouldRestart) &&
    params.updateInstallKind === "git" &&
    serving?.running &&
    !serving.stopped &&
    servingVerdict?.kind === "owned" &&
    params.roots.some((root) => updateInstallRootsMatch(root, servingVerdict.root))
  ) {
    throw new UpdatePreMutationError(
      "runtime-artifact-publication",
      `Cannot replace Git runtime artifacts in ${servingVerdict.root}: its Gateway${serving.servicePid === undefined ? "" : ` (PID ${serving.servicePid})`} is still running and this update did not stop it. Stop that Gateway through its service manager, then rerun \`${formatCliCommand("openclaw update", serving.serviceEnv)}\` without \`--no-restart\`. The serving runtime was left unchanged.`,
    );
  }
  // A release replaces no root (it builds beside the serving one), so no live Gateway is at risk.
  const warning =
    params.updateInstallKind === "git" && params.phase !== "before-stop" && params.roots.length > 0
      ? await inspectGatewayArtifactConsumer(params)
      : undefined;
  const bindings = await discoverManagedGatewayBindings(params.env);
  params.assertCurrent();
  const readBinding = async (binding: ManagedGatewayBinding) => {
    const state = await readManagedGatewayBindingState(binding, {
      timeoutMs: params.timeoutMs,
    }).catch((error: unknown) => {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      // Unavailable observation is neither absence nor a positively observed consumer.
      return undefined;
    });
    params.assertCurrent();
    return state;
  };
  const before =
    params.phase === "before-stop" || (params.updateInstallKind !== "git" && !params.shouldRestart)
      ? serving
      : undefined;
  const retained = before?.serviceUpdateVerdict;
  let selectedState: GatewayServiceState | undefined;
  const selectedConsumer = async (
    binding: ManagedGatewayBinding,
    state: Awaited<ReturnType<typeof readManagedGatewayBindingState>>,
  ): Promise<boolean> => {
    if (!before?.serviceEnv || retained?.kind !== "owned") {
      return false;
    }
    let observed = state;
    if (process.platform === "linux") {
      observed = {
        ...state,
        env: mergeGatewayServiceEnv(
          { ...state.env, OPENCLAW_PROFILE: before.serviceEnv.OPENCLAW_PROFILE },
          state.command,
        ),
      };
    }
    if (process.platform === "darwin") {
      if (
        !state.launchAgent ||
        (before.servicePid !== undefined && before.servicePid !== state.runtime?.pid)
      ) {
        return false;
      }
      const { readCorrespondingLaunchAgentCommand } =
        await import("../../daemon/launchd-runtime.js");
      const command = await readCorrespondingLaunchAgentCommand(
        before.serviceEnv,
        state.launchAgent,
        params.timeoutMs,
      );
      params.assertCurrent();
      if (!command) {
        return false;
      }
      observed = { ...state, command, env: mergeGatewayServiceEnv(before.serviceEnv, command) };
    }
    const startupEntry = binding.windowsStartupEntry;
    if (startupEntry !== undefined) {
      // A leftover Startup entry can observe the selected Task's own process; the
      // Task stop ends that listener. PID reuse since inspection is an accepted edge case.
      if (
        params.phase === "before-stop" &&
        params.shouldRestart &&
        before.servicePid !== undefined &&
        state.runtime?.pid === before.servicePid &&
        resolveGatewayProfileSuffix(state.env.OPENCLAW_PROFILE) ===
          resolveGatewayProfileSuffix(before.serviceEnv.OPENCLAW_PROFILE)
      ) {
        return true;
      }
      // Only the selected Task's proven absence can select its Startup fallback.
      selectedState ??= await readBinding({
        env: before.serviceEnv,
      });
      const normalize = (value: string) => path.win32.normalize(value).toLowerCase();
      if (
        !selectedState?.command?.startupEntryPaths?.some(
          (entry) => normalize(entry) === normalize(startupEntry),
        ) ||
        !state.command?.sourcePath ||
        !selectedState.command.sourcePath ||
        normalize(state.command.sourcePath) !== normalize(selectedState.command.sourcePath)
      ) {
        return false;
      }
      const effectiveCommand = (command: NonNullable<GatewayServiceState["command"]>) => {
        const {
          sourcePath: _sourcePath,
          definitionPaths: _definitionPaths,
          startupEntryPaths: _startupEntryPaths,
          ...effective
        } = command;
        return effective;
      };
      if (
        !isDeepStrictEqual(effectiveCommand(state.command), effectiveCommand(selectedState.command))
      ) {
        return false;
      }
      observed = selectedState;
    }
    const inspection = await inspectManagedGatewayServiceBeforeUpdate({
      state: observed,
      root: retained.root,
      retainedCommand: true,
    });
    params.assertCurrent();
    return matchesStoppedService(
      { ...before, serviceUpdateVerdict: { ...retained, refreshDefinition: false } },
      observed,
      inspection,
    );
  };
  for (const binding of bindings) {
    const state = await readBinding(binding);
    if (!state || !isGatewayServiceStateLive(state)) {
      continue;
    }
    for (const root of params.roots) {
      const overlaps = await (
        params.inspectOverlap ?? gatewayServiceCommandOverlapsPhysicalInstallation
      )(root, state.command);
      params.assertCurrent();
      if (overlaps !== true || (await selectedConsumer(binding, state))) {
        continue;
      }
      const name =
        state.command?.environment?.OPENCLAW_PROFILE?.trim() ||
        state.env.OPENCLAW_PROFILE?.trim() ||
        (state.launchAgent
          ? path.posix.basename(state.launchAgent.target)
          : binding.windowsStartupEntry
            ? path.win32.parse(binding.windowsStartupEntry).name
            : process.platform === "win32"
              ? path.win32.basename(resolveTaskName(binding.env))
              : (state.runtime?.systemd?.unit ??
                binding.systemdReadTarget?.unitName ??
                resolveSystemdServiceName(binding.env)));
      const message = `Gateway ${JSON.stringify(name)} still uses this installation.`;
      const nextAction = "Stop that Gateway, retry the update, then start it again.";
      throw new UpdatePreMutationError("runtime-artifact-publication", `${message} ${nextAction}`, {
        nextAction,
        failureFacts: [message, nextAction].map((detail) => ({
          check: "shared-install-gateway",
          code: "runtime-artifact-publication",
          message: detail,
        })),
      });
    }
  }
  params.assertCurrent();
  return warning;
}

export async function revalidateManagedGatewayServiceAfterUpdate(params: {
  state: GatewayServiceState;
  root: string;
  updateInstallKind?: ManagedServiceStopParams["updateInstallKind"];
  preManagedServiceStop?: ManagedGatewayServiceObservation;
  allowInstallRootChange?: boolean;
  /** Restoration still rejects observed identity drift when a native probe fails. */
  allowIncompleteInspection?: boolean;
  /** Exact native-writer result from this maintenance session, never a saved grant. */
  expectedDefinitionFingerprint?: string;
}): Promise<ManagedGatewayUpdateVerdict> {
  const before = params.preManagedServiceStop;
  const verdict = before?.serviceUpdateVerdict;
  assertGatewayServiceManagementAllowedForUpdate(params.state.env);
  if (
    params.expectedDefinitionFingerprint !== undefined &&
    (await fingerprintGatewayServiceDefinition(params.state.command)) !==
      params.expectedDefinitionFingerprint
  ) {
    throw new GatewayServiceUpdateOwnershipError(
      "Gateway service definition changed after its recorded repair; inspect it before restarting.",
      undefined,
      undefined,
      "service-ownership-changed",
    );
  }
  const managerUid = observedSystemdManagerUid(params.state);
  if (
    params.allowIncompleteInspection &&
    before?.serviceManagerUid !== undefined &&
    managerUid !== undefined &&
    managerUid !== before.serviceManagerUid
  ) {
    throw new GatewayServiceUpdateOwnershipError(
      "Gateway service ownership or manager identity changed; inspect it before restarting manually.",
      undefined,
      undefined,
      "service-ownership-changed",
    );
  }
  // Shipped handoffs and package root swaps retain the exact launcher fingerprint.
  const inspection = await inspectManagedGatewayServiceBeforeUpdate({
    ...params,
    retainedCommand: verdict?.kind === "owned" || verdict?.kind === "unresolved",
    allowInstallRootChange: params.allowInstallRootChange && !verdict,
  });
  if (
    (params.allowInstallRootChange ||
      (verdict?.kind === "owned" && verdict.requiresInstallRootRefresh)) &&
    before &&
    verdict?.kind === "owned" &&
    verdict.refreshDefinition &&
    (inspection.kind === "foreign" || inspection.kind === "unresolved") &&
    (params.state.definitionMutationCapability?.kind ?? "writable") === "writable"
  ) {
    const stopped = { ...before, serviceUpdateVerdict: { ...verdict, refreshDefinition: false } };
    const retainedAt = (root: string | undefined) =>
      inspectManagedGatewayServiceBeforeUpdate({
        state: params.state,
        root,
        retainedCommand: true,
        allowIncompleteInspection: params.allowIncompleteInspection,
      });
    // A verified core install can replace its root before rewriting the launcher.
    // Pin the original command even when pnpm has removed its old package directory.
    // The admitted root can be a link the update repointed (a pnpm global entry into
    // its versioned store, or into a Git checkout); the unchanged definition still runs
    // the installation admitted before the stop, so match it by its own root as well.
    for (const root of [verdict.root, undefined]) {
      if (
        matchesStoppedService(
          stopped,
          params.state,
          await retainedAt(root),
          params.allowIncompleteInspection,
        )
      ) {
        return { ...verdict, requiresInstallRootRefresh: true };
      }
    }
  }
  if (
    before &&
    verdict &&
    (verdict.kind === "owned" || verdict.kind === "unresolved") &&
    !(params.allowIncompleteInspection && inspection.kind === "unavailable") &&
    (inspection.kind !== verdict.kind ||
      !matchesStoppedService(
        before,
        params.state,
        inspection,
        params.allowIncompleteInspection,
        params.expectedDefinitionFingerprint !== undefined,
      ))
  ) {
    const unavailable = inspection.kind === "unavailable";
    throw new GatewayServiceUpdateOwnershipError(
      createUpdatePreflightDiagnostics({
        check: unavailable ? "managed-service-runtime" : "managed-service-ownership",
        code:
          inspection.kind === "unavailable"
            ? (inspection.inspectionReason ?? "service-ownership-unverified")
            : "service-ownership-changed",
        required: `admitted service ownership ${verdict.kind}; manager UID ${before.serviceManagerUid ?? "unavailable"}`,
        detected: `${inspection.kind}; runtime ${params.state.runtime?.status ?? "unavailable"}; manager UID ${managerUid ?? "unavailable"}`,
        installRoot: await tryRealpathOrResolve(params.root),
        binaryPath: path.join(params.root, "openclaw.mjs"),
        gatewayInstall: (await summarizeGatewayServiceLayout(params.state.command))
          ?.packageRootReal,
        remedy: `${unavailable ? (inspection.inspectionReason || params.state.runtime?.inspectionFailure?.timeoutMs !== undefined ? inspection.message : GATEWAY_SERVICE_INSPECTION_WARNING) : "Gateway service ownership or manager identity changed."} Run openclaw gateway status --deep and retry through the owning installation.`,
      }),
      undefined,
    );
  }
  return inspection.kind === "owned" && verdict?.kind === "owned" && !verdict.refreshDefinition
    ? { ...inspection, refreshDefinition: false }
    : inspection;
}
