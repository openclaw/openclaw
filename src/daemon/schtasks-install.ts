import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { DOMParser } from "linkedom";
import { ignoreMissingPath } from "../infra/errno.js";
import { inspectPortUsage } from "../infra/ports-inspect.js";
import { WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS } from "../infra/windows-powershell-spawn.js";
import { resolveGatewayServiceDescription } from "./constants.js";
import { resolveGatewayServiceProbeHosts } from "./gateway-service-probe-hosts.js";
import { formatLine, writeFormattedLines } from "./output.js";
import { resolveRuntimeScriptPosition } from "./runtime-binary.js";
import { commitDaemonRuntimePin, readDaemonRuntimePinForInstall } from "./runtime-pin-state.js";
import {
  readScheduledTaskDefinition,
  restartRegisteredScheduledTask,
  runScheduledTaskOrThrow,
  stopRegisteredScheduledTask,
  type ScheduledTaskActivation,
} from "./schtasks-control.js";
import { execSchtasks } from "./schtasks-exec.js";
import {
  backupScheduledTaskDefinition,
  publishScheduledTaskFiles,
  type ScheduledTaskFileRecovery,
} from "./schtasks-install-files.js";
import {
  buildHiddenLauncherScript,
  buildStartupLauncherScript,
  buildTaskScript,
  encodeWindowsLauncherScript,
  findExistingGatewayStartupEntry,
  readScheduledTaskCommand,
  resolveStartupEntryPath,
  resolveTaskLauncherScriptPath,
  resolveTaskName,
  resolveTaskScriptPath,
  shouldFallbackToStartupEntry,
  shouldUseHiddenWindowsTaskLauncher,
} from "./schtasks-layout.js";
import {
  findInstalledProcessPid,
  readWindowsProcessSnapshot,
} from "./schtasks-process-snapshot.js";
import {
  resolveScheduledTaskCommandPort,
  shouldManageGatewayListenerPort,
  terminateGatewayProcessTree,
} from "./schtasks-process.js";
import {
  assertSchtasksAvailable,
  isRegisteredScheduledTask,
  isScheduledTaskDefinitelyNotRunning,
  isStartupEntryInstalled,
  readScheduledTaskRuntime,
  launchFallbackTaskScript,
  removeStartupEntries,
  resolveControllableFallbackRuntime,
  resolveFallbackRuntime,
  waitForFallbackTakeoverRuntime,
  waitForScheduledTaskRunningEvidence,
} from "./schtasks-runtime.js";
import {
  probeScheduledTaskExists,
  probeScheduledTaskUpdateAccess,
} from "./schtasks-state-probe.js";
import { parseScheduledTaskXmlEnabled } from "./schtasks-xml-enabled.js";
import { buildScheduledTaskXml, writeTaskXmlTempFile } from "./schtasks-xml.js";
import { gatewayServiceCommandMatchesRoot } from "./service-layout.js";
import { preserveServicePolicyXml } from "./service-policy-xml.js";
import { resolveTaskUser } from "./service-process-env.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceEnv,
  GatewayServiceInstallArgs,
  GatewayServiceManageArgs,
} from "./service-types.js";
import {
  assertGatewayServiceUpdateCurrent,
  GatewayServiceAuthorityError,
  isUpdateOwnedGatewayServiceCommand,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";

const CALLER_OWNED_SERVICE_IDENTITY_KEYS = [
  "OPENCLAW_LAUNCHD_LABEL",
  "OPENCLAW_SYSTEMD_UNIT",
  "OPENCLAW_WINDOWS_TASK_NAME",
] as const;

function resolveScheduledTaskRenderEnv(
  env: GatewayServiceEnv,
  environment: GatewayServiceEnv | undefined,
): GatewayServiceEnv {
  if (!environment) {
    return env;
  }
  const merged = { ...env, ...environment };
  for (const key of CALLER_OWNED_SERVICE_IDENTITY_KEYS) {
    const value = env[key]?.trim();
    if (value) {
      merged[key] = value;
    }
  }
  return merged;
}

const SCHEDULED_TASK_ACTIVATION_KEYS = [
  "OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER",
  "OPENCLAW_TASK_SCRIPT_NAME",
  "OPENCLAW_TASK_SCRIPT",
  "OPENCLAW_SERVICE_KIND",
  "OPENCLAW_GATEWAY_PORT",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_PROFILE",
] as const;

function resolveScheduledTaskActivationEnv(
  env: GatewayServiceEnv,
  environment: GatewayServiceEnv | undefined,
): GatewayServiceEnv {
  if (!environment) {
    return env;
  }
  const activationEnv = { ...env };
  for (const key of SCHEDULED_TASK_ACTIVATION_KEYS) {
    const value = environment[key];
    if (value !== undefined) {
      activationEnv[key] = value;
    }
  }
  return activationEnv;
}

async function writeScheduledTaskScript(
  {
    env,
    programArguments,
    workingDirectory,
    environment,
    description,
    definitionTransaction,
  }: Omit<GatewayServiceInstallArgs, "stdout">,
  beforePublish?: (recovery?: ScheduledTaskFileRecovery) => Promise<void>,
) {
  const taskEnv = resolveScheduledTaskRenderEnv(env, environment);
  const scriptPath = resolveTaskScriptPath(taskEnv);
  const taskLaunchPath =
    taskEnv.OPENCLAW_SERVICE_KIND !== "node" && resolveTaskUser(taskEnv)
      ? scriptPath
      : resolveTaskLauncherScriptPath(taskEnv, scriptPath);
  const taskDescription = resolveGatewayServiceDescription({
    env: taskEnv,
    description,
  });
  const scriptEnv = environment ? { ...environment } : {};
  for (const key of CALLER_OWNED_SERVICE_IDENTITY_KEYS) {
    const value = taskEnv[key]?.trim();
    if (value) {
      scriptEnv[key] = value;
    }
  }
  const script = buildTaskScript({
    description: taskDescription,
    programArguments,
    workingDirectory,
    environment: Object.keys(scriptEnv).length > 0 ? scriptEnv : undefined,
  });
  const files = [
    { path: scriptPath, contents: encodeWindowsLauncherScript({ format: "cmd", content: script }) },
  ];
  if (taskLaunchPath !== scriptPath) {
    const launcher = buildHiddenLauncherScript({
      description: taskDescription,
      scriptPath,
      taskSupervisor: environment?.OPENCLAW_SERVICE_KIND === "gateway",
    });
    files.push({
      path: taskLaunchPath,
      contents: encodeWindowsLauncherScript({ format: "vbs", content: launcher }),
    });
  }
  await publishScheduledTaskFiles(files, definitionTransaction, beforePublish);
  return { scriptPath, taskLaunchPath, taskDescription };
}

export async function stageScheduledTask({
  stdout,
  ...args
}: GatewayServiceInstallArgs): Promise<{ scriptPath: string }> {
  const { scriptPath } = await writeScheduledTaskScript(args);
  writeFormattedLines(stdout, [{ label: "Staged task script", value: scriptPath }]);
  return { scriptPath };
}

export async function stageDisabledScheduledTaskEntrypoint(params: {
  env: GatewayServiceEnv;
  command: GatewayServiceCommandConfig & { sourcePath: string };
  previousRoot: string;
  launchers: ReadonlyMap<string, string>;
  entryIndex: number;
  replacement: string;
  content: string;
}) {
  const { env, command, entryIndex, replacement, launchers, content } = params;
  const { sourcePath, programArguments } = command;
  if (
    !launchers.has(sourcePath) ||
    (await gatewayServiceCommandMatchesRoot(params.previousRoot, command)) !== true ||
    probeScheduledTaskUpdateAccess(resolveTaskName(env), undefined, {
      requireCallerPrincipal: true,
    }).status !== "allowed" ||
    (
      await readScheduledTaskRuntime(env, {
        requireEffective: true,
        commandInspection: { kind: "present", command },
      })
    ).status !== "stopped"
  ) {
    throw new Error("Could not verify ownership of the stopped Gateway task.");
  }
  const scope = { kind: "gateway" as const, env };
  const pin = readDaemonRuntimePinForInstall(scope, command, false);
  const runtime = resolveRuntimeScriptPosition(programArguments).position;
  if (
    runtime !== entryIndex &&
    !(
      typeof runtime !== "number" &&
      runtime.kind === "not-runtime" &&
      pin.pin &&
      pin.pin.path === programArguments[0] &&
      pin.pin.runtime !== "standalone"
    )
  ) {
    return null;
  }
  const registration = await backupScheduledTaskDefinition(env, sourcePath);
  if (!registration.xml || parseScheduledTaskXmlEnabled(registration.xml) !== false) {
    throw new Error("The registered Gateway task is no longer disabled.");
  }
  const verify = async (
    expected: GatewayServiceCommandConfig,
    files: ReadonlyMap<string, string>,
  ) => {
    const observed = new Map<string, string>();
    const saved = await readScheduledTaskCommand(env, {
      requireLoaded: true,
      onLauncherContent: (text, file) => observed.set(file, text),
    });
    if (!isDeepStrictEqual(saved, expected) || !isDeepStrictEqual(observed, files)) {
      throw new Error("The saved Gateway task command or launchers changed during refresh.");
    }
    await registration.assertCurrent();
  };
  const updated = programArguments.with(entryIndex, replacement);
  const expected = {
    ...command,
    programArguments: updated,
    ...(command.managedDefinition && {
      managedDefinition: { ...command.managedDefinition, programArguments: updated },
    }),
  };
  const files = (await publishScheduledTaskFiles(
    [{ path: sourcePath, contents: encodeWindowsLauncherScript({ format: "cmd", content }) }],
    undefined,
    () => verify(command, launchers),
  ))!;
  await withGatewayServiceInstallationRecovery(
    async () => {
      await verify(expected, new Map(launchers).set(sourcePath, content));
      await files.assertPublished();
    },
    () => registration.restore(files, false),
    () => commitDaemonRuntimePin(scope, { expected: pin, pin: pin.pin }, expected),
  );
  return { command: expected, pin: pin.pin };
}

export async function installScheduledTask(
  args: GatewayServiceInstallArgs,
): Promise<{ scriptPath: string }> {
  let restoreTask: Awaited<ReturnType<typeof backupScheduledTaskDefinition>> | undefined;
  let staged: Awaited<ReturnType<typeof writeScheduledTaskScript>> | undefined;
  let recovery: ScheduledTaskFileRecovery | undefined;
  const warn = args.warn ?? ((message: string) => args.stdout.write(`${message}\n`));
  let activationAttempted = false;
  const install = async () => {
    const installedCommand = await readScheduledTaskCommand(args.env).catch(() => null);
    const fallbackEnv = resolveScheduledTaskActivationEnv(args.env, installedCommand?.environment);
    // Capture ownership before repair changes the port/profile that locates the old process.
    const startupEntryInstalled =
      !args.definitionTransaction && (await isStartupEntryInstalled(fallbackEnv));
    let startupRuntime = startupEntryInstalled
      ? await resolveFallbackRuntime(fallbackEnv, installedCommand, "control").catch(() => null)
      : null;
    if (
      startupEntryInstalled &&
      args.startupFallbackTakeoverRuntime?.status === "running" &&
      startupRuntime?.status !== "running"
    ) {
      startupRuntime = await waitForFallbackTakeoverRuntime(
        fallbackEnv,
        installedCommand,
        startupRuntime ?? { status: "unknown" },
        args.startupFallbackTakeoverRuntime,
      );
    }
    if (startupEntryInstalled && (!startupRuntime || startupRuntime.status === "unknown")) {
      throw new Error(
        startupRuntime?.detail ??
          "Could not verify the existing Windows login item before Scheduled Task migration.",
      );
    }
    const activationEnv = resolveScheduledTaskActivationEnv(args.env, args.environment);
    if (startupRuntime) {
      const fallbackPid = startupRuntime.status === "running" ? startupRuntime.pid : undefined;
      if (startupRuntime.status === "running" && !fallbackPid) {
        throw new Error("Could not verify the existing Windows login item process.");
      }
      await assertReplacementPortAvailable({
        ...args,
        env: activationEnv,
        ...(fallbackPid ? { fallbackPid } : {}),
      });
    }
    if (!args.definitionTransaction) {
      const scriptPath = resolveTaskScriptPath(
        resolveScheduledTaskRenderEnv(args.env, args.environment),
      );
      restoreTask = await backupScheduledTaskDefinition(activationEnv, scriptPath);
      if (restoreTask.registered) {
        if (!startupRuntime) {
          await assertReplacementPortAvailable({
            ...args,
            env: activationEnv,
            registeredPort: resolveScheduledTaskCommandPort(fallbackEnv, installedCommand),
          });
        }
        writeFormattedLines(args.stdout, [
          {
            label: "Recovery backups",
            value: `${scriptPath}.task.xml.bak and launcher .bak files beside it are retained for recovery`,
          },
        ]);
      }
    }
    staged = await writeScheduledTaskScript(args, async (files) => {
      recovery = files;
      const assertOriginal = async () => {
        await files?.assertPublished();
        await restoreTask?.assertCurrent();
        await args.definitionTransaction?.beforeWrite();
        args.assertCurrent?.();
      };
      await assertOriginal();
      const registered =
        restoreTask?.registered ?? probeScheduledTaskExists(resolveTaskName(args.env));
      if (registered === null) {
        throw new Error("Scheduled Task registration could not be verified before replacement.");
      }
      if (!registered) {
        return;
      }
      if (
        isScheduledTaskDefinitelyNotRunning(resolveTaskName(fallbackEnv)) &&
        (
          await resolveFallbackRuntime(
            fallbackEnv,
            installedCommand,
            "control",
            performance.now() + WINDOWS_POWERSHELL_COLD_SPAWN_TIMEOUT_MS,
          )
        ).status === "stopped"
      ) {
        // An update may already own stopped-state custody. Observation must not reacquire it.
        await assertOriginal();
        return;
      }
      try {
        // Stop against the original command; IgnoreNew cannot activate a rewritten running task.
        const replaced = await stopRegisteredScheduledTask({
          env: fallbackEnv,
          stdout: args.stdout,
          assertCurrent: args.assertCurrent,
          beforeMutation: assertOriginal,
          onProcessStopped: restoreTask?.recordStoppedProcess,
          warn,
          onEndMutation: () => {
            activationAttempted = true;
          },
        });
        if (replaced) {
          throw new Error("Gateway ownership changed before Scheduled Task replacement.");
        }
      } catch (error) {
        // A changed or unsettled task is not ours to end again during compensation.
        restoreTask?.retainRecovery();
        throw error;
      }
      await assertOriginal();
    });
    const { stdout, definitionTransaction } = args;
    const { scriptPath, taskLaunchPath, taskDescription: description } = staged;
    const registration = restoreTask;
    const activation = await (async (): Promise<ScheduledTaskActivation | "startup-fallback"> => {
      const taskDescription = description ?? "OpenClaw Gateway";
      const taskName = resolveTaskName(activationEnv);
      const original = registration?.xml;
      // Password credentials are absent from exported XML. Re-registering would discard
      // an operator's working unattended account; refresh its launcher files in place.
      if (
        original &&
        new DOMParser()
          .parseFromString(original, "text/xml")
          .querySelector("Principals > Principal > LogonType")?.textContent === "Password"
      ) {
        assertGatewayServiceUpdateCurrent();
        activationAttempted = true;
        const passwordTaskActivation = await runScheduledTaskOrThrow({
          taskName,
          beforeMutation: args.beforeMutation,
          env: activationEnv,
          scriptPath,
          allowFallback: false,
        });
        writeFormattedLines(stdout, [
          { label: "Updated task script", value: scriptPath },
          {
            label: "Startup mode",
            value: "Preserved Password task (operator-managed account and triggers)",
          },
        ]);
        return passwordTaskActivation;
      }
      let expectedXml = buildScheduledTaskXml({
        taskDescription,
        taskUser: resolveTaskUser(activationEnv),
        launchPath: taskLaunchPath,
        interactive: activationEnv.OPENCLAW_SERVICE_KIND === "node",
      });
      if (definitionTransaction?.preservePolicy?.length) {
        expectedXml = preserveServicePolicyXml(
          expectedXml,
          await readScheduledTaskDefinition(activationEnv),
          definitionTransaction.preservePolicy,
          "Task",
        );
      }
      // A denied XML must leave an existing task whole: its launcher already starts the new script.
      const updating = registration?.registered ?? (await isRegisteredScheduledTask(activationEnv));
      // Re-apply the full XML so existing tasks inherit both false battery flags.
      // The CLI flag form cannot set these and kills the Gateway when a laptop unplugs.
      const xmlPath = await writeTaskXmlTempFile(expectedXml);
      let create: Awaited<ReturnType<typeof execSchtasks>>;
      try {
        const xmlArgs = ["/Create", "/F", "/TN", taskName, "/XML", xmlPath];
        // The XML owns the account and logon type; CLI credential flags must not override it.
        await definitionTransaction?.taskPrepared(expectedXml);
        definitionTransaction?.assertCurrent();
        assertGatewayServiceUpdateCurrent();
        create = await execSchtasks(xmlArgs);
        if (create.code === 124) {
          registration?.retainRecovery();
          throw new Error("Scheduled Task registration did not confirm completion.");
        }
        if (create.code !== 0 && updating) {
          const detail =
            (create.stderr || create.stdout).trim().replace(/\.$/u, "") || "unknown error";
          // Windows lets only an elevated token register a boot trigger or an S4U principal.
          const next = expectedXml.includes("<BootTrigger>")
            ? "Windows registers a task that starts at boot only from an elevated terminal; rerun this command from a terminal opened with Run as administrator."
            : "Inspect Task Scheduler and retry the service installation.";
          // Transactional repair must compensate; ordinary installs keep best-effort activation.
          if (definitionTransaction) {
            throw new Error(`Scheduled Task definition upgrade failed: ${detail}. ${next}`);
          }
          warn?.(
            `Scheduled Task ${taskName} was left unchanged and still starts the refreshed task script, but its settings (including battery settings) were not updated: ${detail}. ${next}`,
          );
        } else if (create.code === 0) {
          await definitionTransaction?.taskWritten(expectedXml);
        }
      } finally {
        await fs.rm(path.dirname(xmlPath), { recursive: true, force: true }).catch(() => {});
      }
      if (create.code !== 0 && !updating) {
        const detail = create.stderr || create.stdout;
        if (shouldFallbackToStartupEntry({ code: create.code, detail })) {
          if (isUpdateOwnedGatewayServiceCommand() || definitionTransaction || !recovery) {
            throw new Error(
              "UPDATE_NATIVE_AUTHORITY: update-owned native commands require Task Scheduler; startup fallback is unsupported.",
            );
          }
          if (startupEntryInstalled && shouldUseHiddenWindowsTaskLauncher(activationEnv)) {
            const existing = await findExistingGatewayStartupEntry(activationEnv, scriptPath);
            if (existing) {
              // Direct Gateway activation cannot verify a VBS at the next sign-in.
              return activateLoginItem(existing);
            }
          }
          const startupEntryPath = resolveStartupEntryPath(activationEnv);
          assertGatewayServiceUpdateCurrent();
          await fs.mkdir(path.dirname(startupEntryPath), { recursive: true });
          const useHiddenLauncher = shouldUseHiddenWindowsTaskLauncher(activationEnv);
          const launcher = useHiddenLauncher
            ? buildHiddenLauncherScript({
                description: taskDescription,
                scriptPath,
                taskSupervisor: activationEnv.OPENCLAW_SERVICE_KIND === "gateway",
              })
            : buildStartupLauncherScript({
                description: taskDescription,
                scriptPath,
              });
          assertGatewayServiceUpdateCurrent();
          await recovery.publishStartupEntry({
            path: startupEntryPath,
            contents: encodeWindowsLauncherScript({
              format: useHiddenLauncher ? "vbs" : "cmd",
              content: launcher,
            }),
          });
          return activateLoginItem(startupEntryPath);
        }

        async function activateLoginItem(startupEntryPath: string): Promise<"startup-fallback"> {
          // Reinstalling a login item replaces its supervisor, not just its serving child.
          // Match the old command: the launcher on disk already names the new port.
          const previous =
            startupEntryInstalled && registration && !registration.registered
              ? await resolveControllableFallbackRuntime(fallbackEnv, installedCommand)
              : null;
          if (previous?.pid) {
            await registration?.assertCurrent();
            await terminateGatewayProcessTree(previous.pid, args.assertCurrent);
          }
          try {
            await launchFallbackTaskScript(activationEnv);
          } catch (error) {
            if (!previous) {
              // A newly published login item still needs its staged launcher.
              registration?.retainRecovery();
            } else if (previous.pid && installedCommand) {
              await launchFallbackTaskScript(fallbackEnv, installedCommand);
            }
            throw error;
          }
          registration?.retainRecovery();
          writeFormattedLines(stdout, [
            { label: "Installed Windows login item", value: startupEntryPath },
            { label: "Startup mode", value: "Per-user desktop (requires interactive logon)" },
            { label: "Task script", value: scriptPath },
          ]);
          return "startup-fallback";
        }
        throw new Error(`schtasks create failed: ${detail}`.trim());
      }

      await registration?.recordRegistration();
      await definitionTransaction?.beforeWrite();
      assertGatewayServiceUpdateCurrent();
      activationAttempted = true;
      const taskActivation = await runScheduledTaskOrThrow({
        taskName,
        beforeMutation: args.beforeMutation,
        env: activationEnv,
        scriptPath,
        assertCurrent: definitionTransaction?.assertCurrent,
        allowFallback: definitionTransaction ? false : undefined,
      });
      // Ensure we don't end up writing to a clack spinner line (wizards show progress without a newline).
      writeFormattedLines(stdout, [
        {
          label: updating ? "Updated Scheduled Task" : "Installed Scheduled Task",
          value: taskName,
        },
        {
          label: "Startup mode",
          value:
            create.code !== 0
              ? "Existing task policy retained (inspect Task Scheduler)"
              : activationEnv.OPENCLAW_SERVICE_KIND !== "node" && resolveTaskUser(activationEnv)
                ? "Unattended (S4U; boot and logon; no stored password)"
                : "Per-user desktop (requires interactive logon)",
        },
        { label: "Task script", value: scriptPath },
      ]);
      return taskActivation;
    })();
    assertGatewayServiceUpdateCurrent();
    if (activation !== "scheduled-task") {
      return { scriptPath: staged.scriptPath };
    }
    // Re-probe the captured command so a config-reload fallback is not hidden by the staged script.
    const takeoverRuntime =
      startupRuntime?.status === "stopped"
        ? await resolveFallbackRuntime(fallbackEnv, installedCommand, "control").catch(
            () => startupRuntime,
          )
        : startupRuntime;
    if (takeoverRuntime?.status === "running" && takeoverRuntime.pid) {
      // The old launcher can still own the listener; terminate it and prove the replacement.
      await terminateGatewayProcessTree(takeoverRuntime.pid);
      let scheduledTaskRunAccepted = false;
      try {
        // Re-reading ownership now would inspect the replacement command, not the captured fallback.
        await restartRegisteredScheduledTask({
          env: activationEnv,
          beforeMutation: args.beforeMutation,
          stdout: args.stdout,
          mode: { kind: "fallback-takeover" },
          onRunMutation: () => {
            scheduledTaskRunAccepted = true;
          },
        });
      } catch (err) {
        // An accepted /Run can still start later. Replacing it with a detached Gateway
        // would defeat Scheduler's single-instance policy and create a duplicate listener.
        if (!scheduledTaskRunAccepted) {
          await launchFallbackTaskScript(fallbackEnv, installedCommand);
        }
        throw err;
      }
    } else if (
      takeoverRuntime?.status === "stopped" &&
      (await waitForScheduledTaskRunningEvidence(activationEnv))
    ) {
      await removeStartupEntries(activationEnv, args.stdout);
    }
    assertGatewayServiceUpdateCurrent();
    return { scriptPath: staged.scriptPath };
  };
  if (args.definitionTransaction) {
    // The caller's definition transaction owns rollback and native lifecycle recovery.
    return install();
  }
  // The caller's recovery hook waits for task recovery to stop the replacement and settle
  // its processes; as with the shared wrapper, a failing hook never skips native recovery.
  return withGatewayServiceInstallationRecovery(install, async () => {
    if (!recovery || !restoreTask) {
      return false;
    }
    let hookFailure: { error: unknown } | undefined;
    const restored = await restoreTask.restore(recovery, activationAttempted, async () => {
      await args.beforeRecovery?.().catch((error: unknown) => {
        hookFailure = { error };
      });
    });
    if (hookFailure) {
      throw hookFailure.error;
    }
    return restored;
  }).catch((error: unknown) => {
    if (
      (error instanceof GatewayServiceAuthorityError && error.outcome === "recovery-pending") ||
      error instanceof AggregateError
    ) {
      warn(
        "Scheduled Task recovery did not confirm completion; a queued task may still start. Inspect Task Scheduler before restoring any .bak launcher or task XML files beside the task script.",
      );
    }
    throw error;
  });
}

export async function uninstallScheduledTask({
  env,
  stdout,
}: GatewayServiceManageArgs): Promise<void> {
  await assertSchtasksAvailable();
  const taskName = resolveTaskName(env);
  const query = await execSchtasks(["/Query", "/TN", taskName]);
  const queryDetail = normalizeLowercaseStringOrEmpty(query.stderr || query.stdout);
  const exists =
    query.code === 0
      ? true
      : queryDetail.includes("cannot find the file")
        ? false
        : probeScheduledTaskExists(taskName);
  if (exists === null) {
    throw new Error(`Could not verify whether Scheduled Task ${taskName} exists.`);
  }
  if (!exists && shouldManageGatewayListenerPort(env) && (await isStartupEntryInstalled(env))) {
    const runtime = await resolveControllableFallbackRuntime(env);
    if (runtime.status !== "stopped") {
      throw new Error("Windows login item is still running; stop it before uninstalling.");
    }
  }
  if (exists) {
    const deletion = await execSchtasks(["/Delete", "/F", "/TN", taskName]);
    if (deletion.code !== 0) {
      const detail = (deletion.stderr || deletion.stdout).trim() || "unknown error";
      throw new Error(`schtasks delete failed: ${detail}`);
    }
  }
  await removeStartupEntries(env, stdout);

  const scriptPath = resolveTaskScriptPath(env);
  const parsedScriptPath = path.parse(scriptPath);
  const launcherPath = path.join(parsedScriptPath.dir, `${parsedScriptPath.name}.vbs`);
  if (launcherPath !== scriptPath) {
    try {
      await fs.unlink(launcherPath);
      stdout.write(`${formatLine("Removed task launcher", launcherPath)}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  for (const backupPath of uniqueStrings([
    `${scriptPath}.bak`,
    `${scriptPath}.task.xml.bak`,
    `${launcherPath}.bak`,
  ])) {
    await fs.unlink(backupPath).catch(ignoreMissingPath);
  }
  try {
    await fs.unlink(scriptPath);
    stdout.write(`${formatLine("Removed task script", scriptPath)}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    stdout.write(`Task script not found at ${scriptPath}\n`);
  }
}

async function assertReplacementPortAvailable(params: {
  registeredPort?: number | null;
  env: GatewayServiceEnv;
  programArguments: string[];
  environment?: GatewayServiceEnv;
  fallbackPid?: number;
}): Promise<void> {
  if (!shouldManageGatewayListenerPort(params.env)) {
    return;
  }
  const command = {
    programArguments: params.programArguments,
    environment: Object.fromEntries(
      Object.entries(params.environment ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
  };
  const port = resolveScheduledTaskCommandPort(params.env, command);
  // A registered task can keep its own port; only a move needs a free destination.
  if (params.registeredPort !== undefined && (!port || port === params.registeredPort)) {
    return;
  }
  if (!port) {
    throw new Error("Could not verify the replacement Windows Scheduled Task port.");
  }
  const probeHosts = await resolveGatewayServiceProbeHosts({ env: params.env, command });
  const diagnostics = await inspectPortUsage(port, { probeHosts }).catch(() => null);
  if (!diagnostics) {
    throw new Error(`Could not inspect replacement gateway port ${port}.`);
  }
  if (diagnostics.status === "free") {
    return;
  }
  if (diagnostics.status !== "busy") {
    throw new Error(`Could not verify replacement gateway port ${port}.`);
  }

  if (params.registeredPort !== undefined) {
    throw new Error(`Port ${port} is already in use. Choose an unused port and retry with --port.`);
  }
  const allowedPids = new Set<number>();
  if (params.fallbackPid) {
    allowedPids.add(params.fallbackPid);
  }
  if (process.platform === "win32") {
    const snapshot = readWindowsProcessSnapshot();
    if (snapshot) {
      const replacementPid = findInstalledProcessPid(
        snapshot,
        port,
        params.programArguments,
        () => true,
      );
      if (replacementPid) {
        allowedPids.add(replacementPid);
      }
    }
  }
  const listenerPids = diagnostics.listeners.map((listener) => listener.pid);
  if (
    listenerPids.length > 0 &&
    listenerPids.every((pid) => typeof pid === "number" && pid > 0 && allowedPids.has(pid))
  ) {
    return;
  }
  throw new Error(`replacement gateway port ${port} is occupied by an unverified process`);
}
