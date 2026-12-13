import os from "node:os";
import path from "node:path";
import { clearTimeout as clearNodeTimeout, setTimeout as setNodeTimeout } from "node:timers";
import type { PermissionExec as ExecFn } from "@openclaw/fs-safe/advanced";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { resolveAuthProfileDatabaseFilePaths } from "../agents/auth-profiles/sqlite.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig, ConfigFileSnapshot } from "../config/config.js";
import { collectIncludePathsRecursive } from "../config/includes-scan.js";
import { resolveOAuthDir } from "../config/paths.js";
import { runExec } from "../process/exec.js";
import { LEGACY_IMPLICIT_AGENT_ID, normalizeAgentId } from "../routing/session-key.js";
import { createLazyRuntimeModule, createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import type { SecurityAuditFinding } from "./audit.types.js";
import { isPathInsideWithRealpath } from "./scan-paths.js";

type ExecDockerRawFn = typeof import("../agents/sandbox/docker.js").execDockerRaw;
type DockerProbeOptions = {
  execDockerRawFn: ExecDockerRawFn;
  timeoutMs: number;
  onTimeout?: () => void;
};

const DEFAULT_SANDBOX_BROWSER_DOCKER_PROBE_TIMEOUT_MS = 5000;

const loadConfigModule = createLazyRuntimeModule(() => import("../config/config.js"));

const loadAuditFsModule = createLazyRuntimeModule(() => import("./audit-fs.js"));

const loadAgentScopeModule = createLazyRuntimeModule(
  () => import("../agents/agent-scope-config.js"),
);

const loadExecDockerRaw = createLazyRuntimeNamedExport(
  () => import("../agents/sandbox/docker.js"),
  "execDockerRaw",
) satisfies () => Promise<ExecDockerRawFn>;

const loadSandboxBrowserSecurityHashEpoch = createLazyRuntimeNamedExport(
  () => import("../agents/sandbox/constants.js"),
  "SANDBOX_BROWSER_SECURITY_HASH_EPOCH",
);

function expandTilde(p: string, env: NodeJS.ProcessEnv): string | null {
  if (!p.startsWith("~")) {
    return p;
  }
  const home = normalizeOptionalString(env.HOME) ?? null;
  if (!home) {
    return null;
  }
  if (p === "~") {
    return home;
  }
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(home, p.slice(2));
  }
  return null;
}

function normalizeDockerLabelValue(raw: string | undefined): string | null {
  const trimmed = normalizeOptionalString(raw) ?? "";
  if (!trimmed || trimmed === "<no value>") {
    return null;
  }
  return trimmed;
}

class DockerProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Docker check timed out after ${timeoutMs}ms`);
    this.name = "DockerProbeTimeoutError";
  }
}

function normalizeDockerProbeTimeoutMs(timeoutMs: number | undefined): number {
  if (Number.isFinite(timeoutMs) && timeoutMs !== undefined) {
    return Math.max(250, Math.floor(timeoutMs));
  }
  return DEFAULT_SANDBOX_BROWSER_DOCKER_PROBE_TIMEOUT_MS;
}

async function withDockerProbeTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setNodeTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setNodeTimeout(() => {
      reject(new DockerProbeTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeoutPromise]);
  } finally {
    clearNodeTimeout(timeout);
  }
}

async function readSandboxBrowserDocker<T>(
  params: DockerProbeOptions,
  args: string[],
  parse: (stdout: string) => T,
): Promise<T | null> {
  try {
    const result = await withDockerProbeTimeout(params.timeoutMs, (signal) =>
      params.execDockerRawFn(args, { allowFailure: true, signal }),
    );
    if (result.code !== 0) {
      return null;
    }
    return parse(result.stdout.toString("utf8"));
  } catch (err) {
    if (err instanceof DockerProbeTimeoutError) {
      params.onTimeout?.();
    }
    return null;
  }
}

function readDockerOutputLines(stdout: string): string[] {
  return normalizeStringEntries(stdout.split(/\r?\n/));
}

function parsePublishedHostFromDockerPortLine(line: string): string | null {
  const trimmed = normalizeOptionalString(line) ?? "";
  const rhs = trimmed.includes("->")
    ? (normalizeOptionalString(trimmed.split("->").at(-1)) ?? "")
    : trimmed;
  if (!rhs) {
    return null;
  }
  const bracketHost = rhs.match(/^\[([^\]]+)\]:\d+$/);
  if (bracketHost?.[1]) {
    return bracketHost[1];
  }
  const hostPort = rhs.match(/^([^:]+):\d+$/);
  if (hostPort?.[1]) {
    return hostPort[1];
  }
  return null;
}

function isLoopbackPublishHost(host: string): boolean {
  const normalized = normalizeOptionalLowercaseString(host);
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export async function collectSandboxBrowserHashLabelFindings(params?: {
  execDockerRawFn?: ExecDockerRawFn;
  timeoutMs?: number;
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  const timeoutMs = normalizeDockerProbeTimeoutMs(params?.timeoutMs);
  let timedOut = false;
  const markTimedOut = () => {
    timedOut = true;
  };
  const [execFn, browserHashEpoch] = await Promise.all([
    params?.execDockerRawFn ? Promise.resolve(params.execDockerRawFn) : loadExecDockerRaw(),
    loadSandboxBrowserSecurityHashEpoch(),
  ]);
  const probeOptions: DockerProbeOptions = {
    execDockerRawFn: execFn,
    timeoutMs,
    onTimeout: markTimedOut,
  };
  const containers = await readSandboxBrowserDocker(
    probeOptions,
    ["ps", "-a", "--filter", "label=openclaw.sandboxBrowser=1", "--format", "{{.Names}}"],
    readDockerOutputLines,
  );
  if (!containers || containers.length === 0) {
    if (timedOut) {
      findings.push(buildSandboxBrowserDockerProbeTimeoutFinding(timeoutMs));
    }
    return findings;
  }

  const missingHash: string[] = [];
  const staleEpoch: string[] = [];
  const nonLoopbackPublished: string[] = [];

  for (const containerName of containers) {
    const labels = await readSandboxBrowserDocker(
      probeOptions,
      [
        "inspect",
        "-f",
        '{{ index .Config.Labels "openclaw.configHash" }}\t{{ index .Config.Labels "openclaw.browserConfigEpoch" }}',
        containerName,
      ],
      (stdout) => {
        const [hashRaw, epochRaw] = stdout.split("\t");
        return {
          configHash: normalizeDockerLabelValue(hashRaw),
          epoch: normalizeDockerLabelValue(epochRaw),
        };
      },
    );
    if (timedOut) {
      break;
    }
    if (!labels) {
      continue;
    }
    if (!labels.configHash) {
      missingHash.push(containerName);
    }
    if (labels.epoch !== browserHashEpoch) {
      staleEpoch.push(containerName);
    }
    const portMappings = await readSandboxBrowserDocker(
      probeOptions,
      ["port", containerName],
      readDockerOutputLines,
    );
    if (timedOut) {
      break;
    }
    if (!portMappings?.length) {
      continue;
    }
    const exposedMappings = portMappings.filter((line) => {
      const host = parsePublishedHostFromDockerPortLine(line);
      return Boolean(host && !isLoopbackPublishHost(host));
    });
    if (exposedMappings.length > 0) {
      nonLoopbackPublished.push(`${containerName} (${exposedMappings.join("; ")})`);
    }
  }

  if (missingHash.length > 0) {
    findings.push({
      checkId: "sandbox.browser_container.hash_label_missing",
      severity: "warn",
      title: "Sandbox browser container missing config hash label",
      detail:
        `Containers: ${missingHash.join(", ")}. ` +
        "These browser containers predate hash-based drift checks and may miss security remediations until recreated.",
      remediation: `${formatCliCommand("openclaw sandbox recreate --browser --all")} (add --force to skip prompt).`,
    });
  }

  if (staleEpoch.length > 0) {
    findings.push({
      checkId: "sandbox.browser_container.hash_epoch_stale",
      severity: "warn",
      title: "Sandbox browser container hash epoch is stale",
      detail:
        `Containers: ${staleEpoch.join(", ")}. ` +
        `Expected openclaw.browserConfigEpoch=${browserHashEpoch}.`,
      remediation: `${formatCliCommand("openclaw sandbox recreate --browser --all")} (add --force to skip prompt).`,
    });
  }

  if (nonLoopbackPublished.length > 0) {
    findings.push({
      checkId: "sandbox.browser_container.non_loopback_publish",
      severity: "critical",
      title: "Sandbox browser container publishes ports on non-loopback interfaces",
      detail:
        `Containers: ${nonLoopbackPublished.join(", ")}. ` +
        "Sandbox browser observer/control ports should stay loopback-only to avoid unintended remote access.",
      remediation:
        `${formatCliCommand("openclaw sandbox recreate --browser --all")} (add --force to skip prompt), ` +
        "then verify published ports are bound to 127.0.0.1.",
    });
  }

  if (timedOut) {
    findings.push(buildSandboxBrowserDockerProbeTimeoutFinding(timeoutMs));
  }

  return findings;
}

function buildSandboxBrowserDockerProbeTimeoutFinding(timeoutMs: number): SecurityAuditFinding {
  return {
    checkId: "sandbox.browser_container.docker_probe_timeout",
    severity: "warn",
    title: "Sandbox browser Docker audit check timed out",
    detail:
      `Docker did not answer within ${timeoutMs}ms while checking sandbox browser containers. ` +
      "OpenClaw skipped any remaining sandbox browser container drift checks for this status run.",
    remediation:
      "Retry after Docker is responsive, or recreate sandbox browser containers if drift is suspected.",
  };
}

export async function collectIncludeFilePermFindings(params: {
  configSnapshot: ConfigFileSnapshot;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execIcacls?: ExecFn;
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  if (!params.configSnapshot.exists) {
    return findings;
  }

  const configPath = params.configSnapshot.path;
  const includePaths = await collectIncludePathsRecursive({
    configPath,
    parsed: params.configSnapshot.parsed,
    env: params.env,
  });
  if (includePaths.length === 0) {
    return findings;
  }

  const { createPermissionAuditor } = await loadAuditFsModule();
  const auditPermissions = createPermissionAuditor(findings, params);

  for (const p of includePaths) {
    await auditPermissions(p, false, (perms) => {
      if (perms.worldWritable || perms.groupWritable) {
        return {
          checkId: "fs.config_include.perms_writable",
          severity: "critical",
          title: "Config include file is writable by others",
          detail: "another user could influence your effective config.",
        };
      } else if (perms.worldReadable) {
        return {
          checkId: "fs.config_include.perms_world_readable",
          severity: "critical",
          title: "Config include file is world-readable",
          detail: "include files can contain tokens and private settings.",
        };
      } else if (perms.groupReadable) {
        return {
          checkId: "fs.config_include.perms_group_readable",
          severity: "warn",
          title: "Config include file is group-readable",
          detail: "include files can contain tokens and private settings.",
        };
      }
      return undefined;
    });
  }

  return findings;
}

export async function hasWritableDarwinAcl(directory: string): Promise<boolean> {
  const { stdout } = await runExec("/bin/ls", ["-lde", directory], {
    env: { ...process.env, LC_ALL: "C" },
    timeoutMs: 3000,
  });
  const trustedUsers = new Set(["user:root", "user:" + os.userInfo().username]);
  return stdout
    .split("\n")
    .slice(1)
    .some((line) => {
      const [, principal, rights] =
        /^\s*\d+:\s(.+?)\s(?:inherited\s+)?allow\s(.+)$/u.exec(line) ?? [];
      return Boolean(
        principal &&
        rights &&
        !trustedUsers.has(principal) &&
        /\b(?:write|append|delete|add_file|add_subdirectory|delete_child|writeattr|writeextattr|writesecurity|chown)\b/u.test(
          rights,
        ),
      );
    });
}

export async function collectStateDeepFilesystemFindings(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  platform?: NodeJS.Platform;
  execIcacls?: ExecFn;
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  const oauthDir = resolveOAuthDir(params.env, params.stateDir);
  const { createPermissionAuditor } = await loadAuditFsModule();
  const auditPermissions = createPermissionAuditor(findings, params);

  await auditPermissions(oauthDir, true, (oauthPerms) => {
    if (!oauthPerms.isDir) {
      return undefined;
    }
    if (oauthPerms.worldWritable || oauthPerms.groupWritable) {
      return {
        checkId: "fs.credentials_dir.perms_writable",
        severity: "critical",
        title: "Credentials dir is writable by others",
        detail: "another user could drop/modify credential files.",
      };
    } else if (oauthPerms.groupReadable || oauthPerms.worldReadable) {
      return {
        checkId: "fs.credentials_dir.perms_readable",
        severity: "warn",
        title: "Credentials dir is readable by others",
        detail: "credentials and allowlists can be sensitive.",
      };
    }
    return undefined;
  });

  const agentScope = await loadAgentScopeModule();
  const agentEntries = agentScope.listAgentEntries(params.cfg);
  const agentIds = agentEntries.map((agent) => agent.id);
  const configuredStores = new Set(
    agentEntries.filter((entry) => entry.agentDir?.trim()).map((entry) => entry.id),
  );
  const realpaths = new Map<string, string>();
  let defaultAgentId: string | undefined;
  if (agentIds.length > 0) {
    try {
      defaultAgentId = agentScope.resolveDefaultAgentId(params.cfg);
    } catch {}
  }
  const ids = uniqueStrings([
    LEGACY_IMPLICIT_AGENT_ID,
    ...(defaultAgentId ? [defaultAgentId] : []),
    ...agentIds,
  ]).map((id) => normalizeAgentId(id));

  for (const agentId of ids) {
    const agentDir = agentScope.resolveEffectiveAgentDir(params.cfg, agentId, params);
    if (
      configuredStores.has(agentId) &&
      !isPathInsideWithRealpath(params.stateDir, agentDir, {
        cache: realpaths,
        requireRealpath: false,
      })
    ) {
      const aclWritable =
        params.platform !== "win32" &&
        process.platform === "darwin" &&
        (await hasWritableDarwinAcl(agentDir).catch(() => false));
      await auditPermissions(agentDir, true, (perms) =>
        perms.isDir && (perms.groupWritable || perms.worldWritable || aclWritable)
          ? {
              checkId: "fs.auth_profiles.perms_writable",
              severity: "critical",
              title: "External auth store directory is writable by others",
              detail: "another user could replace stored model credentials.",
            }
          : undefined,
      );
    }
    const authTargets = [
      { path: path.join(agentDir, "auth-profiles.json"), label: "legacy auth-profiles.json" },
      ...resolveAuthProfileDatabaseFilePaths(agentDir).map((targetPath) => ({
        path: targetPath,
        label: "auth profile SQLite store",
      })),
    ];
    for (const authTarget of authTargets) {
      await auditPermissions(authTarget.path, false, (authPerms) => {
        if (authPerms.worldWritable || authPerms.groupWritable) {
          return {
            checkId: "fs.auth_profiles.perms_writable",
            severity: "critical",
            title: `${authTarget.label} is writable by others`,
            detail: "another user could inject credentials.",
          };
        } else if (authPerms.worldReadable || authPerms.groupReadable) {
          return {
            checkId: "fs.auth_profiles.perms_readable",
            severity: "warn",
            title: `${authTarget.label} is readable by others`,
            detail: "auth profile storage contains API keys and OAuth tokens.",
          };
        }
        return undefined;
      });
    }

    const storePath = path.join(params.stateDir, "agents", agentId, "sessions", "sessions.json");
    await auditPermissions(storePath, false, (storePerms) => {
      if (storePerms.worldReadable || storePerms.groupReadable) {
        return {
          checkId: "fs.sessions_store.perms_readable",
          severity: "warn",
          title: "sessions.json is readable by others",
          detail: "routing and transcript metadata can be sensitive.",
        };
      }
      return undefined;
    });
  }

  const logFile = normalizeOptionalString(params.cfg.logging?.file) ?? "";
  if (logFile) {
    const expanded = logFile.startsWith("~") ? expandTilde(logFile, params.env) : logFile;
    if (expanded) {
      const logPath = path.resolve(expanded);
      await auditPermissions(logPath, false, (logPerms) => {
        if (logPerms.worldReadable || logPerms.groupReadable) {
          return {
            checkId: "fs.log_file.perms_readable",
            severity: "warn",
            title: "Log file is readable by others",
            detail: "logs can contain private messages and tool output.",
          };
        }
        return undefined;
      });
    }
  }

  return findings;
}

export async function readConfigSnapshotForAudit(params: {
  env: NodeJS.ProcessEnv;
  configPath: string;
}): Promise<ConfigFileSnapshot> {
  const { createConfigIO } = await loadConfigModule();
  return await createConfigIO({
    env: params.env,
    configPath: params.configPath,
  }).readConfigFileSnapshot();
}
