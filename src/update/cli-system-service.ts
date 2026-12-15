import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { satisfies } from "semver";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
import {
  assertGlobalUpdateOwner,
  normalizeTag,
  parseUpdateChannel,
  parseUpdateTimeoutMs,
  requestUpdateDowngradeConfirmation,
  resolveTargetVersion,
  runUpdateStep,
  type UpdateCommandOptions,
} from "../cli/update-cli/shared.js";
import { reportUnreportedUpdateAdmissionOutcome } from "../cli/update-cli/update-command-admission-report.js";
import { formatSystemServiceAccountRefusal } from "../cli/update-cli/update-command-admit-service-account.js";
import { printUpdatePreviewText } from "../cli/update-cli/update-command-preview-output.js";
import { UnreportedUpdateAdmissionOutcome } from "../cli/update-cli/update-command-result.js";
import { isBunRuntime, isNodeRuntime } from "../daemon/runtime-binary.js";
import { parseKeyValueOutput } from "../daemon/runtime-parse.js";
import type { SystemdServiceAccountMismatch } from "../daemon/service-inspection-error.js";
import { gatewayServiceCommandMatchesRoot } from "../daemon/service-layout.js";
import { execSystemctl } from "../daemon/systemd-exec.js";
import {
  findRootOwnedRunuser,
  resolveServiceAccountName,
  serviceAccountArgv,
} from "../daemon/systemd-service-account-command.js";
import { formatErrorMessage } from "../infra/errors.js";
import { compareSemverStrings, isExactRegistryVersion } from "../infra/npm-registry-spec.js";
import { checkGlobalPackageUpdateAdmission } from "../infra/package-update-manager-preflight.js";
import { runGlobalPackageUpdateSteps } from "../infra/package-update-steps.js";
import { isSupportedBunVersion } from "../infra/runtime-guard.js";
import { channelToNpmTag, resolveEffectiveUpdateChannel } from "../infra/update-channels.js";
import { fetchNpmPackageTargetStatus } from "../infra/update-check-package-target.js";
import { resolveNpmChannelTag } from "../infra/update-check.js";
import {
  canResolveRegistryVersionForPackageTarget,
  createGlobalInstallEnv,
  detectGlobalInstallManagerForRoot,
  isMainPackageTarget,
  resolveGlobalInstallSpec,
  resolveGlobalInstallTarget,
  resolveNpmLifecyclePolicyGate,
} from "../infra/update-global.js";
import { isFailedUpdateStep } from "../infra/update-run-step.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { UPDATE_GLOBAL_PERMISSION_REASON } from "../shared/update-outcome.js";
import { VERSION } from "../version.js";
import { TRIAL_BUDGET_MS } from "./launcher.js";
import { PREPARE_DEADLINE_MS } from "./run.js";
import { resolveTarget } from "./target.js";

async function answersStarted(host: string, port: number): Promise<boolean> {
  for (const request of [httpRequest, httpsRequest]) {
    const started = await new Promise<boolean | undefined>((resolve) => {
      const req = request(
        { host, port, path: "/startupz", agent: false, rejectUnauthorized: false, timeout: 2_000 },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => {
            try {
              resolve(res.statusCode === 200 && JSON.parse(body).status === "started");
            } catch {
              resolve(false);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(undefined));
      req.end();
    });
    if (started !== undefined) {
      return started;
    }
  }
  return false;
}

async function findStartedGatewayPort(mainPid: string): Promise<number | undefined> {
  const listening = new Map<string, { host: string; port: number }>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const rows = await fs.readFile(table, "utf8").catch(() => "");
    for (const row of rows.split("\n").slice(1)) {
      const fields = row.trim().split(/\s+/u);
      const [address = "", port = ""] = (fields[1] ?? "").split(":");
      const inode = fields[9];
      if (fields[3] !== "0A" || !inode) {
        continue;
      }
      const bytes = Buffer.from(address, "hex");
      for (let word = 0; word < bytes.length; word += 4) {
        bytes.subarray(word, word + 4).reverse();
      }
      const host = bytes.every((byte) => byte === 0)
        ? bytes.length === 4
          ? "127.0.0.1"
          : "::1"
        : bytes.length === 4
          ? bytes.join(".")
          : bytes.toString("hex").match(/.{4}/gu)!.join(":");
      listening.set(inode, { host, port: Number.parseInt(port, 16) });
    }
  }
  const children = await fs
    .readFile(`/proc/${mainPid}/task/${mainPid}/children`, "utf8")
    .catch(() => "");
  for (const pid of [mainPid, ...children.split(/\s+/u).filter(Boolean)]) {
    for (const fd of await fs.readdir(`/proc/${pid}/fd`).catch(() => [])) {
      const link = await fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
      const socket = listening.get(/^socket:\[(\d+)\]$/u.exec(link)?.[1] ?? "");
      if (socket && (await answersStarted(socket.host, socket.port))) {
        return socket.port;
      }
    }
  }
  return undefined;
}

async function restartUntilStarted(
  unitName: string,
  budgetMs: number,
): Promise<{ port: number } | { failure: string }> {
  const deadline = Date.now() + Math.min(budgetMs, TRIAL_BUDGET_MS);
  const systemctl = (args: string[]) =>
    execSystemctl(["--system", ...args], process.env, Math.max(1_000, deadline - Date.now())).catch(
      (error: unknown) => ({ code: 1, stdout: "", stderr: formatErrorMessage(error) }),
    );
  const restarted = await systemctl(["restart", unitName]);
  if (restarted.code !== 0) {
    return {
      failure: restarted.stderr.trim() || restarted.stdout.trim() || "systemctl restart failed",
    };
  }
  const show = async () =>
    parseKeyValueOutput(
      (await systemctl(["show", unitName, "--property=ActiveState,MainPID,NRestarts"])).stdout,
      "=",
    );
  const started = await show();
  for (;;) {
    const unit = await show();
    if (
      unit.activestate !== "active" ||
      unit.mainpid !== started.mainpid ||
      unit.nrestarts !== started.nrestarts
    ) {
      return { failure: `${unitName} stopped during startup (${unit.activestate ?? "unknown"}).` };
    }
    const port = await findStartedGatewayPort(unit.mainpid ?? "");
    if (port) {
      return { port };
    }
    if (Date.now() >= deadline) {
      return {
        failure: `${unitName} did not start a Gateway within ${Math.ceil(Math.min(budgetMs, TRIAL_BUDGET_MS) / 60_000)} minutes.`,
      };
    }
    await sleep(1_000);
  }
}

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
  const effectiveChannel = resolveEffectiveUpdateChannel({
    configChannel: channel,
    currentVersion: VERSION,
    installKind: "package",
  }).channel;
  const tag = normalizeTag(opts.tag) ?? undefined;
  if ((await gatewayServiceCommandMatchesRoot(root, unit)) !== true) {
    const requested = tag ?? "";
    const refusal = formatSystemServiceAccountRefusal(
      {
        root,
        installation: { packageManager: manager },
        target: {
          spec: requested,
          source: path.isAbsolute(requested) ? "artifact" : "registry",
          channel: effectiveChannel,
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
  const refuse = (failure: { reason: string; message: string }) =>
    reportUnreportedUpdateAdmissionOutcome(
      new UnreportedUpdateAdmissionOutcome({
        ...failure,
        root,
        opts,
        installKind: "package",
        controlPlaneUpdateSentinelMeta: null,
      }),
      { detached: true },
    );
  if (isMainPackageTarget(tag ?? null)) {
    return await refuse({
      reason: "unsupported-package-target",
      message:
        "`--tag main` cannot update this system service. Use a published package version or tag, for example `openclaw update --tag latest`.",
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
  if (opts.dryRun) {
    const lifecycle = resolveNpmLifecyclePolicyGate(installTarget);
    if (lifecycle.error) {
      return await refuse({ reason: "npm-lifecycle-policy-preflight", message: lifecycle.error });
    }
    // A preview must not pack artifacts or require the registry to confirm an exact version.
    const selector = tag ?? channelToNpmTag(effectiveChannel);
    const spec = resolveGlobalInstallSpec({ packageName: "openclaw", tag: selector });
    const registry =
      canResolveRegistryVersionForPackageTarget(spec) && spec === `openclaw@${selector}`;
    const resolved = !registry
      ? null
      : tag
        ? await resolveTargetVersion(tag, remaining(), { spec })
        : await resolveNpmChannelTag({ channel: effectiveChannel, timeoutMs: remaining() });
    const targetVersion = resolved?.version ?? null;
    if (targetVersion && !isExactRegistryVersion(targetVersion)) {
      throw new Error(`The package registry returned an invalid version: ${targetVersion}.`);
    }
    const selected = targetVersion ? `openclaw@${targetVersion}` : spec;
    const admission = await checkGlobalPackageUpdateAdmission(installTarget, "openclaw");
    const restart = opts.restart !== false;
    const actions = [
      targetVersion === VERSION
        ? `Check the already-current global package ${selected}`
        : `Replace only the global package with ${selected}`,
      restart
        ? `Restart ${unit.unitName} if the package changes or the service needs it, and check Gateway startup`
        : "Skip restart (because --no-restart is set)",
    ];
    const notes = admission?.stderrTail ? [`Would refuse update: ${admission.stderrTail}`] : [];
    const preview = {
      runId: randomUUID(),
      dryRun: true,
      root,
      installKind: "package",
      mode: manager,
      updateInstallKind: "package",
      switchToGit: false,
      switchToPackage: false,
      restart,
      requestedChannel: channel,
      storedChannel: null,
      effectiveChannel,
      tag: selected,
      currentVersion: VERSION,
      targetVersion,
      targetVersionReason: targetVersion
        ? undefined
        : registry
          ? "The package target version could not be resolved."
          : "The package artifact is not staged during a dry-run.",
      downgradeRisk: targetVersion ? (compareSemverStrings(VERSION, targetVersion) ?? 0) > 0 : null,
      actions,
      notes,
      ...(admission?.stderrTail
        ? {
            failures: [
              {
                reason:
                  admission.name === "package-permissions"
                    ? UPDATE_GLOBAL_PERMISSION_REASON
                    : admission.name,
                message: admission.stderrTail,
                failureFacts: admission.failureFacts,
              },
            ],
          }
        : {}),
    };
    if (opts.json) {
      defaultRuntime.writeJson(preview);
    } else {
      printUpdatePreviewText(preview);
    }
    return;
  }
  const target = await resolveTarget({
    kind: "package",
    channel: effectiveChannel,
    tag,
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
  const nextStep = `Select a compatible runtime in ${unit.unitName}'s ExecStart and ensure it can run as ${unit.serviceUser}, then retry. The package was not changed.`;
  const runuser = await findRootOwnedRunuser();
  if (!runuser) {
    throw new Error(
      "No root-owned runuser was found. Install util-linux's runuser and retry. The package was not changed.",
    );
  }
  if (!path.isAbsolute(executable) || (!bun && !isNodeRuntime(executable))) {
    throw new Error(
      `The recorded executable ${JSON.stringify(executable)} is not an absolute Node/Bun runtime. Use a direct runtime command, for example ExecStart=/usr/bin/node /usr/lib/node_modules/openclaw/openclaw.mjs gateway run (or an absolute compatible Bun path), not ExecStart=/usr/bin/openclaw gateway run. Preserve the unit's existing arguments and selectors. ${nextStep}`,
    );
  }
  const account = await resolveServiceAccountName(unit.serviceUser).catch((cause: unknown) => {
    throw new Error(`Service account lookup failed: ${formatErrorMessage(cause)}. ${nextStep}`, {
      cause,
    });
  });
  const probe = await runCommandWithTimeout(
    serviceAccountArgv({ runuser, account, argv: [executable, "--version"] }),
    {
      baseEnv: {},
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
      cwd: "/",
      timeoutMs: Math.min(remaining(), 10_000),
      killProcessTree: true,
    },
  ).catch((cause: unknown) => {
    throw new Error(`Service runtime check failed: ${formatErrorMessage(cause)}. ${nextStep}`, {
      cause,
    });
  });
  if (probe.code !== 0) {
    throw new Error(
      `Service runtime check failed: ${probe.stderr.trim() || probe.stdout.trim() || `exit ${probe.code}`}. ${nextStep}`,
    );
  }
  const version = probe.stdout.trim();
  if (
    (bun && !isSupportedBunVersion(version)) ||
    (!bun && !satisfies(version, nodeEngine, { includePrerelease: true }))
  ) {
    throw new Error(
      `Service runtime ${version} cannot run this package (${bun ? "supported Bun required" : `Node ${nodeEngine} required`}). ${nextStep}`,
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
  let gatewayPort: number | undefined;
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
    postVerifyStep:
      opts.restart === false
        ? undefined
        : async (activeRoot) => {
            const startedAt = Date.now();
            const started = await restartUntilStarted(unit.unitName, deadline - Date.now());
            gatewayPort = "port" in started ? started.port : undefined;
            return {
              name: "service-start",
              command: `systemctl restart ${unit.unitName}`,
              cwd: activeRoot,
              durationMs: Date.now() - startedAt,
              exitCode: "port" in started ? 0 : 1,
              stderrTail: "failure" in started ? started.failure : null,
            };
          },
  });
  const checks = `systemctl status ${unit.unitName}; journalctl -u ${unit.unitName}`;
  if (installed.failedStep) {
    const start = installed.steps.find((step) => step.name === "service-start");
    if (!start || !isFailedUpdateStep(start)) {
      throw new Error(
        installed.failedStep.stderrTail ?? `Package update failed: ${installed.failedStep.name}`,
      );
    }
    if (installed.recovery.packageRollbackVerified !== true) {
      throw new Error(
        `openclaw ${target.version} did not start: ${start.stderrTail} The previous package could not be verified as restored; ${unit.unitName} needs manual recovery. Check: ${checks}`,
      );
    }
    const restored = await restartUntilStarted(unit.unitName, TRIAL_BUDGET_MS);
    throw new Error(
      `openclaw ${target.version} did not start: ${start.stderrTail} Restored openclaw ${VERSION}; ${"port" in restored ? `${unit.unitName} serves a started Gateway on port ${restored.port} again.` : `${unit.unitName} did not restart on it: ${restored.failure}`} State the new version already migrated stays migrated. Check: ${checks}`,
    );
  }
  const alreadyCurrent = installed.reason === "already-current";
  let unchanged = alreadyCurrent;
  if (unchanged && opts.restart !== false) {
    try {
      const active = await execSystemctl(
        ["--system", "is-active", "--quiet", unit.unitName],
        process.env,
        remaining(),
      );
      unchanged = active.code === 0;
      if (unchanged) {
        const started = await execSystemctl(
          [
            "--system",
            "show",
            unit.unitName,
            "--property=ExecMainStartTimestamp",
            "--value",
            "--timestamp=us+utc",
          ],
          { ...process.env, LC_ALL: "C" },
          remaining(),
        );
        const changedAt = (await fs.lstat(installed.activePackageRoot ?? root)).ctimeMs;
        unchanged =
          started.code === 0 && changedAt > 0 && Date.parse(started.stdout.trim()) > changedAt;
      }
    } catch {
      unchanged = false;
    }
  }
  let message = alreadyCurrent
    ? `Package ${installed.afterVersion ?? target.version} is already current.`
    : `Package ${installed.afterVersion ?? target.version} installed. State convergence belongs to ${unit.serviceUser}'s service boot.`;
  if (!unchanged && opts.restart !== false) {
    if (alreadyCurrent) {
      const started = await restartUntilStarted(unit.unitName, deadline - Date.now());
      if ("failure" in started) {
        throw new Error(`${unit.unitName} did not start: ${started.failure} Check: ${checks}`);
      }
      gatewayPort = started.port;
    }
    message += ` ${unit.unitName} serves a started Gateway on port ${gatewayPort}.`;
  } else if (unchanged) {
    message += " Unit not restarted.";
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
