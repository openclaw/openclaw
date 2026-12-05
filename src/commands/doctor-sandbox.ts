import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { note, noteCommandBlock } from "../../packages/terminal-core/src/note.js";
import { listAgentIds } from "../agents/agent-roster.js";
import { listAgentEntriesWithSource } from "../agents/agent-scope-config.js";
import { resolveSandboxConfigForAgent, resolveSandboxScope } from "../agents/sandbox/config.js";
import {
  DEFAULT_SANDBOX_BROWSER_IMAGE,
  DEFAULT_SANDBOX_COMMON_IMAGE,
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_BROWSER_REGISTRY_PATH,
  SANDBOX_BROWSERS_DIR,
  SANDBOX_CONTAINERS_DIR,
  SANDBOX_REGISTRY_PATH,
} from "../agents/sandbox/constants.js";
import type { SandboxContainerEngine } from "../agents/sandbox/container-engine.js";
import {
  DOCKER_SANDBOX_ENGINE,
  isDockerDaemonUnavailable,
  PODMAN_SANDBOX_ENGINE,
  validateSandboxContainerEngineTarget,
} from "../agents/sandbox/docker.js";
import type { SandboxConfig } from "../agents/sandbox/types.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HealthFinding, HealthRepairEffect } from "../flows/health-checks.js";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveOpenClawPackageRootsSync } from "../infra/openclaw-root.js";
import { archiveRetiredStateFiles } from "../infra/state-migrations.retired-archive.js";
import { createRetiredStateInspectionError } from "../infra/state-migrations.retired-files.js";
import { runCommandWithTimeout, runExec } from "../process/exec.js";
import type { RuntimeEnv } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import {
  offerUbuntuBwrapProfile,
  ubuntuBwrapRepairCommands,
} from "./doctor-codex-bwrap-profile.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

const SANDBOX_REGISTRY_FILES_CHECK_ID = "core/doctor/sandbox/registry-files";

function resolveSandboxScript(scriptRel: string) {
  // Scan every openclaw package root the shared resolver finds (symlinked launcher via realpath,
  // then cwd) and return the first that actually holds the script. The resolver follows npm/pnpm
  // global bins and version-manager links. Older packages may omit the requested script;
  // keep looking for a valid source-checkout cwd in that case.
  const roots = resolveOpenClawPackageRootsSync({
    cwd: process.cwd(),
    argv1: process.argv[1],
  });
  for (const root of roots) {
    const scriptPath = path.join(root, scriptRel);
    if (fs.existsSync(scriptPath)) {
      return { scriptPath, cwd: root };
    }
  }
  return null;
}

async function runSandboxScript(scriptRel: string, runtime: RuntimeEnv): Promise<boolean> {
  const script = resolveSandboxScript(scriptRel);
  if (!script) {
    note(`Unable to locate ${scriptRel}. Run it from the repo root.`, "Sandbox");
    return false;
  }

  runtime.log(`Running ${scriptRel}...`);
  const result = await runCommandWithTimeout(["bash", script.scriptPath], {
    timeoutMs: 20 * 60 * 1000,
    cwd: script.cwd,
  });
  if (result.code !== 0) {
    runtime.error(
      `Failed running ${scriptRel}: ${
        result.stderr.trim() || result.stdout.trim() || "unknown error"
      }`,
    );
    return false;
  }

  runtime.log(`Completed ${scriptRel}.`);
  return true;
}

async function isContainerEngineAvailable(command: "docker" | "podman"): Promise<boolean> {
  try {
    await runExec(
      command,
      command === "docker" ? ["version", "--format", "{{.Server.Version}}"] : ["info"],
      {
        timeoutMs: 5_000,
      },
    );
    return true;
  } catch {
    return false;
  }
}

type CodexBwrapNamespaceProbe =
  | { ok: true; skipped?: string }
  | { ok: false; kind: "user" | "network"; command: string; reason: string }
  | { ok: false; kind: "unverified"; command?: string; reason: string };

type SandboxHealthOptions = { env?: NodeJS.ProcessEnv; cwd?: string };

function formatNamespaceProbeCommand(args: string[]): string {
  return ["unshare", ...args].join(" ");
}

async function runCodexBwrapNamespaceProbe(args: string[]): Promise<CodexBwrapNamespaceProbe> {
  try {
    await runExec("unshare", args, {
      timeoutMs: 5_000,
    });
    return { ok: true };
  } catch (error) {
    const reason =
      (error as { stderr?: string } | undefined)?.stderr?.trim() ||
      (error as { stdout?: string } | undefined)?.stdout?.trim() ||
      (error instanceof Error ? error.message : String(error));
    return { ok: false, kind: "user", command: formatNamespaceProbeCommand(args), reason };
  }
}

type CodexHealthSelection = ReturnType<
  typeof import("../flows/bundled-health-checks.js").resolveCodexHealthApi
>;

async function probeCodexBwrapNamespaces(
  api: Extract<CodexHealthSelection, { status: "available" }>["api"],
  cfg: OpenClawConfig,
  options: SandboxHealthOptions,
  local?: { localAgentIds: string[]; sessionAgentIds: string[] },
): Promise<CodexBwrapNamespaceProbe> {
  try {
    const check = local
      ? api.probeLocalCodexWorkspaceWriteSandbox
      : api.probeCodexWorkspaceWriteSandbox;
    if (!check) {
      return {
        ok: false,
        kind: "unverified",
        reason: local
          ? "Update the Codex plugin to check its local agents' workspace-write sandbox."
          : "The selected Codex plugin does not provide a workspace-write sandbox check.",
      };
    }
    const probe = await check({
      cfg,
      env: options.env,
      ...(local && {
        ...local,
        hasLocalSession: async (agentId, matches) => {
          const { hasLocalDoctorSession } = await import("./doctor-local-session-scan.js");
          return hasLocalDoctorSession({ cfg, env: options.env, agentId }, matches);
        },
      }),
    });
    if (probe.status === "ok") {
      return { ok: true };
    }
    if (probe.status === "skipped") {
      return { ok: true, skipped: probe.reason };
    }
    if (probe.status === "inconclusive") {
      return {
        ok: false,
        kind: "unverified",
        ...(probe.command ? { command: probe.command } : {}),
        reason: probe.reason,
      };
    }
    // Codex's bwrap can still fail uid mapping or namespace creation after `unshare` succeeds.
    const kind = probe.denial.startsWith("bwrap: loopback:") ? "network" : "user";
    return { ok: false, kind, command: probe.command, reason: probe.denial };
  } catch (error) {
    return {
      ok: false,
      kind: "unverified",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

type EnabledSandboxBackend = {
  sandbox: SandboxConfig;
  /** Resolved mode; "off" only where a gateway role requires a sandbox anyway. */
  mode: SandboxConfig["mode"];
  backend: string;
  containerEngine: SandboxContainerEngine | undefined;
  /** The agent this sandbox belongs to; undefined for the defaults. */
  agentId?: string;
};

/**
 * Resolves every sandbox the runtime can start, through the runtime's own per-agent resolver,
 * so an agent's own `sandbox.mode` and images count. A role that requires a sandbox starts one
 * for any agent, even with its mode off. Settings the resolver rejects are reported, not thrown.
 */
function resolveEnabledSandboxBackends(cfg: OpenClawConfig) {
  const roleRequired = Object.values(cfg.gateway?.roles?.definitions ?? {}).some(
    (role) => role.sandbox === "required",
  );
  const enabled: EnabledSandboxBackend[] = [];
  const invalid: string[] = [];
  const localAgentIds: string[] = [];
  const sessionAgentIds: string[] = [];
  for (const agentId of [undefined, ...listAgentIds(cfg)]) {
    let sandbox: SandboxConfig;
    try {
      sandbox = resolveSandboxConfigForAgent(cfg, agentId);
    } catch (error) {
      invalid.push(`${agentId ? `agent "${agentId}"` : "defaults"}: ${String(error)}`);
      continue;
    }
    if (agentId) {
      sessionAgentIds.push(agentId);
      if (sandbox.mode !== "all") {
        localAgentIds.push(agentId);
      }
    }
    if (sandbox.mode === "off" && !roleRequired) {
      continue;
    }
    const backend = sandbox.backend.toLowerCase();
    const containerEngine =
      backend === "podman"
        ? PODMAN_SANDBOX_ENGINE
        : backend === "docker"
          ? DOCKER_SANDBOX_ENGINE
          : undefined;
    enabled.push({ sandbox, mode: sandbox.mode, backend, containerEngine, agentId });
  }
  // An enabled mode names the cause of a missing engine before a role-only requirement.
  enabled.sort((a, b) => Number(a.mode === "off") - Number(b.mode === "off"));
  return { enabled, invalid, localAgentIds, sessionAgentIds };
}

/** Each container engine once, with the sandboxes that use it. */
function groupByContainerEngine(enabled: readonly EnabledSandboxBackend[]) {
  const groups = new Map<string, EnabledSandboxBackend[]>();
  for (const entry of enabled) {
    if (entry.containerEngine) {
      groups.set(entry.containerEngine.id, [
        ...(groups.get(entry.containerEngine.id) ?? []),
        entry,
      ]);
    }
  }
  return [...groups.values()];
}

/** Each distinct image a group of sandboxes inspects once. */
function resolveDistinctImageTargets(group: readonly EnabledSandboxBackend[]) {
  const targets = new Map<string, ReturnType<typeof resolveSandboxImageTargets>[number]>();
  for (const target of group.flatMap(resolveSandboxImageTargets)) {
    targets.set(`${target.engineCommand}\0${target.image}`, target);
  }
  return [...targets.values()];
}

export async function noteCodexBwrapNamespaceWarnings(
  cfg: OpenClawConfig,
  options: SandboxHealthOptions = {},
  prompter?: Pick<DoctorPrompter, "repairMode" | "confirmRuntimeRepair">,
): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  const { enabled, localAgentIds, sessionAgentIds } = resolveEnabledSandboxBackends(cfg);
  const containers = enabled.filter((entry) => entry.containerEngine);
  const engine = containers.find((entry) => entry.mode !== "off")?.containerEngine;
  const container =
    engine && (await isContainerEngineAvailable(engine.command)) ? engine : undefined;
  // Each container sandbox the runtime can start, with its resolved network (role-required ones
  // too): one without egress needs the unprivileged network namespace as well.
  const needsNetworkNamespace = containers.some((entry) =>
    ["", "none"].includes(entry.sandbox.docker.network.trim().toLowerCase()),
  );
  const userProbe =
    container && (await runCodexBwrapNamespaceProbe(["--user", "--map-root-user", "true"]));
  if (container && userProbe && !userProbe.ok) {
    noteContainerNamespaceFailure(userProbe, container, needsNetworkNamespace);
  }
  const checkContainerNetwork = userProbe?.ok && needsNetworkNamespace;
  if (!checkContainerNetwork && !sessionAgentIds.length) {
    return;
  }
  let selected: CodexHealthSelection;
  try {
    const { resolveCodexHealthApi } = await import("../flows/bundled-health-checks.js");
    selected = resolveCodexHealthApi({ cfg, ...options });
  } catch (error) {
    noteUnverifiedCodexSandbox({ reason: error instanceof Error ? error.message : String(error) });
    return;
  }
  if (selected.status !== "available") {
    if (selected.status === "unavailable") {
      noteUnverifiedCodexSandbox(selected);
    }
    return;
  }
  // The legacy container check and the local agents' effective Codex policies can select
  // different launchers. Neither result verifies the other placement.
  const { api } = selected;
  if (container && checkContainerNetwork) {
    const probe = await probeCodexBwrapNamespaces(api, cfg, options);
    if (!probe.ok) {
      noteContainerNamespaceFailure(probe, container, needsNetworkNamespace);
    }
  }
  if (
    localAgentIds.length ||
    (sessionAgentIds.length && api.probeLocalCodexWorkspaceWriteSandbox)
  ) {
    const checkLocal = () =>
      probeCodexBwrapNamespaces(api, cfg, options, { localAgentIds, sessionAgentIds });
    const probe = await checkLocal();
    if (probe.ok) {
      return;
    }
    if (probe.kind === "unverified") {
      noteUnverifiedCodexSandbox(probe);
      return;
    }
    const [osRelease, restriction] = await Promise.all([
      fs.promises.readFile("/etc/os-release", "utf8").catch(() => ""),
      fs.promises
        .readFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8")
        .catch(() => ""),
    ]);
    const { ID, VERSION_ID } = parseEnv(osRelease);
    const ubuntuRepair = ID === "ubuntu" && VERSION_ID === "24.04" && restriction.trim() === "1";
    note(
      [
        "Codex cannot start its local workspace-write sandbox. Shell commands and file edits can fail before they run.",
        `Check command: ${probe.command}`,
        `Check result: ${probe.reason}`,
        "",
        ...(ubuntuRepair
          ? [
              "Ubuntu 24.04 restricts unprivileged user namespaces on this host. An administrator can enable Ubuntu's packaged Bubblewrap profile for all callers of /usr/bin/bwrap without disabling that restriction. Existing loaded or modified profiles are left for the administrator.",
            ]
          : [
              "Ask the host administrator to check Bubblewrap's user and network namespace permissions for the Gateway service user.",
            ]),
        `Rerun ${formatCliCommand("openclaw doctor")} as the Gateway service user, then retry the tool.`,
      ].join("\n"),
      "Sandbox",
    );
    if (!ubuntuRepair) {
      return;
    }
    if (!(await offerUbuntuBwrapProfile(prompter))) {
      noteCommandBlock(ubuntuBwrapRepairCommands);
      return;
    }
    const verified = await checkLocal();
    note(
      verified.ok && verified.skipped === undefined
        ? "Codex's workspace-write sandbox check now passes; retry the tool."
        : `The AppArmor command finished, but Doctor could not verify the Codex sandbox: ${verified.ok ? verified.skipped : verified.reason}`,
      "Sandbox",
    );
  }
}

function noteUnverifiedCodexSandbox(probe: { reason: string; command?: string }) {
  note(
    [
      "Doctor could not verify the Codex bwrap network sandbox.",
      ...(probe.command ? [`Check command: ${probe.command}`] : []),
      `Check result: ${probe.reason}`,
      `Resolve the check result above, then rerun ${formatCliCommand("openclaw doctor")} to check Codex's host namespace policy.`,
    ].join("\n"),
    "Sandbox",
  );
}

function noteContainerNamespaceFailure(
  probe: Extract<CodexBwrapNamespaceProbe, { ok: false }>,
  container: SandboxContainerEngine,
  needsNetworkNamespace: boolean,
) {
  if (probe.kind === "unverified") {
    noteUnverifiedCodexSandbox(probe);
    return;
  }
  const symptom =
    probe.kind === "user"
      ? "  bwrap: setting up uid map: Permission denied"
      : "  bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";
  const networkSentence = needsNetworkNamespace
    ? "A sandbox without network egress also needs an unprivileged network namespace."
    : "Every sandbox has network egress, so doctor only checked the user namespace.";
  const lines = [
    `Codex bwrap ${probe.kind} namespace check failed while ${container.displayName} sandbox mode is enabled.`,
    `Codex app-server \`workspace-write\` shell execution needs unprivileged user namespaces. ${networkSentence}`,
    "On Ubuntu/AppArmor hosts this usually appears as:",
    symptom,
    `Check command: ${probe.command}`,
    `Check result: ${probe.reason}`,
    "",
    "Fix the host namespace policy for the OpenClaw service user, then restart the gateway.",
    "Prefer an AppArmor profile that grants the required namespaces to the OpenClaw service process.",
    "`kernel.apparmor_restrict_unprivileged_userns=0` is a host-wide fallback with security tradeoffs; use it only when that host posture is acceptable.",
    "Do not add broad Docker container privileges just to satisfy nested bwrap; that weakens the outer sandbox.",
  ];
  note(lines.join("\n"), "Sandbox");
}

async function containerImageExists(command: "docker" | "podman", image: string): Promise<boolean> {
  try {
    await runExec(command, ["image", "inspect", image], { timeoutMs: 5_000 });
    return true;
  } catch (error) {
    const stderr =
      (error as { stderr: string } | undefined)?.stderr ||
      (error as { message: string } | undefined)?.message ||
      "";
    const imageMissing =
      command === "docker"
        ? stderr.includes("No such image")
        : /No such image|image not known|image .* not found/iu.test(stderr);
    if (imageMissing || (command === "docker" && isDockerDaemonUnavailable(stderr))) {
      return false;
    }
    throw error;
  }
}

async function handleMissingSandboxImage(
  params: {
    engineCommand: "docker" | "podman";
    kind: string;
    image: string;
    buildScript?: string;
  },
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
) {
  if (await containerImageExists(params.engineCommand, params.image)) {
    return undefined;
  }

  const buildHint =
    params.buildScript === "scripts/sandbox-image-build.sh"
      ? `Run ${formatCliCommand("openclaw doctor --fix")} to build it with ${params.buildScript}.`
      : params.buildScript
        ? `Build it with ${params.buildScript}.`
        : "Build or pull it first.";
  const warning = `Sandbox ${params.kind} image missing: ${params.image}. ${buildHint} Sandboxed turns will fail until the image is available.`;
  note(warning, "Sandbox");

  if (params.buildScript) {
    const build = await prompter.confirmRuntimeRepair({
      message: `Build ${params.kind} sandbox image now?`,
      initialValue: true,
    });
    if (build && (await runSandboxScript(params.buildScript, runtime))) {
      return undefined;
    }
  }
  return warning;
}

/** The images {@link maybeRepairSandboxImages} inspects, with the bundled script that builds each. */
function resolveSandboxImageTargets(enabled: EnabledSandboxBackend) {
  const { sandbox, containerEngine } = enabled;
  if (!containerEngine) {
    return [];
  }
  const dockerImage = sandbox.docker?.image?.trim() || DEFAULT_SANDBOX_IMAGE;
  const targets: Array<{
    engineCommand: "docker" | "podman";
    kind: string;
    image: string;
    buildScript?: string;
  }> = [
    {
      engineCommand: containerEngine.command,
      kind: "base",
      image: dockerImage,
      buildScript:
        containerEngine.id !== "docker"
          ? undefined
          : dockerImage === DEFAULT_SANDBOX_COMMON_IMAGE
            ? "scripts/sandbox-common-setup.sh"
            : dockerImage === DEFAULT_SANDBOX_IMAGE
              ? "scripts/sandbox-image-build.sh"
              : undefined,
    },
  ];
  if (sandbox.browser?.enabled && containerEngine.id === "docker") {
    targets.push({
      engineCommand: containerEngine.command,
      kind: "browser",
      image: sandbox.browser.image?.trim() || DEFAULT_SANDBOX_BROWSER_IMAGE,
      buildScript: "scripts/sandbox-browser-setup.sh",
    });
  }
  return targets;
}

/**
 * Read-only: whether {@link maybeRepairSandboxImages} would build an image, i.e. a configured
 * image with a bundled build script is missing from an available container engine. It
 * inspects images through the engine CLI, as the repair does, and never builds.
 */
export async function checkSandboxImageRepairPending(
  cfg: OpenClawConfig,
): Promise<DoctorMaintenancePending> {
  for (const group of groupByContainerEngine(resolveEnabledSandboxBackends(cfg).enabled)) {
    const engine = group[0]!.containerEngine!;
    const buildable = resolveDistinctImageTargets(group).filter((target) => target.buildScript);
    if (buildable.length === 0 || !(await isContainerEngineAvailable(engine.command))) {
      continue;
    }
    await validateSandboxContainerEngineTarget(engine);
    for (const target of buildable) {
      if (!(await containerImageExists(target.engineCommand, target.image))) {
        return "work";
      }
    }
  }
  return "none";
}

/**
 * Checks configured sandbox images and optionally runs bundled build scripts for missing defaults.
 *
 * Non-container backends skip image checks.
 */
export async function maybeRepairSandboxImages(
  cfg: OpenClawConfig,
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
): Promise<string[]> {
  const { enabled, invalid } = resolveEnabledSandboxBackends(cfg);
  const warnings: string[] = [];
  if (invalid.length > 0) {
    const message = ["Doctor could not resolve these sandbox settings:", ...invalid].join("\n- ");
    note(message, "Sandbox");
    warnings.push(message);
  }
  const browserOnNonContainer = enabled.find(
    (entry) => !entry.containerEngine && entry.sandbox.browser?.enabled,
  );
  if (browserOnNonContainer) {
    note(
      `Sandbox backend "${browserOnNonContainer.backend}" selected. Docker browser health checks are skipped; browser sandbox currently requires the docker backend.`,
      "Sandbox",
    );
  }
  for (const group of groupByContainerEngine(enabled)) {
    warnings.push(...(await repairContainerEngineImages(group, runtime, prompter)));
  }
  return warnings;
}

async function repairContainerEngineImages(
  group: readonly EnabledSandboxBackend[],
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
): Promise<string[]> {
  // Sorted: an enabled mode, when any, names the cause before a role-only requirement.
  const { mode, agentId, containerEngine } = group[0]!;
  const engine = containerEngine!;
  if (!(await isContainerEngineAvailable(engine.command))) {
    const name = engine.displayName;
    const lines = [
      mode === "off"
        ? `A gateway role requires a sandbox but ${name} is not available.`
        : `Sandbox mode is enabled (mode: "${mode}"${agentId ? ` for agent "${agentId}"` : ""}) but ${name} is not available.`,
      engine.id === "docker"
        ? "Docker is required for sandbox mode to function."
        : "Podman is required by the selected sandbox backend.",
      `Isolated sessions (automations, sub-agents) will fail without ${name}.`,
      "",
      "Options:",
      `- Install ${name} and restart the gateway`,
      mode === "off"
        ? "- Stop requiring a sandbox: set gateway.roles.definitions.<role>.sandbox to inherit"
        : agentId
          ? `- Disable sandbox mode: set sandbox.mode to off for agent "${agentId}"`
          : "- Disable sandbox mode: openclaw config set agents.defaults.sandbox.mode off",
    ];
    note(lines.join("\n"), "Sandbox");
    return [lines.join("\n")];
  }
  await validateSandboxContainerEngineTarget(engine);

  const warnings: string[] = [];
  for (const target of resolveDistinctImageTargets(group)) {
    const warning = await handleMissingSandboxImage(target, runtime, prompter);
    if (warning) {
      warnings.push(warning);
    }
  }
  if (engine.id !== "docker" && group.some((entry) => entry.sandbox.browser?.enabled)) {
    note(
      "Podman sandbox selected. Browser sandbox health checks are skipped because browser sandboxing requires the Docker engine.",
      "Sandbox",
    );
  }
  return warnings;
}

type LegacySandboxRegistryInspection = {
  kind: "containers" | "browsers";
  path: string;
  source: "monolithic" | "sharded";
};

function formatLegacyRegistryInspectionLine(file: LegacySandboxRegistryInspection): string {
  return `- ${file.kind} ${file.source}: ${shortenHomePath(file.path)} (retired)`;
}

function legacySandboxRegistryUpgradeHint(): string {
  return `Run ${formatCliCommand("openclaw doctor --fix")} to archive retired registry files. Sandbox containers are recreated on demand; consult the archive for old container names before removing unused containers.`;
}

export async function detectLegacySandboxRegistryFileIssues(): Promise<
  readonly LegacySandboxRegistryInspection[]
> {
  const targets: LegacySandboxRegistryInspection[] = [
    { kind: "containers", path: SANDBOX_REGISTRY_PATH, source: "monolithic" },
    { kind: "containers", path: SANDBOX_CONTAINERS_DIR, source: "sharded" },
    { kind: "browsers", path: SANDBOX_BROWSER_REGISTRY_PATH, source: "monolithic" },
    { kind: "browsers", path: SANDBOX_BROWSERS_DIR, source: "sharded" },
  ];
  return targets.filter((target) => {
    try {
      // Even broken links retain operator state; inspect names without opening retired contents.
      fs.lstatSync(target.path);
      return true;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return false;
      }
      throw createRetiredStateInspectionError(target.path, error);
    }
  });
}

export function legacySandboxRegistryInspectionToHealthFinding(
  file: LegacySandboxRegistryInspection,
): HealthFinding {
  return {
    checkId: SANDBOX_REGISTRY_FILES_CHECK_ID,
    severity: "warning",
    message: `Retired sandbox registry file detected.
${formatLegacyRegistryInspectionLine(file)}`,
    path: file.path,
    fixHint: legacySandboxRegistryUpgradeHint(),
  };
}

export function legacySandboxRegistryInspectionToRepairEffect(
  file: LegacySandboxRegistryInspection,
): HealthRepairEffect {
  return {
    kind: "state",
    action: "archive-retired-sandbox-registry",
    target: file.path,
    dryRunSafe: false,
  };
}

/** Read-only: whether {@link maybeRepairSandboxRegistryFiles} would archive a retired file. */
export async function checkSandboxRegistryFilesPending(
  prompter: Pick<DoctorPrompter, "shouldRepair">,
): Promise<DoctorMaintenancePending> {
  return prompter.shouldRepair && (await detectLegacySandboxRegistryFileIssues()).length > 0
    ? "work"
    : "none";
}

export async function maybeRepairSandboxRegistryFiles(
  prompter: Pick<DoctorPrompter, "shouldRepair">,
  assertCurrent: () => void,
): Promise<void> {
  const legacyFiles = await detectLegacySandboxRegistryFileIssues();
  if (legacyFiles.length === 0) {
    return;
  }
  if (prompter.shouldRepair) {
    for (const file of legacyFiles) {
      const stat = fs.lstatSync(file.path);
      const directory = stat.isDirectory() && !stat.isSymbolicLink();
      const paths = directory
        ? fs.readdirSync(file.path).map((name) => path.join(file.path, name))
        : [file.path];
      const result = await archiveRetiredStateFiles({
        label: "sandbox registry",
        paths,
        assertCurrent,
        recoveryInstructions:
          "Sandbox containers are recreated on demand. Consult this archive for old container names before manually removing unused containers.",
      });
      if (directory) {
        let archivePath = `${file.path}.migrated`;
        for (let index = 2; ; index++) {
          try {
            fs.lstatSync(archivePath);
          } catch (error) {
            if (hasErrnoCode(error, "ENOENT")) {
              break;
            }
            throw error;
          }
          archivePath = `${file.path}.migrated.${index}`;
        }
        assertCurrent();
        fs.renameSync(file.path, archivePath);
        result.warnings = result.warnings.map((warning) =>
          warning.replaceAll(`${file.path}${path.sep}`, `${archivePath}${path.sep}`),
        );
        result.warnings.push(`Retired sandbox registry directory archived at ${archivePath}.`);
      }
      note(result.warnings.join("\n"), "Sandbox");
    }
    return;
  }
  note(
    [
      "Retired sandbox registry files detected.",
      ...legacyFiles.map(formatLegacyRegistryInspectionLine),
      legacySandboxRegistryUpgradeHint(),
    ].join("\n"),
    "Sandbox",
  );
}

export function noteSandboxScopeWarnings(cfg: OpenClawConfig) {
  const globalSandbox = cfg.agents?.defaults?.sandbox;
  const warnings: string[] = [];

  for (const { entry: agent, source } of listAgentEntriesWithSource(cfg)) {
    const agentId = agent.id;
    const agentSandbox = agent.sandbox;
    if (!agentSandbox) {
      continue;
    }

    const scope = resolveSandboxScope({
      scope: agentSandbox.scope ?? globalSandbox?.scope,
    });

    if (scope !== "shared") {
      continue;
    }

    const overrides = (["docker", "browser", "prune"] as const).filter(
      (key) => agentSandbox[key] && Object.keys(agentSandbox[key]).length > 0,
    );

    if (overrides.length === 0) {
      continue;
    }

    const agentPath =
      source.kind === "entries" ? `agents.entries.${source.key}` : `agents.list (id "${agentId}")`;
    warnings.push(
      `- ${agentPath} sandbox ${overrides.join("/")} overrides ignored.\n  scope resolves to "shared".`,
    );
  }

  if (warnings.length > 0) {
    note(warnings.join("\n"), "Sandbox");
  }
}
