import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { PROCESS_NODE_VERSION_CHECK } from "../../../node-version.mjs";
import { stripLeadingPackageManagerSeparator } from "../../lib/arg-utils.mts";
import { resolveProviderConfig } from "../../lib/cross-os-release-checks/config.ts";
import { parseTcpPort } from "./env-limits.ts";
import { extractLastOpenClawVersionFromLog } from "./filesystem.ts";
import { run, say, die, shellQuote, warn } from "./host-command.ts";
import {
  resolveHostIp,
  resolveHostPort,
  startHostServer,
  startNpmRegistryServer,
} from "./host-server.ts";
import { runSmokeLane } from "./lane-runner.ts";
import {
  packageBuildCommitFromTgz,
  packageVersionFromTgz,
  packOpenClaw,
} from "./package-artifact.ts";
import { ensureValue, parseMode, parseProvider } from "./provider-auth.ts";
import type {
  CommandResult,
  HostServer,
  Mode,
  PackageArtifact,
  Provider,
  ProviderAuth,
  SnapshotInfo,
} from "./types.ts";

interface SmokeHostOptions {
  hostIp?: string;
  hostPort: number;
  hostPortExplicit: boolean;
}

interface SmokeRunOptions {
  installVersion?: string;
  json: boolean;
  keepServer: boolean;
  mode: Mode;
  npmRegistry?: string;
  provider: Provider;
  snapshotHint: string;
  targetPackageSpec?: string;
}

export interface SmokeCliOptions extends SmokeHostOptions, SmokeRunOptions {
  apiKeyEnv?: string;
  installUrl: string;
  latestVersion?: string;
  modelId?: string;
  vmName: string;
}

export const smokeDefaultOptions = {
  hostIp: undefined,
  hostPortExplicit: false,
  installVersion: "",
  json: false,
  keepServer: false,
  latestVersion: "",
  mode: "both",
  modelId: undefined,
  npmRegistry: undefined,
  provider: "openai",
  targetPackageSpec: "",
} satisfies Omit<SmokeCliOptions, "hostPort" | "installUrl" | "snapshotHint" | "vmName">;

export const smokeDefaultStatus = {
  freshAgent: "skip",
  freshGateway: "skip",
  freshMain: "skip",
  freshVersion: "skip",
  latestInstalledVersion: "skip",
  upgrade: "skip",
  upgradeAgent: "skip",
  upgradeGateway: "skip",
  upgradeVersion: "skip",
};

type SmokeCliParserConfig<TOptions extends SmokeCliOptions> = {
  flagHandlers?: Record<string, (options: TOptions) => void>;
  usage: () => string;
  valueHandlers?: Record<string, (options: TOptions, value: string) => void>;
};

export function parseSmokeCliArgs<TOptions extends SmokeCliOptions>(
  argv: string[],
  options: TOptions,
  config: SmokeCliParserConfig<TOptions>,
): TOptions {
  const args = stripLeadingPackageManagerSeparator(argv);
  const valueHandlers: Record<string, (value: string) => void> = {
    "--api-key-env": (value) => (options.apiKeyEnv = value),
    "--host-ip": (value) => (options.hostIp = value),
    "--host-port": (value) => {
      options.hostPort = parseTcpPort(value, "--host-port");
      options.hostPortExplicit = true;
    },
    "--install-url": (value) => (options.installUrl = value),
    "--install-version": (value) => (options.installVersion = value),
    "--latest-version": (value) => (options.latestVersion = value),
    "--mode": (value) => (options.mode = parseMode(value)),
    "--model": (value) => (options.modelId = value),
    "--npm-registry": (value) => (options.npmRegistry = value),
    "--openai-api-key-env": (value) => (options.apiKeyEnv = value),
    "--provider": (value) => (options.provider = parseProvider(value)),
    "--snapshot-hint": (value) => (options.snapshotHint = value),
    "--target-package-spec": (value) => (options.targetPackageSpec = value),
    "--vm": (value) => (options.vmName = value),
  };
  for (const [flag, handler] of Object.entries(config.valueHandlers ?? {})) {
    valueHandlers[flag] = (value) => handler(options, value);
  }
  const flagHandlers: Record<string, () => void> = {
    "--json": () => (options.json = true),
    "--keep-server": () => (options.keepServer = true),
  };
  for (const [flag, handler] of Object.entries(config.flagHandlers ?? {})) {
    flagHandlers[flag] = () => handler(options);
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      die(`missing argument at index ${index}`);
    }
    if (arg === "--") {
      break;
    }
    const valueHandler = Object.hasOwn(valueHandlers, arg) ? valueHandlers[arg] : undefined;
    if (valueHandler) {
      valueHandler(ensureValue(args, index, arg));
      index += 1;
      continue;
    }
    const flagHandler = Object.hasOwn(flagHandlers, arg) ? flagHandlers[arg] : undefined;
    if (flagHandler) {
      flagHandler();
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(config.usage());
      process.exit(0);
    }
    die(`unknown arg: ${arg}`);
  }
  return options;
}

type SmokeLaneStatuses = typeof smokeDefaultStatus;

export abstract class SmokeRunController<TOptions extends SmokeRunOptions & SmokeHostOptions> {
  protected hostIp = "";
  protected hostPort = 0;
  protected options: TOptions;
  protected runDir = "";
  protected server: HostServer | null = null;
  protected tgzDir = "";

  protected constructor(options: TOptions) {
    this.options = options;
  }

  protected abstract runFreshLane(): Promise<void>;
  protected abstract runUpgradeLane(): Promise<void>;
  protected abstract writeSummary(): Promise<string>;
  protected abstract printSummary(summaryPath: string): void;
  protected abstract status: Pick<SmokeLaneStatuses, "freshMain" | "upgrade">;

  protected async prepareHost(
    defaultPort: number,
    latestVersion: string,
    snapshot: SnapshotInfo,
    vmName: string,
  ): Promise<void> {
    const hostIp = resolveHostIp(this.options.hostIp);
    const hostPort = await resolveHostPort(
      this.options.hostPort,
      this.options.hostPortExplicit,
      defaultPort,
    );
    say(`VM: ${vmName}`);
    say(`Snapshot hint: ${this.options.snapshotHint}`);
    say(`Resolved snapshot: ${snapshot.name} [${snapshot.state}]`);
    say(`Latest npm version: ${latestVersion}`);
    say(`Current head: ${currentGitHeadShort()}`);
    say(`Run logs: ${this.runDir}`);
    this.hostIp = hostIp;
    this.hostPort = hostPort;
  }

  protected async runLanesAndFinish(): Promise<void> {
    const { mode, json } = this.options;
    const status = this.status;
    for (const lane of ["fresh", "upgrade"] as const) {
      if (mode !== lane && mode !== "both") {
        continue;
      }
      await runSmokeLane(
        lane,
        () => (lane === "fresh" ? this.runFreshLane() : this.runUpgradeLane()),
        (name, outcome) => {
          status[name === "fresh" ? "freshMain" : "upgrade"] = outcome;
        },
      );
    }
    const summaryPath = await this.writeSummary();
    if (json) {
      process.stdout.write(await readFile(summaryPath, "utf8"));
    } else {
      this.printSummary(summaryPath);
    }
    if (status.freshMain === "fail" || status.upgrade === "fail") {
      process.exitCode = 1;
    }
  }

  protected async cleanupArtifacts(): Promise<void> {
    if (this.options.keepServer) {
      return;
    }
    await this.server?.stop().catch(() => undefined);
    await rm(this.tgzDir, { force: true, recursive: true }).catch(() => undefined);
  }
}

export function npmRegistryEnv(registry?: string): Record<string, string> {
  return registry ? { NPM_CONFIG_REGISTRY: registry, npm_config_registry: registry } : {};
}

export function posixRefOnboardArgs(
  auth: ProviderAuth,
  daemonFlag?: "--install-daemon" | "--skip-health",
): string[] {
  return [
    "/usr/bin/env",
    `${auth.apiKeyEnv}=${auth.apiKeyValue}`,
    "openclaw",
    "onboard",
    "--non-interactive",
    "--mode",
    "local",
    "--auth-choice",
    auth.authChoice,
    ...(auth.tokenProvider ? ["--token-provider", auth.tokenProvider] : []),
    "--secret-input-mode",
    "ref",
    "--gateway-port",
    "18789",
    "--gateway-bind",
    "loopback",
    ...(daemonFlag ? [daemonFlag] : []),
    "--skip-skills",
    ...(daemonFlag ? [] : ["--skip-health"]),
    "--accept-risk",
    "--json",
  ];
}

export function verifyPosixGateway(guest: {
  run(args: string[], options: { check: false }): CommandResult;
}): void {
  for (let attempt = 1; attempt <= 8; attempt++) {
    const result = guest.run(
      ["openclaw", "gateway", "status", "--deep", "--require-rpc", "--timeout", "15000"],
      { check: false },
    );
    if (result.status === 0) {
      return;
    }
    if (attempt < 8) {
      warn(`gateway-status retry ${attempt}`);
      run("sleep", ["5"]);
    }
  }
  throw new Error("gateway status did not become RPC-ready");
}

export function posixAgentTurnScript(input: {
  command: string;
  sessionIdExpression: string;
  retrySessionIdExpression: string;
  printOutput: "cat" | "print_log_tail";
}): string {
  return `agent_ok=false
for attempt in 1 2; do
  session_id=${input.sessionIdExpression}
  if [ "$attempt" -gt 1 ]; then session_id=${input.retrySessionIdExpression}; fi
  rm -f "$HOME/.openclaw/agents/main/sessions/$session_id.jsonl"
  output_file="$(mktemp)"
  set +e
  ${input.command} >"$output_file" 2>&1
  rc=$?
  set -e
  ${input.printOutput} "$output_file"
  if [ "$rc" -ne 0 ]; then
    if [ "$attempt" -lt 2 ] && repair_missing_codex_platform_package "$output_file"; then
      rm -f "$output_file"
      echo "agent turn attempt $attempt hit a missing Codex platform package; retrying"
      continue
    fi
    rm -f "$output_file"
    exit "$rc"
  fi
  if grep -Eq '"finalAssistant(Raw|Visible)Text"[[:space:]]*:[[:space:]]*"OK"' "$output_file"; then
    agent_ok=true
    rm -f "$output_file"
    break
  fi
  rm -f "$output_file"
  if [ "$attempt" -lt 2 ]; then
    echo "agent turn attempt $attempt finished without OK response; retrying"
    sleep 3
  fi
done
if [ "$agent_ok" != true ]; then
  echo "openclaw agent finished without OK response" >&2
  exit 1
fi`;
}

export function posixStopGatewayScript(managedCommand?: string): string {
  const stop = managedCommand
    ? `gateway_stop_args=(gateway stop)
if ${managedCommand} gateway stop --help | grep -Eq '^[[:space:]]+--force([[:space:]]|$)'; then
  gateway_stop_args+=(--force)
fi
${managedCommand} "\${gateway_stop_args[@]}"`
    : `[ -z "$gateway_stop_pids" ] || kill $gateway_stop_pids 2>/dev/null || true`;
  return `gateway_listener_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -tiTCP:18789 -sTCP:LISTEN 2>/dev/null || true
  elif command -v ss >/dev/null 2>&1; then
    ss -Hltnp 'sport = :18789' 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 || true
  else
    echo "cannot find the Gateway listening on 18789: neither lsof nor ss is available" >&2
    return 1
  fi
}
gateway_stop_pids="$({ pgrep -f '^openclaw-gateway([[:space:]]|$)' || true; gateway_listener_pids; } | sort -u | xargs)"
gateway_stop_running() {
  local pid
  for pid in $gateway_stop_pids; do
    if ps -p "$pid" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}
${stop}
gateway_stop_deadline=$((SECONDS + 30))
while gateway_stop_running; do
  if [ "$SECONDS" -ge "$gateway_stop_deadline" ]; then
    echo "gateway did not release state ownership before the local agent turn" >&2
    exit 1
  fi
  sleep 1
done`;
}

export async function startSmokeArtifactServer(input: {
  artifact: PackageArtifact;
  dir: string;
  hostIp: string;
  label: string;
  port: number;
}): Promise<HostServer> {
  const server = await startHostServer({
    dir: input.dir,
    hostIp: input.hostIp,
    label: input.label,
    port: input.port,
  });
  if (!input.artifact.registryPackages?.length) {
    return server;
  }
  try {
    const registry = await startNpmRegistryServer({
      hostIp: input.hostIp,
      packages: [
        {
          name: "openclaw",
          version: await expectedPackageTargetVersion(input.artifact),
          tarballPath: input.artifact.path,
        },
        ...input.artifact.registryPackages,
      ],
    });
    return {
      ...server,
      registry: { url: registry.url, hostUrl: registry.hostUrl },
      stop: async () => {
        try {
          await server.stop();
        } finally {
          await registry.stop();
        }
      },
    };
  } catch (error) {
    await server.stop().catch(() => undefined);
    throw error;
  }
}

export async function packAndServeSmokeArtifact(
  tgzDir: string,
  packageSpec: string | undefined,
  hostIp: string,
  hostPort: number,
  label: string,
  requireControlUi: boolean,
  provider: Provider,
): Promise<readonly [artifact: PackageArtifact, server: HostServer, hostPort: number]> {
  const providerConfig = resolveProviderConfig(provider);
  if (!providerConfig) {
    die(`missing release smoke configuration for provider: ${provider}`);
  }
  const artifact = await packOpenClaw({
    destination: tgzDir,
    packageSpec,
    requireControlUi,
    requiredCompanionPackages: providerConfig.requiredCompanionPackages,
  });
  const server = await startSmokeArtifactServer({
    artifact,
    dir: tgzDir,
    hostIp,
    label,
    port: hostPort,
  });
  return [artifact, server, server.port];
}

export function ensureSmokeGuestRuntime(input: {
  runShell: (script: string) => string;
  bootstrap: () => void;
}): void {
  const nodeCheck = shellQuote(`process.exit(${PROCESS_NODE_VERSION_CHECK} ? 0 : 1)`);
  const ready = input.runShell(`if node -e ${nodeCheck} >/dev/null 2>&1 &&
  npm --version >/dev/null 2>&1 && git --version >/dev/null 2>&1; then
  printf 'ready\\n'
fi`);
  if (ready.trim() === "ready") {
    say("Reuse supported guest Node, npm, and Git; install candidate directly");
    return;
  }
  say("Bootstrap missing or unsupported guest runtime prerequisites");
  input.bootstrap();
}

export async function installSmokeRuntimeCompanions(input: {
  provider: Provider;
  readCli: (args: string[]) => string;
  installCli: (args: string[]) => Promise<void> | void;
}): Promise<void> {
  const providerConfig = resolveProviderConfig(input.provider);
  if (!providerConfig) {
    throw new Error(`missing release smoke configuration for provider: ${input.provider}`);
  }
  if (providerConfig.requiredCompanionPackages.length === 0) {
    return;
  }
  const help = input.readCli(["plugins", "install", "--help"]);
  if (!/^\s+--accept-capabilities(?:\s|$)/mu.test(help)) {
    say("Installed CLI predates capability consent; using its onboarding contract");
    return;
  }
  const version = input
    .readCli(["--version"])
    .match(/^OpenClaw\s+(\d{4}\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)(?:\s|$)/mu)?.[1];
  if (!version) {
    throw new Error("could not resolve installed OpenClaw version for runtime companions");
  }
  for (const packageName of providerConfig.requiredCompanionPackages) {
    say(`Install reviewed runtime companion: ${packageName}@${version}`);
    await input.installCli([
      "plugins",
      "install",
      `npm:${packageName}@${version}`,
      "--pin",
      "--accept-capabilities",
    ]);
  }
}

export function assertDevChannelUpdate(
  status: string,
  targetCommit: string | undefined,
  readCheckoutHead: () => string,
): void {
  const expectedBranch = targetCommit ? "HEAD" : "main";
  for (const needle of [
    '"installKind": "git"',
    '"value": "dev"',
    `"branch": "${expectedBranch}"`,
  ]) {
    if (!status.includes(needle)) {
      throw new Error(`dev update status missing ${needle}`);
    }
  }
  if (targetCommit) {
    const checkoutHead = readCheckoutHead().replaceAll("\r", "").trim().split("\n").at(-1) ?? "";
    if (checkoutHead !== targetCommit) {
      throw new Error(
        `dev update checkout head ${checkoutHead || "<empty>"} did not match ${targetCommit}`,
      );
    }
  }
}

export async function expectedPackageTargetVersion(artifact: PackageArtifact): Promise<string> {
  return artifact.version || (await packageVersionFromTgz(artifact.path));
}

export async function expectedPackageBuildCommit(artifact: PackageArtifact): Promise<string> {
  return artifact.buildCommitShort || (await packageBuildCommitFromTgz(artifact.path)).slice(0, 7);
}

export async function extractLastOpenClawVersion(
  runDir: string,
  phaseName: string,
  pattern: RegExp,
): Promise<string> {
  return await extractLastOpenClawVersionFromLog(path.join(runDir, `${phaseName}.log`), pattern);
}

export function buildCommonSmokeSummary(input: {
  artifact: PackageArtifact | null;
  latestVersion: string;
  options: SmokeRunOptions;
  runDir: string;
  snapshot: SnapshotInfo;
  status: SmokeLaneStatuses;
  vmName: string;
}) {
  return {
    currentHead: input.artifact?.buildCommitShort || currentGitHeadShort(),
    freshMain: {
      agent: input.status.freshAgent,
      gateway: input.status.freshGateway,
      status: input.status.freshMain,
      version: input.status.freshVersion,
    },
    installVersion: input.options.installVersion || "",
    latestVersion: input.latestVersion,
    mode: input.options.mode,
    provider: input.options.provider,
    runDir: input.runDir,
    snapshotHint: input.options.snapshotHint,
    snapshotId: input.snapshot.id,
    targetPackageSpec: input.options.targetPackageSpec || "",
    upgrade: {
      agent: input.status.upgradeAgent,
      gateway: input.status.upgradeGateway,
      latestVersionInstalled: input.status.latestInstalledVersion,
      mainVersion: input.status.upgradeVersion,
      status: input.status.upgrade,
    },
    vm: input.vmName,
  };
}

export function printSmokeTargetSummary(input: {
  includeInstallVersion?: boolean;
  installVersion?: string;
  targetPackageSpec?: string;
}): void {
  if (input.targetPackageSpec) {
    process.stdout.write(`  target-package: ${input.targetPackageSpec}\n`);
  }
  if (input.includeInstallVersion !== false && input.installVersion) {
    process.stdout.write(`  baseline-install-version: ${input.installVersion}\n`);
  }
}

function currentGitHeadShort(): string {
  return run("git", ["rev-parse", "--short", "HEAD"]).stdout.trim();
}
