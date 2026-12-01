import path from "node:path";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import {
  assertGlobalUpdateOwner,
  normalizeTag,
  parseUpdateChannel,
  parseUpdateTimeoutMs,
  requestUpdateDowngradeConfirmation,
  runUpdateStep,
  type UpdateCommandOptions,
} from "../cli/update-cli/shared.js";
import { formatSystemServiceAccountRefusal } from "../cli/update-cli/update-command-admit-service-account.js";
import {
  isBunRuntime,
  isNodeRuntime,
  resolveRuntimeScriptPosition,
} from "../daemon/runtime-binary.js";
import { parseDaemonRuntimeProbeOutput } from "../daemon/runtime-paths.js";
import type { SystemdServiceAccountMismatch } from "../daemon/service-inspection-error.js";
import { gatewayServiceCommandMatchesRoot } from "../daemon/service-layout.js";
import { execSystemctl } from "../daemon/systemd-exec.js";
import {
  UnverifiedSystemdRuntimeEnvironmentError,
  SYSTEMD_RUNTIME_ENV_KEYS,
  findRootOwnedRunuser,
  resolveServiceAccountName,
  serviceAccountArgv,
} from "../daemon/systemd-service-account-command.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { runGlobalPackageUpdateSteps } from "../infra/package-update-steps.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveEffectiveUpdateChannel } from "../infra/update-channels.js";
import { fetchNpmPackageTargetStatus } from "../infra/update-check-package-target.js";
import {
  createGlobalInstallEnv,
  detectGlobalInstallManagerForRoot,
  resolveGlobalInstallTarget,
} from "../infra/update-global.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { VERSION } from "../version.js";
import { satisfiesTargetNodeEngine } from "./node-engine.js";
import { PREPARE_DEADLINE_MS } from "./run.js";
import { resolveTarget } from "./target.js";

/** The identified system unit owns boot and state; root replaces only its package. */
export async function updateSystemServicePackage(
  opts: UpdateCommandOptions,
  root: string,
  unit: SystemdServiceAccountMismatch,
): Promise<void> {
  const deadline = Date.now() + (parseUpdateTimeoutMs(opts.timeout) ?? PREPARE_DEADLINE_MS);
  const remaining = () => {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) {
      throw new Error("System-service update timed out.");
    }
    return timeoutMs;
  };
  const channel = parseUpdateChannel(opts.channel);
  if (
    opts.sha ||
    opts.reapplyLocalOverrides ||
    opts.fullIntegrityCheck ||
    opts.acceptCapabilities
  ) {
    throw new Error(
      "This system-service update replaces only the package. Run state maintenance and capability approval as the service account; Git SHAs and local override replay are not supported here.",
    );
  }
  const manager = await detectGlobalInstallManagerForRoot(runCommandWithTimeout, root, remaining());
  if (!manager) {
    throw new Error(
      "The system service's package manager could not be identified. Nothing changed.",
    );
  }
  if ((await gatewayServiceCommandMatchesRoot(root, unit)) !== true) {
    const requested = normalizeTag(opts.tag) ?? "";
    const refusal = formatSystemServiceAccountRefusal(
      {
        root,
        installation: { packageManager: manager },
        target: {
          spec: requested,
          source: path.isAbsolute(requested) ? "artifact" : "registry",
          channel: resolveEffectiveUpdateChannel({
            configChannel: channel,
            currentVersion: VERSION,
            installKind: "package",
          }).channel,
        },
      },
      unit,
    );
    process.stderr.write(`${refusal.message}\n`);
    throw new ExpectedCliError({
      message: refusal.message,
      humanOutput: refusal.message,
      humanOutputWritten: true,
      machineOutput: refusal.message,
    });
  }
  const installTarget = await resolveGlobalInstallTarget({
    manager,
    pkgRoot: root,
    honorPackageRoot: true,
    runCommand: runCommandWithTimeout,
    timeoutMs: remaining(),
  });
  await assertGlobalUpdateOwner({ root, installKind: "package", timeoutMs: remaining() });
  const target = await resolveTarget({
    kind: "package",
    channel: resolveEffectiveUpdateChannel({
      configChannel: channel,
      currentVersion: VERSION,
      installKind: "package",
    }).channel,
    tag: normalizeTag(opts.tag) ?? undefined,
    timeoutMs: remaining(),
  });
  if (target.kind !== "package") {
    throw new Error("A system-service package update requires a package target.");
  }
  const nodeEngine =
    target.engines?.node ??
    (await fetchNpmPackageTargetStatus({ target: target.version, timeoutMs: remaining() }))
      .nodeEngine;
  if (!nodeEngine) {
    throw new Error("Could not read the target's Node requirements. The package was not changed.");
  }
  if (!opts.yes && (compareSemverStrings(VERSION, target.version) ?? 0) > 0) {
    const decision = await requestUpdateDowngradeConfirmation({
      json: Boolean(opts.json),
      currentVersion: VERSION,
      targetVersion: target.version,
      tag: opts.tag ?? target.version,
    });
    if (decision !== "confirmed") {
      throw new Error("Downgrade not confirmed. Nothing changed.");
    }
  }
  const executable = unit.programArguments[0] ?? "";
  const bun = isBunRuntime(executable);
  const nextStep = `Select a compatible runtime in ${unit.unitName}'s ExecStart, check its runtime flags and loader settings as ${unit.serviceUser}, then retry. The package was not changed.`;
  const runuser = await findRootOwnedRunuser();
  if (!runuser) {
    throw new Error(
      "No root-owned runuser was found. Install util-linux's runuser and retry. The package was not changed.",
    );
  }
  if (!path.isAbsolute(executable) || (!bun && !isNodeRuntime(executable))) {
    throw new Error(
      `The recorded executable ${JSON.stringify(executable)} is not an absolute Node/Bun runtime. ${nextStep}`,
    );
  }
  const account = await resolveServiceAccountName(unit.serviceUser).catch((cause: unknown) => {
    throw new Error(`Service account lookup failed: ${formatErrorMessage(cause)}. ${nextStep}`, {
      cause,
    });
  });
  const script = resolveRuntimeScriptPosition(unit.programArguments).position;
  const entry = typeof script === "number" ? unit.programArguments[script] : undefined;
  if (typeof script !== "number" || !entry) {
    throw new Error(`The recorded runtime flags could not be identified. ${nextStep}`);
  }
  const environment = await unit
    .readEnvironment(Math.min(remaining(), 10_000))
    .catch((cause: unknown) => {
      if (cause instanceof UnverifiedSystemdRuntimeEnvironmentError) {
        throw new Error(`${cause.message} The package was not changed.`);
      }
      throw new Error(
        `Could not establish the runtime environment of ${unit.unitName}. Check the system manager and the unit's environment files. The package was not changed.`,
      );
    });
  // Keep loader assignments off the command line and out of the privileged runuser environment.
  // Keep the unit's flags, but replace the application, so the probe opens only an in-memory DB.
  const input = [
    '[ "$(/usr/bin/id -u)" -gt 0 ] || exit 126',
    `unset ${SYSTEMD_RUNTIME_ENV_KEYS.join(" ")}`,
    `cd ${quoteCliArg(unit.workingDirectory || "/")} || exit 1`,
    ...SYSTEMD_RUNTIME_ENV_KEYS.flatMap((key) => {
      const value = environment[key];
      return value === undefined ? [] : [`export ${key}=${quoteCliArg(value)}`];
    }),
    'exec "$@"',
    "",
  ].join("\n");
  const runtime = bun ? "bun" : "node";
  const probePath = path.join(
    root,
    "dist",
    runtimeProcessEntrypoints.daemonRuntimeProbe.distWorkerPath,
  );
  const probeArguments = [
    "/bin/sh",
    "-s",
    "--",
    ...unit.programArguments.slice(0, script),
    probePath,
    runtime,
  ];
  const probe = await unit.withRuntimeFilesystem(
    {
      root,
      account,
      probePath,
      entry,
      timeoutMs: Math.min(remaining(), 10_000),
    },
    (prefix) =>
      runCommandWithTimeout(
        prefix
          ? [...prefix, ...probeArguments]
          : serviceAccountArgv({ runuser, account, argv: probeArguments }),
        {
          baseEnv: {},
          env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
          cwd: "/",
          input,
          timeoutMs: Math.min(remaining(), 10_000),
          killProcessTree: true,
        },
      ).catch((cause: unknown) => {
        const code = extractErrorCode(cause);
        throw new Error(
          `Service runtime check could not start${code ? ` (${code})` : ""}. ${nextStep}`,
        );
      }),
  );
  // Loader output can include unit credentials. Report only probe facts, not child output.
  if (probe.code !== 0) {
    const reason =
      probe.code === 126
        ? "permission denied or not executable"
        : `exit ${probe.code ?? "unknown"}`;
    throw new Error(`Service runtime check failed (${reason}). ${nextStep}`);
  }
  let info: ReturnType<typeof parseDaemonRuntimeProbeOutput>;
  try {
    info = parseDaemonRuntimeProbeOutput(probe.stdout, runtime);
  } catch {
    throw new Error(`Service runtime check returned invalid output. ${nextStep}`);
  }
  if (info.status !== "supported") {
    throw new Error(
      `${info.capabilityError ?? "Service SQLite library selection failed."} ${nextStep}`,
    );
  }
  if (!bun && (!info.version || !satisfiesTargetNodeEngine(info.version, nodeEngine))) {
    throw new Error(
      `Service runtime ${info.version} cannot run this package (Node ${nodeEngine} required). ${nextStep}`,
    );
  }
  const env = await createGlobalInstallEnv(
    {
      ...process.env,
      OPENCLAW_UPDATE_RUN_ID: undefined,
      OPENCLAW_UPDATE_RUN_HANDOFF: undefined,
    },
    installTarget,
  );
  const installed = await runGlobalPackageUpdateSteps({
    installTarget,
    installSpec: target.spec,
    packageName: "openclaw",
    packageRoot: root,
    runCommand: (argv, options) =>
      runCommandWithTimeout(argv, {
        ...options,
        timeoutMs: Math.min(remaining(), options.timeoutMs),
      }),
    runStep: (step) =>
      runUpdateStep({
        ...step,
        timeoutMs:
          step.timeoutMs === undefined ? remaining() : Math.min(step.timeoutMs, remaining()),
      }),
    timeoutMs: remaining(),
    workTimeoutMs: remaining(),
    env,
    resolveLifecycleNodeRunner: () => process.execPath,
  });
  if (installed.failedStep) {
    throw new Error(
      installed.failedStep.stderrTail ?? `Package update failed: ${installed.failedStep.name}`,
    );
  }
  const checks = `systemctl status ${unit.unitName}; journalctl -u ${unit.unitName}`;
  let message = `Package ${installed.afterVersion ?? target.version} installed. State convergence belongs to ${unit.serviceUser}'s service boot.`;
  if (opts.restart !== false) {
    try {
      // systemctl waits for the stop/start job; RestartUnit alone only queues it.
      const restarted = await execSystemctl(
        ["--system", "restart", unit.unitName],
        process.env,
        remaining(),
      );
      if (restarted.code !== 0) {
        throw new Error(restarted.stderr || restarted.stdout || "systemctl restart failed");
      }
    } catch (cause) {
      throw new Error(
        `Package installed, but ${unit.unitName} could not restart. Check: ${checks}`,
        {
          cause,
        },
      );
    }
    const active = await execSystemctl(
      ["--system", "is-active", "--quiet", unit.unitName],
      process.env,
      remaining(),
    );
    if (active.code !== 0) {
      throw new Error(`Package installed, but ${unit.unitName} is not active. Check: ${checks}`);
    }
    // Port alone cannot identify HTTP versus configured TLS without opening service state.
    message += " Unit active; readiness not verified.";
  } else {
    message += ` Restart with: systemctl restart ${unit.unitName}.`;
  }
  message += ` Check: ${checks}`;
  if (opts.json) {
    defaultRuntime.writeJson({
      status: "ok",
      after: { version: installed.afterVersion ?? target.version },
      message,
    });
  } else {
    defaultRuntime.log(message);
  }
  process.exitCode = 0;
}
