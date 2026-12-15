import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  normalizeWindowsTaskIdentity,
  resolveGatewayProfileSuffix,
} from "../../daemon/constants.js";
import { resolveLaunchAgentLabel } from "../../daemon/launchd-label.js";
import {
  describeManagedGatewayBinding,
  discoverManagedGatewayBindings,
  readManagedGatewayBindingState,
  type ManagedGatewayBinding,
} from "../../daemon/managed-gateway-bindings.js";
import { resolveTaskName } from "../../daemon/schtasks-layout.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import {
  findPinnedGatewayReleaseEntry,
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
import {
  hasCommandProcessCleanupError,
  ignoreNonCleanupCommandError,
} from "../../process/exec-result.js";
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
  inspectManagedGatewayServiceIdentity,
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

function createSelectedManagedGatewayConsumer(params: {
  before?: PreManagedServiceStop;
  selectedState?: GatewayServiceState;
  timeoutMs: number;
  allowMatchingPid: boolean;
  assertCurrent?: () => void;
}) {
  const before = params.before;
  const retained = before?.serviceUpdateVerdict;
  let selectedState = params.selectedState;
  return async (
    binding: ManagedGatewayBinding,
    state: Awaited<ReturnType<typeof readManagedGatewayBindingState>>,
  ): Promise<boolean> => {
    if (!before?.serviceEnv || retained?.kind !== "owned") {
      return false;
    }
    if (
      before.servicePid !== undefined &&
      state.runtime?.pid !== undefined &&
      before.servicePid !== state.runtime.pid
    ) {
      return false;
    }
    const selectedScope =
      params.selectedState?.runtime?.systemd?.scope ?? before.serviceSystemdIdentity?.scope;
    if (selectedScope && selectedScope !== state.runtime?.systemd?.scope) {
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
      params.assertCurrent?.();
      if (!command) {
        return false;
      }
      observed = { ...state, command, env: mergeGatewayServiceEnv(before.serviceEnv, command) };
    }
    const startupEntry = binding.windowsStartupEntry;
    if (startupEntry !== undefined) {
      if (
        params.allowMatchingPid &&
        before.servicePid !== undefined &&
        state.runtime?.pid === before.servicePid &&
        resolveGatewayProfileSuffix(state.env.OPENCLAW_PROFILE) ===
          resolveGatewayProfileSuffix(before.serviceEnv.OPENCLAW_PROFILE)
      ) {
        return true;
      }
      selectedState ??= await readManagedGatewayConsumerState(
        { env: before.serviceEnv },
        params.timeoutMs,
        params.assertCurrent,
      );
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
    const inspection = await inspectManagedGatewayServiceIdentity({
      state: observed,
      root: retained.root,
      retainedCommand: true,
    });
    params.assertCurrent?.();
    return matchesStoppedService(
      { ...before, serviceUpdateVerdict: { ...retained, refreshDefinition: false } },
      observed,
      inspection,
    );
  };
}

async function readManagedGatewayConsumerState(
  binding: ManagedGatewayBinding,
  timeoutMs?: number,
  assertCurrent?: () => void,
) {
  const state = await readManagedGatewayBindingState(binding, { timeoutMs }).catch(
    (error: unknown) => {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      return undefined;
    },
  );
  assertCurrent?.();
  return state;
}

async function findLiveManagedGatewayConsumer(params: {
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  selection: { before?: PreManagedServiceStop } | { root: string };
  allowMatchingPid: boolean;
  overlaps: (state: GatewayServiceState) => Promise<boolean>;
  assertCurrent?: () => void;
}): Promise<
  | {
      binding: ManagedGatewayBinding;
      state: Awaited<ReturnType<typeof readManagedGatewayBindingState>>;
    }
  | undefined
> {
  const bindings = await discoverManagedGatewayBindings(params.env);
  params.assertCurrent?.();
  let before = "before" in params.selection ? params.selection.before : undefined;
  let selectedState: GatewayServiceState | undefined;
  if ("root" in params.selection) {
    selectedState = await readManagedGatewayConsumerState(
      { env: params.env },
      params.timeoutMs,
      params.assertCurrent,
    );
    // An unloaded definition constrains activation, not live consumer identity.
    let selectedCommand = selectedState?.command;
    if (process.platform === "darwin" && selectedState?.loadState.status === "not-loaded") {
      const { readInstalledLaunchAgentCommand } = await import("../../daemon/launchd-runtime.js");
      selectedCommand = await readInstalledLaunchAgentCommand(params.env, params.timeoutMs).catch(
        ignoreNonCleanupCommandError,
      );
      params.assertCurrent?.();
    }
    if (
      process.platform !== "linux" &&
      selectedState &&
      selectedCommand &&
      (await findPinnedGatewayReleaseEntry(
        selectedCommand,
        path.join(params.selection.root, "..", "releases"),
      ))
    ) {
      params.assertCurrent?.();
      const description =
        process.platform === "darwin" && !selectedState.command
          ? `Installed LaunchAgent "${resolveLaunchAgentLabel(params.env)}" at "${selectedCommand.sourcePath}"`
          : describeManagedGatewayBinding({ env: params.env }, selectedState);
      const nextAction = `Stopping this service and retrying is not sufficient. Preserve its definition and release/trial files. Inspect with \`${formatCliCommand("openclaw gateway status --deep --json", params.env)}\`; follow https://docs.openclaw.ai/install/updating/rollback-and-recovery#selected-service-bypasses-the-launcher for support-assisted recovery before retrying.`;
      throw new UpdatePreMutationError(
        "service-pins-release",
        `${description} starts a release runtime directly and cannot activate a new release trial. ${nextAction}`,
        { nextAction },
      );
    }
    if (selectedState && isGatewayServiceStateLive(selectedState)) {
      before = {
        serviceEnv: selectedState.env,
        servicePid: selectedState.runtime?.pid,
        serviceManagerUid: observedSystemdManagerUid(selectedState),
        serviceUpdateVerdict: await inspectManagedGatewayServiceIdentity({
          state: selectedState,
          root: params.selection.root,
          retainedCommand: true,
        }),
        running: true,
        stopped: false,
        inspected: true,
        runtimeInspected: true,
      };
      params.assertCurrent?.();
    }
  }
  const selectedConsumer = createSelectedManagedGatewayConsumer({
    before,
    selectedState,
    timeoutMs: params.timeoutMs ?? 10_000,
    allowMatchingPid: params.allowMatchingPid,
    assertCurrent: params.assertCurrent,
  });
  for (const binding of bindings) {
    const state = await readManagedGatewayConsumerState(
      binding,
      params.timeoutMs,
      params.assertCurrent,
    );
    if (!state || !isGatewayServiceStateLive(state)) {
      continue;
    }
    const overlaps = await params.overlaps(state);
    params.assertCurrent?.();
    if (overlaps && !(await selectedConsumer(binding, state))) {
      return { binding, state };
    }
  }
  params.assertCurrent?.();
  return undefined;
}

export async function assertManagedGatewayArtifactPublication(params: {
  roots: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  assertCurrent: () => void;
  selected?: PreManagedServiceStop;
  selectedRoot?: string;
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
  const warning =
    params.updateInstallKind === "git" && params.phase !== "before-stop" && params.roots.length > 0
      ? await inspectGatewayArtifactConsumer(params)
      : undefined;
  const before =
    params.phase === "before-stop" || (params.updateInstallKind !== "git" && !params.shouldRestart)
      ? serving
      : undefined;
  const consumer = await findLiveManagedGatewayConsumer({
    env: params.env,
    timeoutMs: params.timeoutMs,
    selection: params.selectedRoot ? { root: params.selectedRoot } : { before },
    allowMatchingPid:
      Boolean(params.selectedRoot) || (params.phase === "before-stop" && params.shouldRestart),
    assertCurrent: params.assertCurrent,
    overlaps: async (state) => {
      for (const root of params.roots) {
        const overlaps = await (
          params.inspectOverlap ?? gatewayServiceCommandOverlapsPhysicalInstallation
        )(root, state.command);
        params.assertCurrent();
        if (overlaps === true) {
          return true;
        }
      }
      return false;
    },
  });
  if (consumer) {
    const { binding, state } = consumer;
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
    const description = params.selectedRoot
      ? describeManagedGatewayBinding(binding, state)
      : `Gateway ${JSON.stringify(name)}`;
    const message = `${description} still uses this installation.`;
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
  params.assertCurrent();
  return warning;
}

export async function revalidateManagedGatewayServiceAfterUpdate(params: {
  state: GatewayServiceState;
  root: string;
  updateInstallKind?: ManagedServiceStopParams["updateInstallKind"];
  preManagedServiceStop?: ManagedGatewayServiceObservation;
  allowInstallRootChange?: boolean;
  allowIncompleteInspection?: boolean;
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
