import fs from "node:fs/promises";
import path from "node:path";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { hasErrnoCode } from "../infra/errno.js";
import type { ExecHost } from "../infra/exec-approvals.js";
import { realpathForExec } from "../infra/exec-command-resolution.js";
import { safeStat } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import type { BashSandboxConfig } from "./bash-tools.shared.js";
import { assertSandboxPath } from "./sandbox-paths.js";

export type ExecWorkdirResolution =
  | { kind: "local"; hostCwd: string }
  | { kind: "sandbox"; hostCwd: string; containerCwd: string }
  | { kind: "node"; remoteCwd?: string }
  | { kind: "unavailable"; requestedCwd: string };

type SandboxWorkdir = {
  hostCwd: string;
  containerCwd: string;
};

type BackendHostWorkdirCandidate = ContainerHostWorkdirMapping & {
  failIfInvalid: boolean;
};

type ContainerHostWorkdirMapping = {
  hostPath: string;
  hostRoot: string;
  containerRoot: string;
};

type ExistingHostPathResult =
  | { kind: "available"; workdir: SandboxWorkdir }
  | { kind: "missing"; relative: string }
  | { kind: "invalid" };

function unavailable(requestedCwd: string): ExecWorkdirResolution {
  return { kind: "unavailable", requestedCwd };
}

async function resolveExistingHostWorkdir(workdir: string): Promise<string | null> {
  return (await safeStat(workdir))?.isDirectory()
    ? realpathForExec(workdir).catch(() => path.resolve(workdir))
    : null;
}

function safeCurrentCwd(): string | null {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

function mapContainerWorkdirToHost(params: {
  workdir: string;
  sandbox: BashSandboxConfig;
  includeReadOnlySkillMounts?: boolean;
  includePrimaryWorkspace?: boolean;
}): ContainerHostWorkdirMapping | undefined {
  const workdir = normalizeContainerPath(params.workdir);
  const mappings = [
    ...(params.includeReadOnlySkillMounts
      ? (params.sandbox.readOnlyWorkspaceSkillMounts ?? []).map((mount) => ({
          hostRoot: path.resolve(mount.hostPath),
          containerRoot: normalizeContainerPath(mount.containerPath),
        }))
      : []),
    ...(params.includePrimaryWorkspace === false
      ? []
      : [
          {
            hostRoot: path.resolve(params.sandbox.workspaceDir),
            containerRoot: normalizeContainerPath(params.sandbox.containerWorkdir),
          },
        ]),
  ]
    .filter((mapping) => mapping.containerRoot !== ".")
    .toSorted((left, right) => right.containerRoot.length - left.containerRoot.length);

  for (const mapping of mappings) {
    const relative = mapContainerWorkdirRelativeToRoot({
      workdir,
      root: mapping.containerRoot,
    });
    if (relative === null) {
      continue;
    }
    return {
      hostPath: path.resolve(mapping.hostRoot, ...relative),
      hostRoot: mapping.hostRoot,
      containerRoot: mapping.containerRoot,
    };
  }
  return undefined;
}

function normalizeContainerPath(input: string): string {
  const normalized = input.trim().replace(/\\/g, "/");
  if (!normalized) {
    return ".";
  }
  const posixPath = path.posix.normalize(normalized);
  return posixPath === "/" ? posixPath : posixPath.replace(/\/+$/g, "");
}

function mapContainerWorkdirRelativeToRoot(params: {
  workdir: string;
  root: string;
}): string[] | null {
  if (params.workdir === params.root) {
    return [];
  }
  if (params.root === "/") {
    return path.posix.isAbsolute(params.workdir) ? params.workdir.split("/").filter(Boolean) : null;
  }
  if (!params.workdir.startsWith(`${params.root}/`)) {
    return null;
  }
  return params.workdir
    .slice(params.root.length + 1)
    .split("/")
    .filter(Boolean);
}

function joinContainerWorkdir(containerWorkdir: string, relative: string): string {
  return relative ? path.posix.join(containerWorkdir, relative) : containerWorkdir;
}

function hasParentPathSegment(input: string): boolean {
  return input
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => segment === "..");
}

function isContainerWorkdirInsideRoot(params: { root: string; workdir: string }): boolean {
  const root = normalizeContainerPath(params.root);
  const workdir = normalizeContainerPath(params.workdir);
  if (root === "/") {
    return path.posix.isAbsolute(workdir);
  }
  return workdir === root || workdir.startsWith(`${root}/`);
}

function resolveBackendWorkdirRoots(sandbox: BashSandboxConfig): string[] {
  return [
    ...new Set(
      [sandbox.containerWorkdir, ...(sandbox.workdirRoots ?? [])]
        .map((root) => normalizeContainerPath(root ?? ""))
        .filter((root) => path.posix.isAbsolute(root)),
    ),
  ];
}

function resolveBackendContainerWorkdir(params: {
  workdir: string;
  sandbox: BashSandboxConfig;
}): string | null {
  const containerRoot = normalizeContainerPath(params.sandbox.containerWorkdir);
  const backendRoots = resolveBackendWorkdirRoots(params.sandbox);
  const requested = normalizeContainerPath(params.workdir);
  if (path.posix.isAbsolute(requested)) {
    return backendRoots.some((root) => isContainerWorkdirInsideRoot({ root, workdir: requested }))
      ? requested
      : null;
  }
  if (requested === ".." || requested.startsWith("../")) {
    return null;
  }
  return joinContainerWorkdir(containerRoot, requested === "." ? "" : requested);
}

async function mapExistingHostPath(params: {
  hostPath: string;
  hostRoot: string;
  containerRoot: string;
}): Promise<ExistingHostPathResult> {
  let resolved: Awaited<ReturnType<typeof assertSandboxPath>>;
  try {
    resolved = await assertSandboxPath({
      filePath: params.hostPath,
      cwd: params.hostRoot,
      root: params.hostRoot,
      directoryOnly: true,
    });
  } catch {
    return { kind: "invalid" };
  }
  const relative = resolved.relative.split(path.sep).join(path.posix.sep);
  if (!resolved.directoryExists) {
    return { kind: "missing", relative };
  }
  return {
    kind: "available",
    workdir: {
      hostCwd: resolved.resolved,
      containerCwd: joinContainerWorkdir(params.containerRoot, relative),
    },
  };
}

async function validateBackendWorkdir(params: {
  workdir: SandboxWorkdir;
  sandbox: BashSandboxConfig;
}): Promise<SandboxWorkdir | null> {
  const containerCwd = await params.sandbox.validateWorkdir?.(params.workdir.containerCwd);
  return containerCwd ? { ...params.workdir, containerCwd } : null;
}

function resolveBackendHostWorkdirCandidate(params: {
  workdir: string;
  sandbox: BashSandboxConfig;
}): BackendHostWorkdirCandidate | null {
  if (!path.isAbsolute(params.workdir)) {
    return {
      hostPath: path.resolve(params.sandbox.workspaceDir, params.workdir),
      hostRoot: path.resolve(params.sandbox.workspaceDir),
      containerRoot: normalizeContainerPath(params.sandbox.containerWorkdir),
      failIfInvalid: false,
    };
  }
  const hostPath = path.resolve(params.workdir);
  const readOnlySkillMapping = mapContainerWorkdirToHost({
    workdir: params.workdir,
    sandbox: params.sandbox,
    includeReadOnlySkillMounts: true,
    includePrimaryWorkspace: false,
  });
  if (readOnlySkillMapping) {
    return { ...readOnlySkillMapping, failIfInvalid: false };
  }
  if (isPathInside(path.resolve(params.sandbox.workspaceDir), hostPath)) {
    return {
      hostPath,
      hostRoot: path.resolve(params.sandbox.workspaceDir),
      containerRoot: normalizeContainerPath(params.sandbox.containerWorkdir),
      failIfInvalid: true,
    };
  }
  const containerMappedWorkdir = mapContainerWorkdirToHost({
    workdir: params.workdir,
    sandbox: params.sandbox,
  });
  return containerMappedWorkdir ? { ...containerMappedWorkdir, failIfInvalid: false } : null;
}

async function resolveBackendValidatedSandboxWorkdir(params: {
  workdir: string;
  sandbox: BashSandboxConfig;
}): Promise<SandboxWorkdir | null> {
  const { sandbox } = params;
  if (sandbox.placement && sandbox.placementNodeId && sandbox.placementDeviceFolder) {
    const root = sandbox.containerWorkdir;
    const candidate = path.posix.resolve(root, params.workdir);
    if (mapContainerWorkdirRelativeToRoot({ root, workdir: candidate }) === null) {
      return null;
    }
    const cwd = await sandbox.validateWorkdir?.(candidate);
    return cwd ? { hostCwd: cwd, containerCwd: cwd } : null;
  }
  const workspaceHostCwd = await resolveExistingHostWorkdir(sandbox.workspaceDir);
  if (!workspaceHostCwd) {
    return null;
  }
  const hostCandidate = resolveBackendHostWorkdirCandidate(params);
  let workdir: SandboxWorkdir | undefined;
  if (hostCandidate) {
    const mappedWorkdir = await mapExistingHostPath(hostCandidate);
    if (mappedWorkdir.kind === "available") {
      workdir = mappedWorkdir.workdir;
    } else if (mappedWorkdir.kind === "missing") {
      workdir = {
        hostCwd: workspaceHostCwd,
        containerCwd: joinContainerWorkdir(hostCandidate.containerRoot, mappedWorkdir.relative),
      };
    } else if (hostCandidate.failIfInvalid) {
      return null;
    }
  }
  if (!workdir) {
    const containerCwd = resolveBackendContainerWorkdir(params);
    if (!containerCwd) {
      return null;
    }
    workdir = { hostCwd: workspaceHostCwd, containerCwd };
  }
  return await validateBackendWorkdir({ workdir, sandbox });
}

async function resolveHostValidatedSandboxWorkdir(params: {
  workdir: string;
  sandbox: BashSandboxConfig;
}): Promise<SandboxWorkdir | null> {
  const mappedHostWorkdir = mapContainerWorkdirToHost({
    workdir: params.workdir,
    sandbox: params.sandbox,
    includeReadOnlySkillMounts: true,
  });
  const candidateWorkdir = mappedHostWorkdir?.hostPath ?? params.workdir;
  const candidateRoot = mappedHostWorkdir?.hostRoot ?? params.sandbox.workspaceDir;
  const containerRoot = mappedHostWorkdir?.containerRoot ?? params.sandbox.containerWorkdir;
  try {
    const resolved = await assertSandboxPath({
      filePath: candidateWorkdir,
      cwd: candidateRoot,
      root: candidateRoot,
      directoryOnly: true,
    });
    if (!resolved.directoryExists) {
      return null;
    }
    const relative = resolved.relative
      ? resolved.relative.split(path.sep).join(path.posix.sep)
      : "";
    const containerCwd = joinContainerWorkdir(containerRoot, relative);
    return { hostCwd: resolved.resolved, containerCwd };
  } catch {
    return null;
  }
}

async function resolveSandboxWorkdir(params: {
  workdir: string;
  sandbox: BashSandboxConfig;
}): Promise<SandboxWorkdir | null> {
  if (hasParentPathSegment(params.workdir)) {
    return null;
  }
  if (params.sandbox.workdirValidation === "backend") {
    return await resolveBackendValidatedSandboxWorkdir(params);
  }
  return await resolveHostValidatedSandboxWorkdir(params);
}

export function formatUnavailableWorkdirFailure(workdir: string): string {
  return [
    `workdir "${workdir}" is unavailable or not a directory: command was not executed.`,
    'workdir is treated as a literal path; shell expansions such as "~" are not applied.',
    "Use an existing directory, omit an explicit workdir to use the default cwd, or update the configured default cwd.",
  ].join(" ");
}

export async function resolveExecWorkdir(params: {
  host: ExecHost;
  workdir?: string;
  defaultCwd?: string;
  nodeCwd?: string;
  sandbox?: BashSandboxConfig;
  participationRoot?: string;
}): Promise<ExecWorkdirResolution> {
  const confined = async (workdir: string) => {
    if (params.participationRoot) {
      const root = await fs.realpath(params.participationRoot).catch((error: unknown) => {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        throw new Error(
          `exec participation root "${params.participationRoot}" no longer exists: command was not executed. Restore that folder, or start a session in an existing one.`,
          { cause: error },
        );
      });
      const actual = await fs.realpath(workdir);
      if (!isPathInside(root, actual)) {
        throw new Error(
          `exec workdir is outside the participation root (${root}). Use a directory within that root.`,
        );
      }
    }
  };
  const explicitWorkdir = normalizeOptionalString(params.workdir);
  if (params.workdir !== undefined && params.workdir !== "" && !explicitWorkdir) {
    return unavailable(params.workdir);
  }

  if (params.host === "node") {
    if (params.participationRoot) {
      throw new Error(
        "Participating exec must stay on its host to enforce the participation root.",
      );
    }
    const remoteCwd = readNonBlankString(params.workdir) ?? readNonBlankString(params.nodeCwd);
    return remoteCwd ? { kind: "node", remoteCwd } : { kind: "node" };
  }

  const defaultCwd = normalizeOptionalString(params.defaultCwd);
  if (params.host === "sandbox") {
    const sandbox = params.sandbox;
    if (!sandbox) {
      throw new Error("exec internal error: sandbox workdir resolution requires sandbox config");
    }
    const requestedCwd = explicitWorkdir ?? defaultCwd ?? sandbox.containerWorkdir;
    const resolved = await resolveSandboxWorkdir({ workdir: requestedCwd, sandbox });
    if (resolved) {
      await confined(resolved.hostCwd);
      if (params.participationRoot) {
        const relativeRoot = path.relative(
          await fs.realpath(sandbox.workspaceDir),
          await fs.realpath(params.participationRoot),
        );
        const containerRoot = path.posix.resolve(
          sandbox.containerWorkdir,
          ...relativeRoot.split(path.sep),
        );
        const relative = path.posix.relative(containerRoot, resolved.containerCwd);
        if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
          throw new Error("exec workdir is outside the participation root in the sandbox.");
        }
      }
    }
    return resolved ? { kind: "sandbox", ...resolved } : unavailable(requestedCwd);
  }

  const requestedCwd = explicitWorkdir ?? defaultCwd ?? safeCurrentCwd();
  if (!requestedCwd) {
    return unavailable("current working directory");
  }
  let hostPath = requestedCwd;
  if (explicitWorkdir && defaultCwd && !path.isAbsolute(requestedCwd)) {
    const baseCwd = await resolveExistingHostWorkdir(defaultCwd);
    if (!baseCwd) {
      return unavailable(defaultCwd);
    }
    hostPath = `${baseCwd}${path.sep}${requestedCwd}`;
  }
  const resolved = await resolveExistingHostWorkdir(hostPath);
  if (resolved) {
    await confined(resolved);
  }
  return resolved ? { kind: "local", hostCwd: resolved } : unavailable(requestedCwd);
}
