import { spawn, type SpawnOptions } from "node:child_process";
import {
  ensureManagedCrabboxBinary,
  resolveCrabboxBinary,
} from "@openclaw/crabbox-provider/cli-runtime-api.js";
import {
  isRecord,
  normalizeOptionalString as trimToValue,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { shellEscapeBackslash as shellQuote } from "openclaw/plugin-sdk/string-normalization-runtime";
import { isTruthyOptIn } from "../mantis-options.runtime.js";

const SOURCE_BUILD_MIN_MEMORY_MIB = 16 * 1024;

export type MantisCrabboxLeaseOptions = {
  idleTimeout?: string;
  keepLease?: boolean;
  leaseId?: string;
  machineClass?: string;
  provider?: string;
  ttl?: string;
};

function resolveMantisCrabboxLeaseOptions(
  opts: MantisCrabboxLeaseOptions,
  env: NodeJS.ProcessEnv,
  defaults: { idleTimeout?: string; keepLease?: boolean; machineClass?: string; ttl?: string } = {},
) {
  return {
    provider:
      trimToValue(opts.provider) ?? trimToValue(env.OPENCLAW_MANTIS_CRABBOX_PROVIDER) ?? "hetzner",
    machineClass:
      trimToValue(opts.machineClass) ??
      trimToValue(env.OPENCLAW_MANTIS_CRABBOX_CLASS) ??
      defaults.machineClass ??
      "beast",
    idleTimeout:
      trimToValue(opts.idleTimeout) ??
      trimToValue(env.OPENCLAW_MANTIS_CRABBOX_IDLE_TIMEOUT) ??
      defaults.idleTimeout ??
      "60m",
    ttl:
      trimToValue(opts.ttl) ??
      trimToValue(env.OPENCLAW_MANTIS_CRABBOX_TTL) ??
      defaults.ttl ??
      "120m",
    leaseId: trimToValue(opts.leaseId) ?? trimToValue(env.OPENCLAW_MANTIS_CRABBOX_LEASE_ID),
    keepLease: opts.keepLease ?? (defaults.keepLease || isTruthyOptIn(env.OPENCLAW_MANTIS_KEEP_VM)),
  };
}

type CommandResult = {
  stderr: string;
  stdout: string;
};

// Keep private command output out of Error serialization and routine Mantis reports.
const commandRecoveryLeases = new WeakMap<Error, string[]>();

export type CommandRunner = typeof defaultCommandRunner;

export type CrabboxInspect = {
  host?: string;
  id?: string;
  provider?: string;
  ready?: boolean;
  slug?: string;
  sshFallbackPorts?: string[];
  sshHost?: string;
  sshKey?: string;
  sshPort?: string;
  sshUser?: string;
  state?: string;
};

export async function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = { stdout: "", stderr: "" };
    let spawnError: Error | undefined;
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream]?.setEncoding("utf8");
      child[stream]?.on("data", (text: string) => {
        output[stream] += text;
        if (options.stdio === "inherit") {
          process[stream].write(text);
        }
      });
    }
    // Abort emits error before termination. Wait for close so native lease rollback
    // can finish and its final diagnostics are captured; exit 0 cannot erase abort.
    child.on("error", (error) => {
      spawnError ??= error;
    });
    child.on("close", (code, signal) => {
      if (code === 0 && !spawnError) {
        resolve(output);
        return;
      }
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      const error =
        spawnError ??
        new Error(
          `${command} ${args.join(" ")} failed with ${detail}${output.stderr ? `\n${output.stderr.trimEnd()}` : ""}`,
        );
      // These native acquisition markers identify recovery candidates, not ready
      // leases. Inspect the full output so verbose bootstrap cannot erase them.
      const recoveryLeaseCandidates: string[] = [];
      for (const match of output.stderr.matchAll(
        /^(?:leased (cbx_[a-f0-9]{12}) slug=|provisioned lease=(cbx_[a-f0-9]{12}) server=)/gmu,
      )) {
        const id = match[1] ?? match[2];
        if (id && !recoveryLeaseCandidates.includes(id)) {
          recoveryLeaseCandidates.push(id);
          if (recoveryLeaseCandidates.length > 8) {
            recoveryLeaseCandidates.shift();
          }
        }
      }
      commandRecoveryLeases.set(error, recoveryLeaseCandidates);
      reject(error);
    });
  });
}

export async function resolveCrabboxBin(params: {
  env: NodeJS.ProcessEnv;
  explicit?: string;
  repoRoot: string;
}) {
  const candidate = resolveCrabboxBinary({
    cwd: params.repoRoot,
    explicit: trimToValue(params.explicit) ?? trimToValue(params.env.OPENCLAW_MANTIS_CRABBOX_BIN),
    openclawRoot: params.repoRoot,
    pathEnv: params.env.PATH,
  });
  const { binary } = await ensureManagedCrabboxBinary({
    binary: candidate,
    cwd: params.repoRoot,
    env: params.env,
  });
  return binary;
}

function extractLeaseId(output: string) {
  return output.match(/\b(?:cbx_[a-f0-9]+|tbx_[A-Za-z0-9_-]+)\b/u)?.[0];
}

export { shellQuote };

export async function createMantisCrabboxSession(
  opts: MantisCrabboxLeaseOptions & { crabboxBin?: string; commandRunner?: CommandRunner },
  context: { repoRoot: string; env: NodeJS.ProcessEnv },
  defaults?: Parameters<typeof resolveMantisCrabboxLeaseOptions>[2],
) {
  const { env, repoRoot } = context;
  const crabboxBin = await resolveCrabboxBin({ env, explicit: opts.crabboxBin, repoRoot });
  const options = resolveMantisCrabboxLeaseOptions(opts, env, defaults);
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const { provider, keepLease } = options;
  let leaseId = options.leaseId;
  let recoveryLeaseCandidates: string[] = [];
  const createdLease = leaseId === undefined;
  const run = (args: readonly string[], stdio: "inherit" | "pipe" = "pipe") =>
    runner(crabboxBin, args, { cwd: repoRoot, env, stdio });
  const requireLeaseId = () => {
    if (!leaseId) {
      throw new Error("Crabbox lease id is unavailable before acquisition.");
    }
    return leaseId;
  };
  return {
    bin: crabboxBin,
    provider,
    runner,
    get leaseId() {
      return leaseId;
    },
    async acquire(market?: string, hydrateMode?: "source" | "prehydrated") {
      if (leaseId !== undefined) {
        return leaseId;
      }
      const memoryArgs: string[] = [];
      if (hydrateMode === "source" && provider === "aws") {
        const config: unknown = JSON.parse(
          (await run(["config", "show", "--provider", "aws", "--json"])).stdout,
        );
        if (isRecord(config) && config.target === "linux") {
          const capacity = isRecord(config.capacity) ? config.capacity : {};
          if (
            !(
              typeof capacity.minMemoryMiB === "number" &&
              capacity.minMemoryMiB >= SOURCE_BUILD_MIN_MEMORY_MIB
            )
          ) {
            memoryArgs.push("--min-memory-mib", String(SOURCE_BUILD_MIN_MEMORY_MIB));
          }
        }
      }
      const result = await run(
        [
          "warmup",
          "--provider",
          provider,
          "--desktop",
          "--browser",
          "--class",
          options.machineClass,
          ...(market ? ["--market", market] : []),
          ...memoryArgs,
          "--idle-timeout",
          options.idleTimeout,
          "--ttl",
          options.ttl,
        ],
        "inherit",
      ).catch((error: unknown) => {
        recoveryLeaseCandidates =
          error instanceof Error ? (commandRecoveryLeases.get(error) ?? []) : [];
        throw error;
      });
      const acquired = extractLeaseId(`${result.stdout}\n${result.stderr}`);
      if (!acquired) {
        throw new Error("Crabbox warmup did not print a lease id.");
      }
      leaseId = acquired;
      recoveryLeaseCandidates = [];
      return acquired;
    },
    async inspect() {
      const result = await run([
        "inspect",
        "--provider",
        provider,
        "--id",
        requireLeaseId(),
        "--json",
      ]);
      return JSON.parse(result.stdout) as CrabboxInspect;
    },
    runShell(script: string, flags: readonly string[]) {
      return run(
        [
          "run",
          "--provider",
          provider,
          "--id",
          requireLeaseId(),
          "--desktop",
          "--browser",
          ...flags,
          "--shell",
          "--",
          script,
        ],
        "inherit",
      );
    },
    describe(inspected?: CrabboxInspect) {
      return {
        bin: crabboxBin,
        createdLease,
        id: leaseId ?? "unallocated",
        provider,
        ...(recoveryLeaseCandidates.length ? { recoveryLeaseCandidates } : {}),
        ...(inspected ? { slug: inspected.slug, state: inspected.state } : {}),
        vncCommand: leaseId
          ? `${crabboxBin} vnc --provider ${provider} --id ${leaseId} --open`
          : "unallocated",
      };
    },
    async stopIfOwned() {
      if (createdLease && leaseId && !keepLease) {
        await run(["stop", "--provider", provider, leaseId], "inherit");
      }
    },
  };
}

function crabboxSshPortCandidates(inspect: Pick<CrabboxInspect, "sshFallbackPorts" | "sshPort">) {
  const ports = [inspect.sshPort?.trim() || "22", ...(inspect.sshFallbackPorts ?? [])];
  return [...new Set(ports.map((port) => port.trim()).filter(Boolean))] as [string, ...string[]];
}

function isSshConnectionFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /Connection (?:closed|refused|reset|timed out)|Operation timed out|Network is unreachable|No route to host/u.test(
    message,
  );
}

function sshCommandForPort(inspect: CrabboxInspect, sshPort: string) {
  const host = inspect.sshHost || inspect.host;
  const { sshKey, sshUser } = inspect;
  if (!host || !sshKey || !sshUser) {
    throw new Error("Crabbox inspect output is missing SSH copy details.");
  }
  const options = [
    "-p",
    sshPort,
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
  ];
  return {
    probeArgs: ["-i", sshKey, ...options, `${sshUser}@${host}`, "exit 0"],
    value: { host, sshArgs: ["ssh", "-i", shellQuote(sshKey), ...options].join(" "), sshUser },
  };
}

async function sshCommand(params: Parameters<typeof copyCrabboxArtifacts>[0]) {
  const candidates = crabboxSshPortCandidates(params.inspect);
  if (candidates.length === 1) {
    return sshCommandForPort(params.inspect, candidates[0]).value;
  }

  let lastError: unknown;
  // Select the transport before rsync so a copy failure never replays the operation on another port.
  for (const port of candidates) {
    const command = sshCommandForPort(params.inspect, port);
    try {
      await params.runner("ssh", command.probeArgs, {
        cwd: params.cwd,
        env: params.env,
        stdio: "pipe",
      });
      return command.value;
    } catch (error) {
      if (!isSshConnectionFailure(error)) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError;
}

export async function copyCrabboxArtifacts(params: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  exclude?: readonly string[];
  inspect: CrabboxInspect;
  outputDir: string;
  remoteOutputDir: string;
  runner: CommandRunner;
}) {
  const { host, sshArgs, sshUser } = await sshCommand(params);
  const excludeArgs = params.exclude?.flatMap((pattern) => ["--exclude", pattern]) ?? [];
  await params.runner(
    "rsync",
    [
      "-az",
      "-e",
      sshArgs,
      ...excludeArgs,
      `${sshUser}@${host}:${params.remoteOutputDir}/`,
      `${params.outputDir}/`,
    ],
    {
      cwd: params.cwd,
      env: params.env,
      stdio: "pipe",
    },
  );
}

export function renderMantisBrowserDiscoveryScript() {
  return `browser_bin=""
for candidate in "\${BROWSER:-}" "\${CHROME_BIN:-}" google-chrome chromium chromium-browser; do
  if [ -n "$candidate" ] && command -v "$candidate" >/dev/null 2>&1; then
    browser_bin="$(command -v "$candidate")"
    break
  fi
done
if [ -z "$browser_bin" ]; then
  echo "No browser binary found. Checked BROWSER, CHROME_BIN, google-chrome, chromium, chromium-browser." >&2
  exit 127
fi`;
}

export function renderMantisDesktopRecordingScript(fileName: string, durationSeconds: number) {
  return `video_pid=""
if command -v ffmpeg >/dev/null 2>&1; then
  :
else
  sudo apt-get update -y >>"$out/apt.log" 2>&1 || true
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg >>"$out/apt.log" 2>&1 || true
fi
if command -v ffmpeg >/dev/null 2>&1; then
  display_input="$DISPLAY"
  case "$display_input" in
    *.*) ;;
    *) display_input="$display_input.0" ;;
  esac
  ffmpeg -hide_banner -loglevel error -y -f x11grab -framerate 15 -i "$display_input" -t ${durationSeconds} -pix_fmt yuv420p "$out/${fileName}" >"$out/ffmpeg.log" 2>&1 &
  video_pid=$!
else
  echo "ffmpeg missing; video artifact skipped" >"$out/ffmpeg.log"
fi`;
}
