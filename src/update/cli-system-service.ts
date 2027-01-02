import fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { satisfies } from "semver";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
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
import { resolveNodeNpm } from "../infra/node-npm.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { runGlobalPackageUpdateSteps } from "../infra/package-update-steps.js";
import { isSupportedBunVersion } from "../infra/runtime-guard.js";
import { resolveEffectiveUpdateChannel } from "../infra/update-channels.js";
import type { CommandRunner } from "../infra/update-global-command-runner.js";
import {
  createGlobalInstallEnv,
  detectGlobalInstallManagerForRoot,
  resolveGlobalInstallTarget,
  type ResolvedGlobalInstallTarget,
} from "../infra/update-global.js";
import { isFailedUpdateStep } from "../infra/update-run-step.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { VERSION } from "../version.js";
import { TRIAL_BUDGET_MS } from "./launcher.js";
import { PREPARE_DEADLINE_MS } from "./run.js";
import { resolveTarget } from "./target.js";

async function answersStarted(host: string, port: number): Promise<boolean> {
  for (const request of [httpRequest, httpsRequest]) {
    const started = await new Promise<boolean | undefined>((resolve) => {
      const req = request(
        { host, port, path: "/startupz", agent: false, rejectUnauthorized: false, timeout: 2_000 },
        (res) =>
          void text(res)
            .then((body) => res.statusCode === 200 && JSON.parse(body).status === "started")
            .then(resolve, () => resolve(false)),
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
  const show = async () => {
    const result = await systemctl(["show", unitName, "--property=ActiveState,MainPID,NRestarts"]);
    return { ...result, unit: parseKeyValueOutput(result.stdout, "=") };
  };
  const beforeRestart = await show();
  if (beforeRestart.code !== 0) {
    return {
      failure:
        beforeRestart.stderr.trim() || beforeRestart.stdout.trim() || "systemctl show failed",
    };
  }
  const restarted = await systemctl(["restart", unitName]);
  if (restarted.code !== 0) {
    return {
      failure: restarted.stderr.trim() || restarted.stdout.trim() || "systemctl restart failed",
    };
  }
  let candidatePid: string | undefined;
  for (;;) {
    const shown = await show();
    const unit = shown.unit;
    if (shown.code !== 0) {
      return {
        failure: shown.stderr.trim() || shown.stdout.trim() || "systemctl show failed",
      };
    }
    if (unit.activestate !== "active" && unit.activestate !== "activating") {
      return { failure: `${unitName} stopped during startup (${unit.activestate ?? "unknown"}).` };
    }
    if (
      beforeRestart.unit.nrestarts !== undefined &&
      unit.nrestarts !== undefined &&
      unit.nrestarts !== beforeRestart.unit.nrestarts
    ) {
      return {
        failure: `${unitName} automatically restarted during startup (NRestarts changed from ${beforeRestart.unit.nrestarts} to ${unit.nrestarts}).`,
      };
    }
    if (unit.mainpid && unit.mainpid !== "0") {
      if (candidatePid && unit.mainpid !== candidatePid) {
        return {
          failure: `${unitName} restarted its Gateway process during startup (MainPID changed from ${candidatePid} to ${unit.mainpid}).`,
        };
      }
      candidatePid ??= unit.mainpid;
    } else if (candidatePid) {
      return { failure: `${unitName} lost its Gateway process during startup.` };
    }
    if (unit.activestate === "active" && candidatePid) {
      const port = await findStartedGatewayPort(candidatePid);
      if (port) {
        return { port };
      }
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
  const { channel } = resolveEffectiveUpdateChannel({
    configChannel: parseUpdateChannel(opts.channel),
    currentVersion: VERSION,
    installKind: "package",
  });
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
  const runTrustedCommand: CommandRunner = async (args, options) => {
    const requested = args[0] ?? "";
    const name = path.basename(requested);
    if (name !== "npm" && name !== "pnpm" && name !== "bun") {
      throw new Error(`No root-owned ${name || "package manager"} executable is available.`);
    }
    const executable = await resolveRootOwnedExecutable(requested, process.env);
    if (!executable) {
      throw new Error(`No root-owned ${name} executable is available.`);
    }
    return runCommandWithTimeout([executable, ...args.slice(1)], options);
  };
  const manager = await detectGlobalInstallManagerForRoot(runTrustedCommand, root, remaining());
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
        target: { spec: requested },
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
  const installTarget: ResolvedGlobalInstallTarget = await resolveGlobalInstallTarget({
    manager,
    pkgRoot: root,
    honorPackageRoot: true,
    runCommand: runTrustedCommand,
    timeoutMs: remaining(),
  });
  const managerCommand = await resolveRootOwnedExecutable(installTarget.command, process.env);
  if (!managerCommand) {
    throw new Error(
      `No root-owned ${installTarget.manager} executable is available. The package was not changed. Install the package manager in a root-owned path and retry.`,
    );
  }
  const trustedInstallTarget: ResolvedGlobalInstallTarget = {
    ...installTarget,
    command: managerCommand,
  };
  const nodeCommand = isNodeRuntime(process.execPath)
    ? await resolveRootOwnedExecutable(process.execPath, process.env)
    : await resolveRootOwnedExecutable("node", process.env);
  if (!nodeCommand) {
    throw new Error(
      "No root-owned Node executable is available for release metadata. The package was not changed.",
    );
  }
  const selectedNpmCommand =
    installTarget.manager === "npm"
      ? managerCommand
      : ((await resolveRootOwnedExecutable(
          resolveNodeNpm(nodeCommand, process.env).command,
          process.env,
        )) ?? (await resolveRootOwnedExecutable("npm", process.env)));
  if (!selectedNpmCommand) {
    throw new Error(
      "No root-owned npm executable is available for release metadata. The package was not changed.",
    );
  }
  await assertGlobalUpdateOwner({ root, installKind: "package", timeoutMs: remaining() });
  const target = await resolveTarget({
    kind: "package",
    channel,
    tag: normalizeTag(opts.tag) ?? undefined,
    npm: { command: selectedNpmCommand, node: nodeCommand },
    timeoutMs: remaining(),
  });
  if (target.kind !== "package") {
    throw new Error("A system-service package update requires a package target.");
  }
  const nodeEngine = target.engines?.node;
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
  const failed = (check: string) => (cause: unknown) => {
    throw new Error(`${check} failed: ${formatErrorMessage(cause)}. ${nextStep}`, { cause });
  };
  const account = await resolveServiceAccountName(unit.serviceUser).catch(
    failed("Service account lookup"),
  );
  const probe = await runCommandWithTimeout(
    serviceAccountArgv({ runuser, account, argv: [executable, "--version"] }),
    {
      baseEnv: {},
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
      cwd: "/",
      timeoutMs: Math.min(remaining(), 10_000),
      killProcessTree: true,
    },
  ).catch(failed("Service runtime check"));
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
    trustedInstallTarget,
  );
  let gatewayPort: number | undefined;
  const installed = await runGlobalPackageUpdateSteps({
    installTarget: trustedInstallTarget,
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
        timeoutMs: Math.min(step.timeoutMs ?? Infinity, remaining()),
      }),
    timeoutMs: remaining(),
    workTimeoutMs: remaining(),
    env,
    resolveLifecycleNodeRunner: () => nodeCommand,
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

async function resolveRootOwnedExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const requested = command.trim();
  const commandName = path.basename(requested);
  if (!commandName) {
    return undefined;
  }
  const candidates = path.isAbsolute(requested)
    ? [requested]
    : (env.PATH ?? "")
        .split(path.delimiter)
        .filter((directory) => path.isAbsolute(directory))
        .map((directory) => path.join(directory, commandName));
  for (const candidate of candidates) {
    const resolved = await fs.realpath(candidate).catch(() => undefined);
    if (!resolved || !path.isAbsolute(resolved)) {
      continue;
    }
    let safe = true;
    for (let current = resolved; ; current = path.dirname(current)) {
      const stat = await fs.stat(current).catch(() => undefined);
      if (
        !stat ||
        stat.uid !== 0 ||
        (stat.mode & 0o022) !== 0 ||
        (current === resolved ? !stat.isFile() || (stat.mode & 0o111) === 0 : !stat.isDirectory())
      ) {
        safe = false;
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
    }
    if (safe) {
      return resolved;
    }
  }
  return undefined;
}
