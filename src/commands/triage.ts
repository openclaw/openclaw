import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { confirm } from "@clack/prompts";
import type { Result } from "@openclaw/normalization-core/result";
import { stylePromptMessage } from "../../packages/terminal-core/src/prompt-style.js";
import { createAgentCleanupScope } from "../agents/run-cleanup-timeout.js";
import { callGatewayFromCliWithTransport } from "../cli/gateway-rpc.js";
import { formatInstallationTargetCommand } from "../cli/installation-target-format.js";
import { exitCliAfterOutput } from "../cli/one-shot-exit.js";
import { registerSignalExitGate } from "../cli/signal-exit-barrier.js";
import { resolveSubprocessExitCode } from "../cli/subprocess-exit-code.js";
import { isDefaultInstallIdentity } from "../config/paths.js";
import { isNodeRuntime } from "../daemon/runtime-binary.js";
import { scrubDoctorErrorMessage } from "../flows/doctor-error-message.js";
import type { HealthFinding, HealthFindingSeverity } from "../flows/health-checks.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import {
  installationTargetEnv,
  resolveInstallationTarget,
  type InstallationTarget,
} from "../infra/installation-target-context.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { createProcessSignalBridge } from "../infra/process-signal-bridge.js";
import { acceptTriageContinuation } from "../infra/triage-continuation.js";
import type { UpdateRepairValidation } from "../infra/update-repair-protocol.js";
import {
  redactSupportString,
  type SupportRedactionContext,
} from "../logging/diagnostic-support-redaction.js";
import { resolveWindowsSpawnProgramCandidate } from "../plugin-sdk/windows-spawn.js";
import { ExitError, writeRuntimeJson, type RuntimeEnv } from "../runtime.js";
import { TRIAGE_EXTERNAL_AGENTS, type TriageExternalAgent } from "./triage-handoff.js";
import {
  renderTriagePrompt,
  type TriageBundle,
  type TriageFailureContext,
} from "./triage-prompt.js";
import {
  readTriageUpdateFailure,
  readPendingTriageUpdateFailure,
  sanitizeTriageUpdateFailure,
  writeTriageUpdateFailure,
  type TriageUpdateFailure,
} from "./triage-update.js";

type TriageRecoveryContext = {
  target: InstallationTarget;
  cwd?: string;
  updateFailure: TriageUpdateFailure;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
};

type TriageOptions = {
  json?: boolean;
  noExport?: boolean;
  run?: boolean;
  nonInteractive?: boolean;
  updateResult?: string;
  agent?: TriageExternalAgent;
  recovery?: TriageRecoveryContext;
};

function triageCollectionError(error: unknown, redaction: SupportRedactionContext): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubDoctorErrorMessage(redactSupportString(message, redaction));
}

async function confirmAutomaticUpdateTriage(
  runtime: RuntimeEnv,
  agent: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 30_000);
  let answer: boolean | symbol;
  try {
    answer = await confirm({
      message: stylePromptMessage(
        `Open ${agent} to diagnose and repair the installation now? [y/N]`,
      ),
      initialValue: false,
      signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  // Abort settles Clack and restores stdin, but never grants consent to run an agent.
  if (timeout.signal.aborted && !signal?.aborted) {
    runtime.log("No answer; skipping automatic repair.");
  }
  return !timeout.signal.aborted && !signal?.aborted && answer === true;
}

async function collectTriageBundle(
  skipExport: boolean,
  redaction: SupportRedactionContext,
): Promise<TriageBundle> {
  if (skipExport) {
    return { kind: "skipped" };
  }
  try {
    const rpc = { timeout: "3000", json: true };
    const [{ writeDiagnosticSupportExport }, { gatherDaemonStatus }] = await Promise.all([
      import("../logging/diagnostic-support-export.js"),
      import("../cli/daemon-cli/status.gather.js"),
    ]);
    const result = await writeDiagnosticSupportExport({
      // The exporter records failed snapshots while preserving local diagnostics.
      readHealthSnapshot: async () =>
        await callGatewayFromCliWithTransport("health", rpc, undefined, {
          defaultTimeoutMs: 3000,
          sharedStateMode: "read-only",
        }),
      readGatewayCapabilities: async () =>
        await callGatewayFromCliWithTransport("diagnostics.capabilities", rpc, undefined, {
          defaultTimeoutMs: 3000,
          sharedStateMode: "read-only",
        }),
      // Custom state/config selectors do not select the account's native service.
      readStatusSnapshot: isDefaultInstallIdentity(redaction.env)
        ? async () => await gatherDaemonStatus({ rpc, probe: true, requireRpc: false, deep: false })
        : undefined,
    });
    return { kind: "available", path: result.path };
  } catch (error) {
    return { kind: "unavailable", reason: triageCollectionError(error, redaction) };
  }
}

type AutomaticTriage = { failure: TriageFailureContext; signal: AbortSignal } & (
  | { diagnosticOnly: true }
  | { diagnosticOnly?: false; assertCurrent: () => void }
);

export async function triageCommand(
  runtime: RuntimeEnv,
  options: TriageOptions = {},
  automatic?: AutomaticTriage,
): Promise<void> {
  if (automatic) {
    return runTriage(runtime, options, automatic);
  }
  // An accepted SIGINT, SIGTERM or hangup stops standalone triage at its next step,
  // before it can start a repair agent; the signal drain waits for this unwind.
  const stopped = new AbortController();
  const finished = Promise.withResolvers<void>();
  const releaseGate = registerSignalExitGate(finished.promise, () => stopped.abort());
  try {
    return await runTriage(runtime, options, undefined, stopped.signal);
  } finally {
    releaseGate();
    finished.resolve();
  }
}

const REUSABLE_UPDATE_FAILURE_NAME = /^openclaw-update-failure-[0-9a-f_]+\.json$/iu;

async function resolveReusableUpdateResultPath(
  inputPath: string | undefined,
  outputDir: string,
): Promise<string | undefined> {
  if (!inputPath) {
    return undefined;
  }
  const resolved = path.resolve(inputPath);
  if (
    path.dirname(resolved) !== path.resolve(outputDir) ||
    !REUSABLE_UPDATE_FAILURE_NAME.test(path.basename(resolved))
  ) {
    return undefined;
  }
  try {
    const stat = await fs.lstat(resolved);
    return stat.isFile() && !stat.isSymbolicLink() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

async function runTriage(
  runtime: RuntimeEnv,
  options: TriageOptions,
  automatic?: AutomaticTriage,
  stopped?: AbortSignal,
): Promise<void> {
  if (
    !automatic &&
    !options.json &&
    !options.run &&
    !options.noExport &&
    !options.nonInteractive &&
    !options.agent
  ) {
    const continuation = await acceptTriageContinuation();
    if (continuation) {
      const bridge = createProcessSignalBridge();
      try {
        const automaticRuntime: RuntimeEnv = {
          ...runtime,
          exit: (code) => {
            throw new ExitError(code);
          },
        };
        const cleanup = createAgentCleanupScope();
        try {
          return await cleanup.run(() =>
            triageCommand(automaticRuntime, options, {
              failure: continuation.failure,
              signal: AbortSignal.any([continuation.signal, bridge.signal]),
              assertCurrent: continuation.assertCurrent,
            }),
          );
        } finally {
          await continuation.finish(cleanup.outcome);
        }
      } finally {
        bridge.dispose();
      }
    }
  }
  const isCurrent = () => {
    if (stopped?.aborted) {
      return false;
    }
    automatic?.signal.throwIfAborted();
    if (automatic && !automatic.diagnosticOnly) {
      automatic.assertCurrent();
    }
    return options.recovery?.isCurrent?.() !== false;
  };
  if (!isCurrent()) {
    return;
  }
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  // Older managed helpers can retain an admitted IPC handoff across an upgrade.
  // Drain it with diagnostics and native cleanup, never a new repair agent.
  const allowAgent =
    !automatic && options.json !== true && options.nonInteractive !== true && interactive;
  const deferDiagnostics =
    !automatic && allowAgent && Boolean(options.recovery || options.updateResult);
  let findings: readonly HealthFinding[] = [];
  if (!deferDiagnostics) {
    try {
      const { collectDoctorFindings } = await import("./doctor-lint-runner.js");
      findings = await collectDoctorFindings(runtime);
    } catch (error) {
      findings = [
        {
          checkId: "core/triage/doctor-collection",
          severity: "error",
          message: `Doctor checks unavailable: ${triageCollectionError(error, {
            env: process.env,
            stateDir: options.recovery?.target.stateDir ?? resolveInstallationTarget().stateDir,
          })}`,
        },
      ];
    }
  }
  // Standalone Doctor loads dotenv; recovery carries selectors captured before mutation.
  const target = options.recovery?.target ?? resolveInstallationTarget();
  const targetEnv = { ...process.env, ...installationTargetEnv(target) };
  const agentCwd = automatic?.failure.installationRoot ?? options.recovery?.cwd;
  const agentOptions = agentCwd ? { cwd: agentCwd } : {};
  const redaction = { env: targetEnv, stateDir: target.stateDir };
  const pendingUpdate =
    !options.recovery && !options.updateResult
      ? await readPendingTriageUpdateFailure(targetEnv, redaction)
      : undefined;
  const updateFailure = options.recovery
    ? sanitizeTriageUpdateFailure(options.recovery.updateFailure, redaction)
    : options.updateResult
      ? await readTriageUpdateFailure(options.updateResult, redaction)
      : (pendingUpdate ??
        (automatic
          ? sanitizeTriageUpdateFailure(
              { error: `${automatic.failure.phase}: ${automatic.failure.error}` },
              redaction,
            )
          : undefined));
  // Captured interactive recovery must reach the repair agent before fresh checks
  // or exports can block on the broken installation. Unattended runs still collect.
  const bundle: TriageBundle = deferDiagnostics
    ? { kind: "deferred" }
    : await collectTriageBundle(options.noExport === true, redaction);

  // Packaged OpenClaw/Bun hosts cannot interpret npm shim entrypoints. Reuse the
  // active Node runtime or require an installed node.exe before choosing a shim.
  const nodeExecutable = isNodeRuntime(process.execPath)
    ? process.execPath
    : process.platform === "win32"
      ? resolveExecutablePath("node.exe")
      : undefined;
  const externalAgents = TRIAGE_EXTERNAL_AGENTS.flatMap((agent) => {
    const executablePath = resolveExecutablePath(agent === "cursor" ? "cursor-agent" : agent);
    return executablePath
      ? [
          {
            agent,
            program: resolveWindowsSpawnProgramCandidate({
              command: executablePath,
              execPath: nodeExecutable,
            }),
          },
        ]
      : [];
  });
  const handoff = externalAgents.find(({ agent, program }) => {
    const launchable =
      program.resolution !== "unresolved-wrapper" &&
      (program.resolution !== "node-entrypoint" || nodeExecutable !== undefined);
    return launchable && (options.agent === undefined || agent === options.agent);
  });
  const runEmbedded = options.run === true;
  const prompt = renderTriagePrompt({
    findings,
    bundle,
    redaction,
    updateFailure,
    failure: automatic?.failure,
  });
  const canStartAgent = allowAgent && (runEmbedded || handoff !== undefined);
  const now = new Date().toISOString().replace(/[:.]/gu, "-");
  const outputDir = path.join(target.stateDir, "logs", "support");
  let updateResultPath: string | undefined;
  let promptArtifact: Result<string, string>;
  try {
    // Private handoff inputs can be deleted by their caller. Saved commands use a
    // sanitized support export that remains readable after the updater completes.
    const reusableUpdateResultPath = await resolveReusableUpdateResultPath(
      options.updateResult,
      outputDir,
    );
    updateResultPath = updateFailure
      ? await writeTriageUpdateFailure(updateFailure, {
          env: targetEnv,
          ...(reusableUpdateResultPath ? { outputPath: reusableUpdateResultPath } : {}),
        })
      : undefined;
    if (!isCurrent()) {
      return;
    }
    const file = path.join(outputDir, `openclaw-triage-prompt-${now}-${process.pid}.md`);
    await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(file, prompt, { encoding: "utf8", mode: 0o600 });
    promptArtifact = { ok: true, value: file };
  } catch (error) {
    // Both agent routes consume the in-memory prompt. Support artifact failures
    // must not block an interactive repair of the installation's storage access.
    if (!canStartAgent) {
      throw error;
    }
    promptArtifact = { ok: false, error: triageCollectionError(error, redaction) };
  }
  if (!isCurrent()) {
    return;
  }
  const promptPath = promptArtifact.ok ? promptArtifact.value : null;
  const handoffAgent = options.agent;
  // Keep executable manual commands and the complete JSON handoff pinned to the same target.
  const format = (argv: string[], stdinPath?: string | null) =>
    formatInstallationTargetCommand(argv, target, {
      env: targetEnv,
      ...(stdinPath ? { stdinPath } : {}),
    });
  const external = {
    // agy takes its initial prompt in argv, not plain-text stdin. Keep native approvals.
    agy: format([
      "agy",
      "--prompt-interactive",
      promptPath
        ? `Read the debugging prompt at ${promptPath} and follow its repair and verification instructions.`
        : prompt,
    ]),
    claude: format(["claude", "-p", ...(promptPath ? [] : [prompt])], promptPath),
    codex: format(
      ["codex", "exec", "--skip-git-repo-check", promptPath ? "-" : prompt],
      promptPath,
    ),
    cursor: format(["cursor-agent", "--print", ...(promptPath ? [] : [prompt])], promptPath),
    grok: format(["grok", ...(promptPath ? ["--prompt-file", promptPath] : ["--single", prompt])]),
    kimi: format([
      "kimi",
      "--prompt",
      promptPath
        ? `Read the debugging prompt at ${promptPath} and follow its repair and verification instructions.`
        : prompt,
    ]),
    muse: format(["muse", "exec", ...(promptPath ? ["--prompt-file", promptPath] : [prompt])]),
    opencode: format(["opencode", "run", ...(promptPath ? [] : [prompt])], promptPath),
    pi: format(["pi", "--print", ...(promptPath ? [] : [prompt])], promptPath),
    qwen: format(["qwen", ...(promptPath ? [] : [prompt])], promptPath),
  };
  const failureArgs = updateResultPath ? ["--update-result", updateResultPath] : [];
  const handoffCommands = {
    external,
    embedded: format(["openclaw", "triage", "--run", ...failureArgs]),
    retry: format([
      "openclaw",
      "triage",
      ...(handoffAgent ? ["--agent", handoffAgent] : []),
      ...failureArgs,
    ]),
  };
  const suggestedCommands = [
    ...TRIAGE_EXTERNAL_AGENTS.map((agent) => handoffCommands.external[agent]),
    handoffCommands.embedded,
  ];
  const findingCounts: Record<HealthFindingSeverity, number> = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) {
    findingCounts[finding.severity] += 1;
  }
  const report = {
    promptPath,
    bundlePath: bundle.kind === "available" ? bundle.path : null,
    bundleError: bundle.kind === "unavailable" ? bundle.reason : null,
    findings: findingCounts,
    detectedAgents: externalAgents.map(({ agent }) => agent),
    suggestedCommands,
  };
  if (options.json === true) {
    writeRuntimeJson(runtime, report);
    return;
  }

  const manualAgent =
    handoff ?? externalAgents.find(({ agent }) => !options.agent || agent === options.agent);
  const needsConfirmation =
    interactive &&
    options.nonInteractive !== true &&
    canStartAgent &&
    options.recovery !== undefined;
  const agentLabel = runEmbedded
    ? "the embedded OpenClaw agent using your configured model"
    : handoff?.agent;
  if (needsConfirmation) {
    runtime.log(`Agent: ${agentLabel}. This will use your own account/tokens.`);
  }
  if (promptArtifact.ok) {
    runtime.log(`Debugging prompt: ${promptArtifact.value}`);
  } else {
    runtime.error(`Debugging prompt could not be saved: ${promptArtifact.error}`);
  }
  if (bundle.kind === "available") {
    runtime.log(`Sanitized diagnostics: ${bundle.path}`);
  } else if (bundle.kind === "unavailable") {
    runtime.log(`Diagnostics export unavailable: ${bundle.reason}`);
  }
  if (!runEmbedded && manualAgent?.agent === "kimi") {
    runtime.log(
      "Kimi Code runs one prompt with its native automatic permission policy (no approval prompts).",
    );
  }
  const declined =
    needsConfirmation &&
    agentLabel !== undefined &&
    !(await confirmAutomaticUpdateTriage(runtime, agentLabel, options.recovery?.signal));
  if (!isCurrent()) {
    return;
  }
  if (declined || !allowAgent || runEmbedded || !handoff) {
    const useEmbeddedCommand =
      runEmbedded || (!allowAgent && updateResultPath !== undefined && !options.agent);
    if (declined || !allowAgent) {
      runtime.log("No repair agent was started.");
    }
    if (!useEmbeddedCommand && !manualAgent) {
      const agentName = options.agent === "cursor" ? "Cursor Agent (cursor-agent)" : options.agent;
      runtime.log(
        `No ${agentName ?? "supported coding-agent"} CLI executable was found on this process's PATH.`,
      );
      runtime.log(
        `If already installed, add its executable to this shell's PATH; otherwise install ${agentName ?? "a supported coding-agent"} CLI, then run triage again.`,
      );
      if (promptArtifact.ok) {
        runtime.log("You can also open the saved debugging prompt in an agent you already use.");
      }
    }
    const command = useEmbeddedCommand
      ? handoffCommands.embedded
      : manualAgent
        ? handoffCommands.external[manualAgent.agent]
        : handoffCommands.retry;
    runtime.log(
      runEmbedded && !declined && allowAgent
        ? "Manual recovery command:"
        : `Next step${!useEmbeddedCommand && manualAgent ? ` (${manualAgent.agent} detected)` : ""}:`,
    );
    runtime.log(`  ${command}`);
    if (declined) {
      return;
    }
    if (!allowAgent && !runEmbedded) {
      return;
    }
  }
  if (!runEmbedded) {
    if (!handoff) {
      if (options.agent) {
        runtime.error(`${options.agent} is not found or unavailable for direct launch on PATH.`);
        exitCliAfterOutput(runtime, 1);
      }
      runtime.log("No coding agent can be launched directly; follow the next step above.");
      return;
    }
    let claudeSafeMode = false;
    if (handoff.agent === "claude") {
      const { runUtf8CommandWithTimeout } = await import("../process/exec.js");
      try {
        const help = await runUtf8CommandWithTimeout(
          [handoff.program.command, ...handoff.program.leadingArgv, "--help"],
          {
            env: targetEnv,
            signal: options.recovery?.signal,
            ...agentOptions,
            timeoutMs: 10_000,
            killProcessTree: true,
            outputCapture: "tail",
            maxOutputBytes: 64 * 1024,
          },
        );
        claudeSafeMode =
          help.termination === "exit" &&
          help.code === 0 &&
          `${help.stdout}\n${help.stderr}`.includes("--safe-mode");
      } catch (error) {
        runtime.error(
          `Failed to check Claude safe-mode support: ${triageCollectionError(error, redaction)}`,
        );
        runtime.log(`Run manually: ${handoffCommands.external.claude}`);
        exitCliAfterOutput(runtime, 1);
      }
      if (!isCurrent()) {
        return;
      }
      if (!claudeSafeMode) {
        runtime.log(
          "Claude --safe-mode unavailable; running claude -p with normal customization settings.",
        );
      }
    }
    runtime.log(`Starting ${handoff.agent}; use --agent <name> to select another coding agent.`);
    const args =
      handoff.agent === "claude"
        ? [claudeSafeMode ? "--safe-mode" : "-p", prompt]
        : handoff.agent === "qwen" || handoff.agent === "agy"
          ? ["--prompt-interactive", prompt]
          : handoff.agent === "opencode" || handoff.agent === "kimi"
            ? ["--prompt", prompt]
            : [prompt];
    // Artifact I/O can outlive the admitted update attempt. Recheck its exact
    // owner immediately before handing control to a local coding agent.
    if (!isCurrent()) {
      return;
    }
    let exitCode: number;
    try {
      exitCode = await new Promise<number>((resolve, reject) => {
        const child = spawn(handoff.program.command, [...handoff.program.leadingArgv, ...args], {
          stdio: "inherit",
          env: targetEnv,
          ...agentOptions,
        });
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve(resolveSubprocessExitCode(code, signal)));
      });
    } catch (error) {
      runtime.error(
        `Failed to launch ${handoff.agent}: ${triageCollectionError(error, redaction)}`,
      );
      runtime.log(`Run manually: ${handoffCommands.external[handoff.agent]}`);
      exitCliAfterOutput(runtime, 1);
    }
    if (exitCode !== 0) {
      exitCliAfterOutput(runtime, exitCode);
    }
    return;
  }
  if (!allowAgent) {
    throw new Error(
      "Embedded triage requires an interactive terminal; use a suggested handoff command.",
    );
  }

  const { runUpdateRepairLoop } = await import("../infra/update-repair-agent.js");
  const installRoot = await resolveOpenClawPackageRoot({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
  });
  if (!isCurrent()) {
    return;
  }
  if (!installRoot) {
    throw new Error("Cannot locate the OpenClaw installation; use a suggested handoff command.");
  }
  const failedResult =
    updateFailure && "result" in updateFailure ? updateFailure.result : undefined;
  const result = await runUpdateRepairLoop({
    target: {
      stateDir: target.stateDir,
      configPath: target.configPath,
      workspaceDir: target.defaultWorkspaceDir,
      installRoot,
    },
    context: {
      ...(updateFailure ?? { error: "Operator requested installation triage" }),
      phase: "verifying",
      beforeVersion: failedResult?.before?.version ?? undefined,
      symptoms: findings
        .slice(0, 20)
        .map((finding) =>
          redactSupportString(
            `[${finding.severity}] ${finding.checkId}: ${finding.message}`,
            redaction,
            { maxLength: 200 },
          ),
        ),
    },
    isCurrent,
    onEvent: (event) => {
      if (event.type === "turn-started" && isCurrent()) {
        runtime.log(`Starting repair turn ${event.turn} with ${event.provider}/${event.model}.`);
      }
    },
    validate: async (signal): Promise<UpdateRepairValidation> => {
      try {
        const validateDoctor = async () => {
          const { validateTriageDoctor } = await import("./triage-doctor.js");
          return validateTriageDoctor({ installRoot, env: targetEnv, signal, redaction });
        };
        const { validateTriageUpdateResolution } =
          await import("../infra/update-triage-resolution.js");
        const resolution = await validateTriageUpdateResolution({
          failure: updateFailure,
          implicit: !options.updateResult && !options.recovery,
          installRoot,
          env: targetEnv,
          signal,
          validateDoctor,
        });
        return {
          ...resolution,
          summary: triageCollectionError(resolution.summary, redaction),
          ...(resolution.stopReason
            ? { stopReason: triageCollectionError(resolution.stopReason, redaction) }
            : {}),
        };
      } catch (error) {
        signal.throwIfAborted();
        const summary = `${updateFailure ? "Update resolution checks" : "Doctor checks"} unavailable: ${triageCollectionError(error, redaction)}${updateFailure ? " Next step: run `openclaw update status --json`, then `openclaw update repair`." : ""}`;
        return {
          ok: false,
          // An unavailable oracle must never appear better than known Doctor errors.
          score: Number.MIN_SAFE_INTEGER,
          summary,
          ...(updateFailure ? { stopReason: summary } : {}),
        };
      }
    },
  });
  if (!isCurrent()) {
    return;
  }
  if (result.status === "unavailable") {
    if (result.reason === "exec-denied-by-policy") {
      throw new Error(
        "The operator's policy denies unattended repair (exec-denied-by-policy). Use `openclaw triage` for an external handoff.",
      );
    }
    throw new Error(
      `Embedded agent unavailable: ${result.reason}. Run \`openclaw onboard\` or use a suggested handoff command.`,
    );
  }
  for (const attempt of result.attempts) {
    runtime.log(attempt.summary);
  }
  const verdict =
    result.status === "repaired" && result.attempts.length === 0
      ? "already resolved"
      : result.status;
  runtime.log(`Embedded repair ${verdict}: ${result.finalValidation.summary}`);
  if (result.status !== "repaired") {
    if (result.reason) {
      runtime.error(result.reason);
    }
    const timedOut = result.reason === "per-turn-budget" || result.reason === "wall-clock-budget";
    exitCliAfterOutput(runtime, timedOut ? 2 : 1);
  }
}
