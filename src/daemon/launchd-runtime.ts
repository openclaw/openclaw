import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isStringArray, isStringRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { parseTcpPort, parseTcpPortFromArgs } from "../infra/tcp-port.js";
import {
  hasCommandProcessCleanupError,
  ignoreNonCleanupCommandError,
} from "../process/exec-result.js";
import { sleep } from "../utils.js";
import { GATEWAY_SERVICE_KIND } from "./constants.js";
import { resolveGatewayServiceProbeHosts } from "./gateway-service-probe-hosts.js";
import { parseLaunchctlJob, type LaunchctlPrintInfo } from "./launchctl-job.js";
import {
  execLaunchctl,
  formatLaunchctlResultDetail,
  isLaunchctlNotLoaded,
  launchctlInspectionReason,
  type LaunchctlResult,
} from "./launchd-exec.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import {
  type InspectLaunchdCommand,
  LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS,
  decodeLaunchdPlistMetadata,
  readLaunchAgentCommandFields,
  readLaunchAgentProgramArgumentsFromFile,
  readLaunchdPlistMetadataSync,
  resolveLaunchAgentProgramArguments,
  resolveGeneratedEnvWrapperLayout,
} from "./launchd-plist.js";
import {
  resolveLaunchAgentPlistPath,
  resolveLaunchAgentEnvironmentReadOptions,
} from "./launchd-service-files.js";
import {
  formatSystemLaunchDaemonOwnershipSummary,
  inspectSystemLaunchDaemonOwnership,
} from "./launchd-system.js";
import { mergeGatewayServiceEnv } from "./service-env-merge.js";
import {
  ServiceInspectionError,
  type ServiceInspectionReason,
} from "./service-inspection-error.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";
import type { GatewayServiceRuntime } from "./service-runtime.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceControlArgs,
  GatewayServiceEnv,
  GatewayServiceEnvArgs,
  GatewayServiceInstallArgs,
  GatewayServiceReadOptions,
  GatewayServiceState,
} from "./service-types.js";

/** Operation-local facts; never serialized into a command fingerprint or used as control authority. */
export type LoadedLaunchAgentState = GatewayServiceState & {
  launchAgent?: {
    readonly target: string;
    readonly runs?: number;
    readonly sourcePath: string;
    readonly program: string;
    readonly programArguments: readonly string[];
    readonly workingDirectory?: string;
    readonly environment: Readonly<Record<string, string>>;
  };
};

function parseLoadedLaunchAgentEnvironment(
  block: string,
  entryPattern = /^\t\t([A-Za-z_][A-Za-z0-9_]*) => (.*)\n$/s,
): Map<string, string> {
  const environment = new Map<string, string>();
  // launchctl prints values verbatim, then writes one newline before the next entry or brace.
  for (const entry of block.split(/(?=^\t\t\S+ => )/m).filter(Boolean)) {
    const match = entryPattern.exec(entry);
    if (!match || environment.has(match[1]!)) {
      throw new Error("Loaded LaunchAgent environment is unavailable.");
    }
    environment.set(match[1]!, match[2]!);
  }
  return environment;
}

function withLaunchAgentEnvironmentMetadata(
  environment: Record<string, string>,
  loaded: Readonly<Record<string, string>>,
  label: string,
): Record<string, string> {
  const expected = { ...environment };
  // launchd-current-service recognizes this native label marker. It is not a user override.
  if (!Object.hasOwn(environment, "XPC_SERVICE_NAME") && loaded.XPC_SERVICE_NAME === label) {
    expected.XPC_SERVICE_NAME = label;
  }
  // launchd adds logging metadata even when the plist declares no environment.
  if (!Object.hasOwn(environment, "OSLogRateLimit") && loaded.OSLogRateLimit !== undefined) {
    expected.OSLogRateLimit = loaded.OSLogRateLimit;
  }
  return expected;
}

function launchAgentPrintMatchesEnvironment(
  block: string,
  environment: Record<string, string>,
  label: string,
): boolean {
  const keys = Object.keys(environment);
  // The scanner splits on a non-whitespace key followed by " => ". Only widen
  // the snapshot grammar when every staged key has a boundary it can recognize.
  const comparableKeys = keys.every((key) => key.length > 0 && !/[\s=]/.test(key));
  const observed = parseLoadedLaunchAgentEnvironment(
    block,
    comparableKeys ? /^\t\t([^\s=]+) => (.*)\n$/s : undefined,
  );
  const expected = withLaunchAgentEnvironmentMetadata(
    environment,
    Object.fromEntries(observed),
    label,
  );
  const remaining = new Set(keys);
  let offset = 0;
  // launchctl prints values verbatim. Consume each staged entry whole so a line
  // inside its value cannot introduce another variable at the comparison boundary.
  for (const key of observed.keys()) {
    if (!Object.hasOwn(expected, key)) {
      continue;
    }
    const entry = `\t\t${key} => ${expected[key]}\n`;
    if (block.startsWith(entry, offset)) {
      offset += entry.length;
      remaining.delete(key);
    }
  }
  return offset === block.length && remaining.size === 0;
}

const LAUNCHD_INSPECTION_COMMAND_TIMEOUT_MS = 2_000;
// Job lookup and plist conversion each had one command timeout before sharing a deadline.
const LAUNCHD_RELOAD_INSPECTION_TIMEOUT_MS = 2 * LAUNCHD_INSPECTION_COMMAND_TIMEOUT_MS;

/** kickstart reuses the registered job, including its command and startup policy. */
export function launchAgentNeedsReloadSync(
  env: GatewayServiceEnv,
  timeoutMs = LAUNCHD_RELOAD_INSPECTION_TIMEOUT_MS,
): boolean {
  const label = resolveLaunchAgentLabel(env);
  const target = `${resolveLaunchAgentGuiDomain()}/${label}`;
  const deadline = performance.now() + Math.min(timeoutMs, LAUNCHD_RELOAD_INSPECTION_TIMEOUT_MS);
  const managerEnv = resolveServiceManagerEnv();
  const inspect: InspectLaunchdCommand = (file, args, input) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      return undefined;
    }
    const result = spawnSync(file, args, {
      env: managerEnv,
      input,
      encoding: "utf8",
      timeout: Math.min(remaining, LAUNCHD_INSPECTION_COMMAND_TIMEOUT_MS),
    });
    return result.error || result.status !== 0 ? undefined : result.stdout;
  };
  const loaded = inspect("launchctl", ["print", target]);
  if (loaded === undefined) {
    return false;
  }
  try {
    const job = parseLaunchctlJob(loaded, target);
    const plistPath = resolveLaunchAgentPlistPath(env);
    // A global and a per-user LaunchAgent can share a GUI-domain label.
    if (!matchesLaunchAgentPlistPath(job.fields.get("path"), plistPath, inspect)) {
      return false;
    }
    const definition = readLaunchdPlistMetadataSync(plistPath, inspect);
    if (definition?.Label !== label) {
      return false;
    }
    const { args, workingDirectory, inlineEnvironment } = readLaunchAgentCommandFields(definition);
    // Only a known difference reloads; otherwise kickstart, which needs no readable plist.
    if (
      !args.length ||
      !job.arguments?.length ||
      (definition.Program !== undefined && typeof definition.Program !== "string")
    ) {
      return false;
    }
    const program = definition?.Program ?? args[0];
    const loadedProgram = job.fields.get("program") ?? "";
    if (
      typeof program === "string" &&
      path.isAbsolute(program) &&
      path.isAbsolute(loadedProgram) &&
      program !== loadedProgram
    ) {
      return true;
    }
    if (
      !isDeepStrictEqual(args, job.arguments) ||
      (workingDirectory ?? "/") !== (job.fields.get("working directory") ?? "/")
    ) {
      return true;
    }
    // launchctl exposes only unconditional KeepAlive in the job properties.
    for (const [property, staged] of [
      ["keepalive", definition.KeepAlive ?? definition.OnDemand === false],
      ["runatload", definition.RunAtLoad ?? false],
    ] as const) {
      const registered = job.propertyTokens?.includes(property);
      if (registered !== undefined && typeof staged === "boolean" && staged !== registered) {
        return true;
      }
    }
    return (
      job.environment !== undefined &&
      !launchAgentPrintMatchesEnvironment(job.environment, inlineEnvironment ?? {}, label)
    );
  } catch {
    return false;
  }
}

/** Observe the discovered job's loaded command and runtime without granting lifecycle authority. */
export async function readLoadedLaunchAgentState(
  env: GatewayServiceEnv,
  options: { plistPath?: string; timeoutMs?: number } = {},
): Promise<LoadedLaunchAgentState> {
  const label = resolveLaunchAgentLabel(env);
  const expectedPath = options.plistPath ?? resolveLaunchAgentPlistPath(env);
  // Global LaunchAgents also have system file scope, but still run in the GUI domain.
  const domain =
    path.dirname(expectedPath) === "/Library/LaunchDaemons"
      ? "system"
      : resolveLaunchAgentGuiDomain();
  const target = `${domain}/${label}`;
  const result = await execLaunchctl(["print", target], options.timeoutMs ?? 5_000);
  const empty: GatewayServiceState = {
    installed: false,
    loadState: { status: "not-loaded" },
    running: false,
    env,
    command: null,
    runtime: { status: "stopped" },
  };
  if (isLaunchctlNotLoaded(result)) {
    return empty;
  }
  if (result.code !== 0) {
    throw new Error(`Cannot inspect launchd job ${target}: ${formatLaunchctlResultDetail(result)}`);
  }
  const job = parseLaunchctlJob(result.stdout, target);
  const sourcePath = job.fields.get("path");
  if (!sourcePath || !path.isAbsolute(sourcePath)) {
    throw new Error("Loaded LaunchAgent definition path is unavailable.");
  }
  const program = job.fields.get("program");
  if (!program || !path.isAbsolute(program) || !job.arguments?.length) {
    throw new Error("Loaded LaunchAgent command is unavailable.");
  }
  const args = [program, ...job.arguments.slice(1)];
  const layout = resolveGeneratedEnvWrapperLayout(
    args,
    resolveLaunchAgentEnvironmentReadOptions(env, label),
  );
  const environment = Object.fromEntries(parseLoadedLaunchAgentEnvironment(job.environment ?? ""));
  const command: GatewayServiceCommandConfig = {
    programArguments: layout ? args.slice(layout.commandStartIndex) : args,
    ...(job.fields.get("working directory")
      ? { workingDirectory: job.fields.get("working directory") }
      : {}),
    ...(Object.keys(environment).length ? { environment } : {}),
    sourcePath,
  };
  const parsed = job.runtime;
  const running = parsed.state === "running" || (parsed.pid !== undefined && parsed.pid > 1);
  return {
    installed: true,
    loadState: { status: "loaded" },
    running,
    env: mergeGatewayServiceEnv(env, command),
    command,
    runtime: { ...parsed, status: running ? "running" : "stopped" },
    launchAgent: {
      target,
      runs: job.runs,
      sourcePath,
      program,
      programArguments: job.arguments,
      workingDirectory: command.workingDirectory,
      environment,
    },
  };
}

/** A selected package no-restart exemption still requires its current, unchanged definition. */
export async function readCorrespondingLaunchAgentCommand(
  env: GatewayServiceEnv,
  observation: NonNullable<LoadedLaunchAgentState["launchAgent"]>,
  timeoutMs: number,
): Promise<GatewayServiceCommandConfig | null> {
  const label = resolveLaunchAgentLabel(env);
  const plistPath = resolveLaunchAgentPlistPath(env);
  if (
    observation.target !== `${resolveLaunchAgentGuiDomain()}/${label}` ||
    path.resolve(observation.sourcePath) !== path.resolve(plistPath)
  ) {
    return null;
  }
  const plist = await decodeLaunchdPlistMetadata(await fs.readFile(plistPath), timeoutMs);
  const args = plist?.ProgramArguments;
  const environment = plist?.EnvironmentVariables ?? {};
  if (
    !isStringArray(args) ||
    !isStringRecord(environment) ||
    (plist?.Program ?? args[0]) !== observation.program
  ) {
    return null;
  }
  if (
    !isDeepStrictEqual(args, observation.programArguments) ||
    (plist?.WorkingDirectory || undefined) !== observation.workingDirectory ||
    !isDeepStrictEqual(
      withLaunchAgentEnvironmentMetadata(environment, observation.environment, label),
      observation.environment,
    )
  ) {
    return null;
  }
  return resolveLaunchAgentProgramArguments(plist, plistPath, {
    ...resolveLaunchAgentEnvironmentReadOptions(env, label),
    requireEffective: true,
    timeoutMs,
  });
}

export async function readCorrespondingLaunchAgentCommandForProbe(params: {
  env: GatewayServiceEnv;
  label: string;
  probe: Extract<LaunchAgentProbeResult, { state: "running" }>;
  timeoutMs?: number;
}): Promise<GatewayServiceCommandConfig | null> {
  const { env, label, probe, timeoutMs = 5_000 } = params;
  const plistPath =
    probe.sourcePath && path.isAbsolute(probe.sourcePath)
      ? probe.sourcePath
      : resolveLaunchAgentPlistPath(env);
  let rawPlist: Buffer;
  try {
    rawPlist = await fs.readFile(plistPath);
  } catch {
    return null;
  }
  const plist = await decodeLaunchdPlistMetadata(rawPlist, timeoutMs).catch(() => null);
  if (!plist) {
    return null;
  }
  const args = plist.ProgramArguments;
  const environment = plist.EnvironmentVariables ?? {};
  if (
    probe.programArguments?.length &&
    isStringArray(args) &&
    !isDeepStrictEqual(args, probe.programArguments)
  ) {
    return null;
  }
  if (
    probe.workingDirectory !== undefined &&
    (plist.WorkingDirectory || undefined) !== probe.workingDirectory
  ) {
    return null;
  }
  if (
    probe.environment &&
    isStringRecord(environment) &&
    !isDeepStrictEqual(
      withLaunchAgentEnvironmentMetadata(environment, probe.environment, label),
      probe.environment,
    )
  ) {
    return null;
  }
  return resolveLaunchAgentProgramArguments(plist, plistPath, {
    ...resolveLaunchAgentEnvironmentReadOptions(env, label),
    generatedEnvironmentLabel: label,
    timeoutMs,
  });
}

export async function readLaunchAgentProgramArguments(
  env: GatewayServiceEnv,
  options?: GatewayServiceReadOptions,
): Promise<GatewayServiceCommandConfig | null> {
  const label = resolveLaunchAgentLabel(env);
  const command = await readLaunchAgentProgramArgumentsFromFile(resolveLaunchAgentPlistPath(env), {
    ...resolveLaunchAgentEnvironmentReadOptions(env, label),
    ...options,
  });
  if (!command && options?.requireEffective && !options.allowMissingDefinition) {
    // A removed plist can leave its job registered; only launchd can prove absence.
    const timeoutMs =
      options.timeoutMs && options.timeoutMs > 0 ? Math.min(options.timeoutMs, 5_000) : 5_000;
    const [probe, system] = await Promise.all([
      probeLaunchAgentState(`${resolveLaunchAgentGuiDomain()}/${label}`, timeoutMs).catch(
        ignoreNonCleanupCommandError,
      ),
      inspectSystemLaunchDaemonOwnership(label, { timeoutMs, scanInstalledPlists: false }),
    ]);
    if (probe?.state !== "not-loaded") {
      const reason =
        system.status === "loaded" || system.status === "installed"
          ? "launchd-system-owned"
          : ((system.status === "unverifiable" ? system.reason : undefined) ??
            (probe?.state === "unknown" ? probe.inspectionReason : undefined));
      if (reason) {
        throw new ServiceInspectionError(reason);
      }
      throw new Error("Effective LaunchAgent service command could not be inspected.");
    }
  }
  return command;
}

// launchd reserves the label until the outgoing job actually exits, and it
// SIGKILLs that job once ExitTimeOut elapses. Bound the bootstrap retry by that
// same deadline plus slack so a drain-on-SIGTERM gateway cannot outlast it.
const LAUNCH_AGENT_BOOTSTRAP_TEARDOWN_TIMEOUT_MS = (LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS + 10) * 1_000;
const LAUNCH_AGENT_BOOTSTRAP_TEARDOWN_POLL_MS = 500;
export async function resolveLaunchAgentGatewayContext(env: GatewayServiceEnv): Promise<{
  env: GatewayServiceEnv;
  port: number | null;
  probeHosts: readonly string[];
}> {
  const serviceKind = env.OPENCLAW_SERVICE_KIND?.trim();
  if (serviceKind && serviceKind !== GATEWAY_SERVICE_KIND) {
    return { env, port: null, probeHosts: [] };
  }
  const command = await readLaunchAgentProgramArguments(env).catch(ignoreNonCleanupCommandError);
  return {
    env: mergeGatewayServiceEnv(env, command),
    port:
      parseTcpPortFromArgs(command?.programArguments) ??
      parseTcpPort(command?.environment?.OPENCLAW_GATEWAY_PORT ?? "") ??
      parseTcpPort(env.OPENCLAW_GATEWAY_PORT ?? ""),
    probeHosts: await resolveGatewayServiceProbeHosts({ env, command }),
  };
}

export function resolveLaunchAgentGuiDomain(): string {
  if (typeof process.getuid !== "function") {
    return "gui/501";
  }
  return `gui/${process.getuid()}`;
}

export function formatLaunchAgentGuiSessionError(params: {
  detail: string;
  domain: string;
  actionHint: string;
}): string {
  return [
    `launchctl bootstrap failed: ${params.detail}`,
    `LaunchAgent ${params.actionHint} requires a logged-in macOS GUI session for this user (${params.domain}).`,
    "This usually means you are running from SSH/headless context or as the wrong user (including sudo).",
    `Fix: sign in to the macOS desktop as the target user and rerun \`${params.actionHint}\`.`,
    "For headless VM setups, enable auto-login for the target user so macOS creates the GUI session after boot.",
    "Headless deployments should use a dedicated logged-in user session or a custom LaunchDaemon (not shipped): https://docs.openclaw.ai/gateway",
  ].join("\n");
}

type LaunchAgentReplacement = {
  previousArguments: readonly string[];
  previousRuns?: number;
  install: Pick<GatewayServiceInstallArgs, "env" | "programArguments" | "workingDirectory">;
};

/** A concurrent launchd handoff can register the newly published command first. */
async function isRegisteredLaunchAgentReplacement(
  { install, previousArguments, previousRuns }: LaunchAgentReplacement,
  serviceTarget: string,
  timeoutMs: number,
): Promise<boolean> {
  const until = performance.now() + timeoutMs;
  const { launchAgent, runtime } = await readLoadedLaunchAgentState(install.env, { timeoutMs });
  const remaining = Math.ceil(until - performance.now());
  if (remaining <= 0 || launchAgent?.target !== serviceTarget) {
    return false;
  }
  const running = runtime?.state === "running" && (runtime.pid ?? 0) > 1;
  const idle =
    (runtime?.state === "not running" || runtime?.state === "waiting") &&
    !runtime.pid &&
    launchAgent.runs === 0;
  if (!running && !idle) {
    return false;
  }
  // A registration's launch count cannot decrease. A reset identifies a new
  // registration even when it uses the same command or is waiting for a kickstart.
  const reset =
    previousRuns !== undefined && launchAgent.runs !== undefined && launchAgent.runs < previousRuns;
  if (!reset && isDeepStrictEqual(launchAgent.programArguments, previousArguments)) {
    return false;
  }
  const current = await readCorrespondingLaunchAgentCommand(install.env, launchAgent, remaining);
  return (
    current !== null &&
    isDeepStrictEqual(current.programArguments, install.programArguments) &&
    current.workingDirectory === install.workingDirectory
  );
}

export async function bootstrapLaunchAgentOrThrow(params: {
  domain: string;
  serviceTarget: string;
  plistPath: string;
  actionHint: string;
  onBootstrapAttempted?: () => void;
  onMutation?: (mode: "enable" | "bootstrap") => void;
  skipEnable?: boolean;
  preserveAutoStart?: boolean;
  preservedEnabled?: boolean;
  assertCurrent?: () => void;
  deadline?: GatewayServiceControlArgs["deadline"];
  // Opt-in for callers that just issued `bootout` on this label. Only those can
  // race a pending teardown, so start/install/recovery paths keep failing fast
  // on an unrelated EIO instead of waiting out the teardown deadline.
  retryPendingTeardown?: boolean;
  replacement?: LaunchAgentReplacement;
}): Promise<"bootstrapped" | "already-loaded"> {
  if (params.preserveAutoStart) {
    params.assertCurrent?.();
    const label = params.serviceTarget.slice(params.domain.length + 1);
    let enabled = params.preservedEnabled;
    if (enabled === undefined) {
      const state = await execLaunchctl(["print-disabled", params.domain], params.deadline);
      if (state.code !== 0) {
        throw new Error(`launchctl print-disabled failed: ${formatLaunchctlResultDetail(state)}`);
      }
      enabled = parseLaunchAgentEnabled(state.stdout || state.stderr || "", label);
    }
    params.assertCurrent?.();
    if (!enabled) {
      const enable = await execLaunchctl(["enable", params.serviceTarget], params.deadline);
      if (enable.code !== 0) {
        throw new Error(`launchctl enable failed: ${formatLaunchctlResultDetail(enable)}`);
      }
    }
    const [boot] = await Promise.allSettled([
      bootstrapLaunchAgentOrThrow({ ...params, preserveAutoStart: false, skipEnable: true }),
    ]);
    if (boot.status === "rejected" && hasCommandProcessCleanupError(boot.reason)) {
      throw boot.reason;
    }
    const failures: unknown[] = boot.status === "rejected" ? [boot.reason] : [];
    if (!enabled) {
      try {
        params.assertCurrent?.();
        const disable = await execLaunchctl(["disable", params.serviceTarget], params.deadline);
        if (disable.code !== 0) {
          throw new Error(
            `LaunchAgent disabled policy could not be restored: ${formatLaunchctlResultDetail(disable)}`,
          );
        }
      } catch (error) {
        failures.push(error);
      }
    }
    throwCollectedErrors(failures, "LaunchAgent bootstrap and disabled-policy restoration failed.");
    if (boot.status === "rejected") {
      throw boot.reason;
    }
    return boot.value;
  }

  // `disable` state survives bootout and plist rewrites; explicit start/repair
  // paths must clear it before asking launchd to load the job again.
  if (!params.skipEnable) {
    params.assertCurrent?.();
    const enable = await execLaunchctl(["enable", params.serviceTarget], params.deadline);
    if (enable.code === 0) {
      params.onMutation?.("enable");
    }
  }
  const teardownDeadline = performance.now() + LAUNCH_AGENT_BOOTSTRAP_TEARDOWN_TIMEOUT_MS;
  let onFirstAttempt = params.onBootstrapAttempted;
  for (;;) {
    params.assertCurrent?.();
    onFirstAttempt?.();
    onFirstAttempt = undefined;
    const boot = await execLaunchctl(
      ["bootstrap", params.domain, params.plistPath],
      params.deadline,
    );
    if (boot.code === 0) {
      params.onMutation?.("bootstrap");
      return "bootstrapped";
    }
    const detail = (boot.stderr || boot.stdout).trim();
    if (isUnsupportedGuiDomain(detail)) {
      throw new Error(
        formatLaunchAgentGuiSessionError({
          detail,
          domain: params.domain,
          actionHint: params.actionHint,
        }),
        { cause: boot },
      );
    }
    if (boot.termination === "exit" && isLaunchctlOperationAlreadyInProgress(detail)) {
      const state = await probeLaunchAgentState(
        params.serviceTarget,
        params.deadline?.remainingMs(),
      );
      if (state.state === "running" || state.state === "stopped") {
        params.onMutation?.("bootstrap");
        return "already-loaded";
      }
    }
    const remainingMs = teardownDeadline - performance.now();
    const retryTeardown =
      remainingMs > 0 && params.retryPendingTeardown && isLaunchctlBootstrapPendingTeardown(boot);
    // Duplicate registration also returns EIO. The retiring job can still be visible
    // during bootout, so verify that this registration is the replacement.
    if (
      params.replacement &&
      remainingMs > 0 &&
      (retryTeardown || isLaunchctlAlreadyLoaded(boot)) &&
      (await isRegisteredLaunchAgentReplacement(
        params.replacement,
        params.serviceTarget,
        Math.min(
          remainingMs,
          params.deadline?.remainingMs() ?? Infinity,
          LAUNCHD_RELOAD_INSPECTION_TIMEOUT_MS,
        ),
      ).catch(ignoreNonCleanupCommandError))
    ) {
      params.deadline?.signal.throwIfAborted();
      return "already-loaded";
    }
    if (!retryTeardown) {
      throw new Error(`launchctl bootstrap failed: ${detail}`, { cause: boot });
    }
    await sleep(
      Math.min(
        LAUNCH_AGENT_BOOTSTRAP_TEARDOWN_POLL_MS,
        remainingMs,
        params.deadline?.remainingMs() ?? Infinity,
      ),
      params.deadline?.signal,
    );
  }
}

export function parseLaunchAgentEnabled(output: string, label: string): boolean {
  const labelPrefix = `"${label}"`;
  for (const line of output.split("\n")) {
    const entry = line.trim();
    if (!entry.startsWith(labelPrefix)) {
      continue;
    }
    const state = entry.slice(labelPrefix.length).trim();
    if (state === "=> enabled" || state === "=> false") {
      return true;
    }
    if (state === "=> disabled" || state === "=> true") {
      return false;
    }
    throw new Error(`launchctl print-disabled returned an unrecognized state for ${label}`);
  }
  // No persisted override means launchd uses the plist's normal enabled state.
  return true;
}

export async function isLaunchAgentEnabled(args: GatewayServiceEnvArgs): Promise<boolean> {
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(args.env);
  const res = await execLaunchctl(["print-disabled", domain], args.timeoutMs);
  if (res.code !== 0) {
    throw new Error(`launchctl print-disabled failed: ${formatLaunchctlResultDetail(res)}`);
  }
  return parseLaunchAgentEnabled(res.stdout || res.stderr || "", label);
}

export async function isLaunchAgentLoaded(args: GatewayServiceEnvArgs): Promise<boolean> {
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(args.env);
  const probe = await probeLaunchAgentState(`${domain}/${label}`, args.timeoutMs);
  if (probe.state === "running" || probe.state === "stopped") {
    return true;
  }
  if (probe.state === "not-loaded") {
    return false;
  }
  if (probe.inspectionReason) {
    throw new ServiceInspectionError(probe.inspectionReason);
  }
  throw new Error(`launchctl print failed: ${probe.detail ?? "unknown error"}`);
}

export async function launchAgentPlistExists(env: GatewayServiceEnv): Promise<boolean> {
  try {
    const plistPath = resolveLaunchAgentPlistPath(env);
    await fs.access(plistPath);
    return true;
  } catch {
    return false;
  }
}

/** A removed plist can leave its job registered, and a system LaunchDaemon can own the label. */
export async function hasInstalledLaunchAgentDefinition(
  args: GatewayServiceEnvArgs,
): Promise<boolean> {
  const env = args.env ?? process.env;
  if ((await launchAgentPlistExists(env)) || (await isLaunchAgentLoaded(args))) {
    return true;
  }
  const system = await inspectSystemLaunchDaemonOwnership(resolveLaunchAgentLabel(env), {
    timeoutMs: args.timeoutMs,
  });
  if (system.status === "unverifiable") {
    throw new ServiceInspectionError(system.reason);
  }
  return system.status !== "absent";
}

export async function readLaunchAgentRuntime(
  env: Record<string, string | undefined>,
  opts?: Pick<GatewayServiceReadOptions, "timeoutMs" | "requireLoaded">,
): Promise<GatewayServiceRuntime> {
  const domain = resolveLaunchAgentGuiDomain();
  const label = resolveLaunchAgentLabel(env);
  const [probe, systemOwnership] = await Promise.all([
    probeLaunchAgentState(`${domain}/${label}`, opts?.timeoutMs),
    inspectSystemLaunchDaemonOwnership(label, { ...opts, scanInstalledPlists: false }),
  ]);
  if (systemOwnership.status !== "absent") {
    return {
      status: "unknown",
      detail: formatSystemLaunchDaemonOwnershipSummary(systemOwnership),
      inspectionReason:
        systemOwnership.status === "unverifiable" ? systemOwnership.reason : "launchd-system-owned",
      systemLaunchDaemon: {
        status: systemOwnership.status,
        serviceTarget: systemOwnership.serviceTarget,
        ...(systemOwnership.status === "installed" ? { plistPath: systemOwnership.plistPath } : {}),
      },
    };
  }
  const plistExists = await launchAgentPlistExists(env);
  if (probe.state === "not-loaded") {
    return plistExists ? { status: "stopped" } : { status: "unknown", missingUnit: true };
  }
  if (probe.state === "unknown") {
    const missingGuiSession = plistExists && isUnsupportedGuiDomain(probe.detail ?? "");
    return {
      status: "unknown",
      detail: probe.detail,
      inspectionReason: probe.inspectionReason,
      ...(missingGuiSession ? { missingGuiSession: true } : {}),
    };
  }
  const parsed = probe.runtime;
  return {
    status: probe.state,
    state: parsed.state,
    ...(opts?.requireLoaded && probe.state === "stopped" && probe.idle ? { subState: "idle" } : {}),
    pid: parsed.pid,
    lastExitStatus: parsed.lastExitStatus,
    lastExitReason: parsed.lastExitReason,
    cachedLabel: !plistExists,
  };
}

export function isLaunchctlAlreadyLoaded(res: LaunchctlResult): boolean {
  const detail = normalizeLowercaseStringOrEmpty(res.stderr || res.stdout);
  return (
    res.termination === "exit" && (res.code === 130 || detail.includes("already exists in domain"))
  );
}

export function isUnsupportedGuiDomain(detail: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(detail);
  return (
    normalized.includes("domain does not support specified action") ||
    normalized.includes("could not find domain for user gui") ||
    normalized.includes("bootstrap failed: 125")
  );
}

function isLaunchctlOperationAlreadyInProgress(detail: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(detail);
  return (
    normalized.includes("operation already in progress") ||
    normalized.includes("bootstrap failed: 37")
  );
}

function isLaunchctlBootstrapPendingTeardown(res: LaunchctlResult): boolean {
  // `bootout` returns once launchd accepts the request, not once the job is gone,
  // so bootstrapping the same label mid-teardown answers EIO. The plist is valid
  // here, so this is a timing conflict to retry rather than a real I/O fault.
  //
  // launchd answers the same EIO for a label that is simply still registered
  // ("already exists in domain"). That job is not tearing down, so waiting for a
  // teardown that never comes only delays the failure.
  if (res.termination !== "exit" || isLaunchctlAlreadyLoaded(res)) {
    return false;
  }
  const normalized = normalizeLowercaseStringOrEmpty(res.stderr || res.stdout);
  return normalized.includes("bootstrap failed: 5") || normalized.includes("input/output error");
}
export type LaunchAgentProbeResult =
  | {
      state: "running";
      runtime: LaunchctlPrintInfo;
      runs?: number;
      programArguments?: readonly string[];
      workingDirectory?: string;
      sourcePath?: string;
      environment?: Readonly<Record<string, string>>;
    }
  | {
      state: "stopped";
      idle?: true;
      runtime: LaunchctlPrintInfo;
      runs?: number;
      programArguments?: readonly string[];
      workingDirectory?: string;
      sourcePath?: string;
      environment?: Readonly<Record<string, string>>;
    }
  | { state: "not-loaded" }
  | { state: "unknown"; detail?: string; inspectionReason?: ServiceInspectionReason };

export async function probeLaunchAgentState(
  serviceTarget: string,
  timeoutMs?: number,
): Promise<LaunchAgentProbeResult> {
  // `launchctl print` output is not a stable API. Keep expected absence and
  // unexpected failures distinct so every caller applies one classification.
  const probe = await execLaunchctl(["print", serviceTarget], timeoutMs);
  if (probe.code !== 0) {
    if (isLaunchctlNotLoaded(probe)) {
      return { state: "not-loaded" };
    }
    return {
      state: "unknown",
      detail: formatLaunchctlResultDetail(probe) || undefined,
      inspectionReason: launchctlInspectionReason(probe, serviceTarget),
    };
  }
  try {
    const {
      runtime,
      runs,
      arguments: programArguments,
      environment: environmentBlock,
      fields,
      propertyTokens,
    } = parseLaunchctlJob(probe.stdout || probe.stderr || "", serviceTarget);
    const sourcePath = fields.get("path");
    const workingDirectory = fields.get("working directory");
    let environment: Readonly<Record<string, string>> | undefined;
    if (environmentBlock) {
      try {
        const parsedEnvironment = Object.fromEntries(
          parseLoadedLaunchAgentEnvironment(environmentBlock),
        );
        if (Object.keys(parsedEnvironment).length > 0) {
          environment = parsedEnvironment;
        }
      } catch {
        environment = undefined;
      }
    }
    const running =
      normalizeLowercaseStringOrEmpty(runtime.state) === "running" ||
      (typeof runtime.pid === "number" && runtime.pid > 1);
    const idle =
      runtime.state === "not running" &&
      !fields.has("pid") &&
      propertyTokens?.includes("keepalive") === false &&
      !["semaphores", "event triggers", "run interval", "sockets", "endpoints"].some((key) =>
        fields.has(key),
      );
    return {
      state: running ? "running" : "stopped",
      ...(idle ? { idle: true as const } : {}),
      runtime,
      runs,
      ...(programArguments?.length ? { programArguments } : {}),
      ...(workingDirectory ? { workingDirectory } : {}),
      ...(sourcePath ? { sourcePath } : {}),
      ...(environment ? { environment } : {}),
    };
  } catch (error) {
    return { state: "unknown", detail: formatErrorMessage(error) };
  }
}

function matchesLaunchAgentPlistPath(
  registered: string | undefined,
  expected: string,
  inspect: InspectLaunchdCommand,
): boolean {
  if (registered === expected) {
    return true;
  }
  if (!registered || !path.isAbsolute(registered)) {
    return false;
  }
  // A case or symlink alias can name the same user directory and file. Keep the
  // lookup bounded, including when the home directory lives on a network volume.
  const stat = inspect("/usr/bin/stat", [
    "-L",
    "-f",
    "%d:%i",
    path.dirname(registered),
    path.dirname(expected),
    registered,
    expected,
  ]);
  if (stat === undefined) {
    return false;
  }
  const [registeredDir, expectedDir, registeredFile, expectedFile] = stat.trimEnd().split("\n");
  return Boolean(
    registeredDir &&
    registeredDir === expectedDir &&
    registeredFile &&
    registeredFile === expectedFile,
  );
}
