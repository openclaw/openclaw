import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GUEST_FILESYSTEM_PYTHON } from "@openclaw/fs-safe/guest";
import {
  listAgentWorkspaceMemoryResourceIds,
  normalizeMemoryArtifactRelativePath,
  withAgentWorkspaceMemoryCopy,
  type AgentWorkspaceMemoryCopyV1,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import { isNotFoundPathError, lstatIfExists } from "openclaw/plugin-sdk/path-existence-runtime";
import { resolveEffectiveEnableState } from "openclaw/plugin-sdk/plugin-config-runtime";
import type {
  CreateSandboxBackendParams,
  OpenClawConfig,
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendFactory,
  SandboxBackendManager,
  SandboxFsBridge,
} from "openclaw/plugin-sdk/sandbox";
import {
  buildRemoteCommand,
  buildRemoteWorkdirValidationCommand,
  buildValidatedExecRemoteCommand,
  createRemoteShellSandboxFsBridge,
  disposeSshSandboxSession,
  prepareSshSandboxExec,
  resolvePreferredOpenClawTmpDir,
  runSshSandboxCommand,
  sanitizeEnvVars,
  shellEscape,
  withTempWorkspace,
} from "openclaw/plugin-sdk/sandbox";
import { canonicalPathFromExistingAncestor } from "openclaw/plugin-sdk/security-runtime";
import {
  asOptionalRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import type { OpenShellFsBridgeContext, OpenShellSandboxBackend } from "./backend.types.js";
import { createOpenShellSshSession, runOpenShellCli, type OpenShellExecContext } from "./cli.js";
import { resolveOpenShellPluginConfig, type ResolvedOpenShellPluginConfig } from "./config.js";
import {
  hasTrustedOpenShellCreationSource,
  withOpenShellCreationSource,
} from "./creation-source.js";
import { OpenShellFsBridge } from "./fs-bridge.js";
import {
  captureMirrorBaseline,
  createMirrorShadowMatcher,
  DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
  isMirrorWorkdir,
  type MirrorBaselineCapture,
  removeDownloadedWorkspacePath,
  replaceDirectoryContents,
  stageDirectoryContents,
} from "./mirror.js";
import {
  isOpenShellRemotePathInside,
  orderOpenShellWorkspaceRoots,
  resolveOpenShellWorkspaceRoot,
  resolveRemoteMaterializedSkillsWorkspaceDir,
  workspaceShadowPaths,
  type OpenShellWorkspaceRoot,
} from "./workspace-roots.js";

type CreateOpenShellSandboxBackendFactoryParams = {
  config: OpenClawConfig;
  pluginConfig: ResolvedOpenShellPluginConfig;
};

type PendingExec = {
  baseline?: Map<string, string>;
  cleanup: () => Promise<void>;
  workspaceLease?: OpenShellWorkspaceLease;
};

type OpenShellWorkspaceLease = {
  release: () => void;
};

type MemoryResourceResolutionContext = {
  resourceIds: readonly string[];
  commands: Map<string, Promise<SandboxBackendCommandResult>>;
  resetRoots?: readonly string[];
  replacedResourceIds: Set<string>;
};
type StagedWorkspaceUpload = {
  copies: AgentWorkspaceMemoryCopyV1["copies"];
  publish: () => Promise<void>;
};

const openShellWorkspaceOperations = new Map<string, Promise<void>>();
let openShellDetachedCreateSupport: { key: string; promise: Promise<boolean> } | undefined;
const REMOTE_MANAGED_ROOTS_EMPTY_SCRIPT =
  'for root in "$@"; do if [ -d "$root" ] && [ -n "$(ls -A "$root")" ]; then printf "1\\n"; exit 0; fi; done; printf "0\\n"';
const OPEN_SHELL_CANONICAL_ROOT_PYTHON = `
import os, sys
current = os.path.abspath(sys.argv[1])
missing = []
while True:
    try:
        os.lstat(current)
    except FileNotFoundError:
        parent, name = os.path.split(current)
        if parent == current:
            raise
        missing.append(name)
        current = parent
    else:
        os.stat(os.path.join(current, "."))
        sys.stdout.write(os.path.join(os.path.realpath(current, strict=True), *reversed(missing)))
        break
`;
const OPEN_SHELL_GUEST_MUTATION_PYTHON = `
import os, sys
guest = sys.argv.pop(1)
ignore_missing_parent = sys.argv.pop(1) == '1'
operation = sys.argv[1]
for index in ((2, 5) if operation == 'rename' else (2,)):
    root = sys.argv[index].rstrip('/') or '/'
    sys.argv[index] = root
    if not os.path.isabs(root) or os.path.islink(root):
        raise OSError('unsafe remote root: ' + root)
    if operation != 'remove':
        os.makedirs(root, exist_ok=True)
if operation == 'rename':
    target = os.path.join(sys.argv[5], sys.argv[6], sys.argv[7])
    if os.path.islink(target) or os.path.isdir(target):
        raise OSError('unsafe remote rename target: ' + target)
try:
    exec(guest)
except FileNotFoundError:
    if operation != 'remove' or not ignore_missing_parent:
        raise
`;
const ENSURE_OPEN_SHELL_REMOTE_REAL_DIRECTORY_SCRIPT = [
  "set -e",
  'target="$1"',
  'root="${2:-$1}"',
  'replace_blocking="${3:-0}"',
  'check_only="${4:-0}"',
  'case "$target" in /*) ;; *) echo "remote directory must be absolute: $target" >&2; exit 1 ;; esac',
  'case "$root" in /*) ;; *) echo "remote root must be absolute: $root" >&2; exit 1 ;; esac',
  'target="${target%/}"',
  'root="${root%/}"',
  '[ -n "$target" ] || target="/"',
  '[ -n "$root" ] || root="/"',
  'case "$target/" in "$root"/*|"$root/") ;; *) echo "remote directory must stay under root: $target" >&2; exit 1 ;; esac',
  'for path_to_check in "$target" "$root"; do',
  '  relative="${path_to_check#/}"',
  '  while [ -n "$relative" ]; do',
  '    part="${relative%%/*}"',
  '    if [ "$part" = "$relative" ]; then relative=""; else relative="${relative#*/}"; fi',
  '    [ -n "$part" ] || continue',
  '    case "$part" in "."|"..") echo "unsafe remote directory component: $part" >&2; exit 1 ;; esac',
  "  done",
  "done",
  'if [ -L "$root" ]; then echo "unsafe remote root symlink: $root" >&2; exit 1; fi',
  'if [ "$check_only" = "1" ] && [ ! -e "$root" ]; then exit 0; fi',
  'if [ "$check_only" != "1" ]; then mkdir -p -- "$root"; fi',
  'canonical_root="$(cd "$root" && pwd -P)"',
  'relative="${target#"$root"}"',
  'relative="${relative#/}"',
  'current="$canonical_root"',
  'while [ -n "$relative" ]; do',
  '  part="${relative%%/*}"',
  '  if [ "$part" = "$relative" ]; then relative=""; else relative="${relative#*/}"; fi',
  '  [ -n "$part" ] || continue',
  '  if [ "$current" = "/" ]; then next="/$part"; else next="$current/$part"; fi',
  '  if [ -L "$next" ]; then',
  '    if [ "$check_only" = "1" ] && [ "$replace_blocking" = "1" ]; then exit 0; fi',
  '    if [ "$replace_blocking" != "1" ]; then echo "unsafe remote directory symlink: $next" >&2; exit 1; fi',
  '    rm -rf -- "$next"',
  '  elif [ -e "$next" ] && [ ! -d "$next" ]; then',
  '    if [ "$check_only" = "1" ] && [ "$replace_blocking" = "1" ]; then exit 0; fi',
  '    if [ "$replace_blocking" != "1" ]; then echo "unsafe remote directory component: $next" >&2; exit 1; fi',
  '    rm -rf -- "$next"',
  "  fi",
  '  if [ -e "$next" ]; then',
  '    [ -d "$next" ] || { echo "unsafe remote directory component: $next" >&2; exit 1; }',
  '  elif [ "$check_only" = "1" ]; then',
  "    exit 0",
  "  else",
  '    mkdir -- "$next"',
  "  fi",
  '  current="$next"',
  "done",
].join("\n");

export function createOpenShellSandboxBackendFactory(
  params: CreateOpenShellSandboxBackendFactoryParams,
): SandboxBackendFactory {
  return async (createParams) => {
    if ((createParams.cfg.docker.binds?.length ?? 0) > 0) {
      throw new Error("OpenShell sandbox backend does not support sandbox.docker.binds.");
    }
    const { sandboxName, legacyRuntimeAdopted } = resolveOpenShellSandboxName({
      scopeKey: createParams.scopeKey,
      registeredRuntimeIds: createParams.registeredRuntimeIds,
    });
    const impl = new OpenShellSandboxBackendImpl({
      config: params.config,
      createParams,
      execContext: { config: params.pluginConfig, sandboxName },
      legacyRuntimeAdopted,
      remoteWorkspaceDir: params.pluginConfig.remoteWorkspaceDir,
      remoteAgentWorkspaceDir: params.pluginConfig.remoteAgentWorkspaceDir,
    });
    return impl.asHandle();
  };
}

export function createOpenShellSandboxBackendManager(params: {
  pluginConfig: ResolvedOpenShellPluginConfig;
}): SandboxBackendManager {
  return {
    async describeRuntime({ entry, config }) {
      const execContext: OpenShellExecContext = {
        config: resolveOpenShellPluginConfigFromConfig(config, params.pluginConfig),
        sandboxName: entry.containerName,
      };
      const result = await runOpenShellCli({
        context: execContext,
        args: ["sandbox", "get", entry.containerName, "--output", "json"],
      });
      const configuredSource = execContext.config.from;
      return {
        running: result.code === 0 && parseOpenShellSandboxPhase(result.stdout) === "Ready",
        actualConfigLabel: entry.image,
        configLabelMatch:
          entry.image === configuredSource && hasTrustedOpenShellCreationSource(result.stdout),
      };
    },
    async removeRuntime({ entry, config }) {
      const execContext: OpenShellExecContext = {
        config: resolveOpenShellPluginConfigFromConfig(config, params.pluginConfig),
        sandboxName: entry.containerName,
      };
      const result = await runOpenShellCli({
        context: execContext,
        args: ["sandbox", "delete", entry.containerName],
      });
      if (result.code !== 0) {
        throw new Error(result.stderr.trim() || "openshell sandbox delete failed");
      }
    },
  };
}

class OpenShellSandboxBackendImpl {
  private handle: OpenShellSandboxBackend | null = null;
  private ensurePromise: Promise<void> | null = null;
  private remoteSeedPending = false;
  private readonly workspaceAdmission = new AsyncLocalStorage<{ active: boolean }>();

  constructor(
    private readonly params: {
      config: OpenClawConfig;
      createParams: CreateSandboxBackendParams;
      execContext: OpenShellExecContext;
      legacyRuntimeAdopted: boolean;
      remoteWorkspaceDir: string;
      remoteAgentWorkspaceDir: string;
    },
  ) {}

  asHandle(): OpenShellSandboxBackend {
    if (this.handle) {
      return this.handle;
    }
    const runRemoteShellScript = (command: SandboxBackendCommandParams) =>
      this.params.execContext.config.mode === "mirror"
        ? this.runWorkspaceOperation(() => this.runRemoteShellScript(command), command.signal)
        : this.runRemoteShellScript(command);
    const handle: OpenShellSandboxBackend = {
      id: "openshell",
      runtimeId: this.params.execContext.sandboxName,
      runtimeLabel: this.params.execContext.sandboxName,
      workdir: this.params.remoteWorkspaceDir,
      env: this.params.createParams.cfg.docker.env,
      mode: this.params.execContext.config.mode,
      configLabel: this.params.execContext.config.from,
      configLabelKind: "Source",
      workdirValidation: "backend",
      validateWorkdir: async (workdir) => await this.validateWorkdir(workdir),
      workdirRoots: [this.params.remoteWorkspaceDir, this.params.remoteAgentWorkspaceDir],
      remoteWorkspaceDir: this.params.remoteWorkspaceDir,
      remoteAgentWorkspaceDir: this.params.remoteAgentWorkspaceDir,
      resolveMemoryResource: (remotePath, signal) => this.resolveMemoryResource(remotePath, signal),
      buildExecSpec: async ({ command, workdir, env, usePty }) => {
        const pending = await this.prepareExec({ command, workdir, env, usePty });
        return {
          argv: pending.argv,
          env: sanitizeEnvVars(process.env).allowed,
          stdinMode: "pipe-open",
          finalizeToken: pending.token,
        };
      },
      finalizeExec: async ({ token }) => {
        await this.finalizeExec(token as PendingExec | undefined);
      },
      runShellCommand: runRemoteShellScript,
      createFsBridge: ({ sandbox }) =>
        this.params.execContext.config.mode === "remote"
          ? createRemoteShellSandboxFsBridge({
              sandbox,
              runtime: handle,
            })
          : this.createMirrorFsBridge(sandbox),
      runRemoteShellScript,
    };
    this.handle = handle;
    return handle;
  }

  private async resolveMemoryResource(
    remotePath: string,
    signal?: AbortSignal,
    resolution?: MemoryResourceResolutionContext,
  ) {
    const worker = this.params.execContext.config.worker;
    if (!worker) {
      return undefined;
    }
    const segments = remotePath.split("/");
    if (
      !segments.some((_, index) =>
        normalizeMemoryArtifactRelativePath(segments.slice(index).join("/")),
      )
    ) {
      return undefined;
    }
    const fileTransfer = resolveEffectiveEnableState({
      id: "file-transfer",
      origin: "bundled",
      rootConfig: this.params.config,
      enabledByDefault: true,
    }).enabled
      ? asOptionalRecord(this.params.config.plugins?.entries?.["file-transfer"]?.config)
      : undefined;
    const retained = (
      resolution?.resourceIds ?? (await listAgentWorkspaceMemoryResourceIds())
    ).flatMap((id) => {
      const parsed: unknown = safeParseJson(id);
      return Array.isArray(parsed) &&
        parsed.length === 3 &&
        parsed[0] === "node" &&
        typeof parsed[1] === "string" &&
        typeof parsed[2] === "string"
        ? [{ nodeId: parsed[1], remoteRoot: parsed[2] }]
        : [];
    });
    const configured = [
      ...Object.values(asOptionalRecord(fileTransfer?.workspaces) ?? {}),
      ...retained,
    ].flatMap((value) => {
      const entry = asOptionalRecord(value);
      return typeof entry?.remoteRoot === "string" &&
        path.posix.isAbsolute(entry.remoteRoot) &&
        typeof entry.nodeId === "string"
        ? [{ nodeId: entry.nodeId, root: path.posix.resolve(entry.remoteRoot) }]
        : [];
    });
    if (configured.length === 0) {
      return undefined;
    }
    const run = (command: SandboxBackendCommandParams) => {
      if (!resolution) {
        return this.runRemoteShellScript(command);
      }
      const key = JSON.stringify([command.script, command.args]);
      let pending = resolution.commands.get(key);
      if (!pending) {
        pending = this.runRemoteShellScriptInternal(command);
        resolution.commands.set(key, pending);
      }
      return pending;
    };
    const result = await run({
      script: 'exec env "$1" "$2" "$3" node identity --json',
      args: [
        `OPENCLAW_STATE_DIR=${worker.stateDir}`,
        `OPENCLAW_CONFIG_PATH=${path.posix.join(worker.stateDir, "openclaw.json")}`,
        worker.nodeCommand,
      ],
      allowFailure: true,
      signal,
    });
    const identity = asOptionalRecord(safeParseJson(result.stdout.toString("utf8")));
    if (
      result.code !== 0 ||
      typeof identity?.deviceId !== "string" ||
      !/^[a-f0-9]{64}$/.test(identity.deviceId)
    ) {
      throw new Error("Could not identify the OpenShell canonical workspace node");
    }
    const matches = new Map<string, { version: 1; id: string; relativePath: string }>();
    const roots = new Set(
      configured.filter((entry) => entry.nodeId === identity.deviceId).map((entry) => entry.root),
    );
    for (const configuredRoot of roots) {
      const resolved = await run({
        script: 'python_script="$1"; shift; exec python3 -c "$python_script" "$@"',
        args: [OPEN_SHELL_CANONICAL_ROOT_PYTHON, configuredRoot],
        allowFailure: true,
        signal,
      });
      const observedRoot = resolved.stdout.toString("utf8");
      let canonicalRoot = observedRoot;
      const containingReset = resolution?.resetRoots?.find(
        (root) => root !== configuredRoot && isOpenShellRemotePathInside(root, configuredRoot),
      );
      if (containingReset) {
        const enclosing = await run({
          script: 'python_script="$1"; shift; exec python3 -c "$python_script" "$@"',
          args: [OPEN_SHELL_CANONICAL_ROOT_PYTHON, containingReset],
          allowFailure: true,
          signal,
        });
        if (enclosing.code !== 0 || enclosing.stdout.toString("utf8") !== containingReset) {
          throw new Error("Could not validate the OpenShell mirror reset root");
        }
        canonicalRoot = configuredRoot;
      }
      if ((!containingReset && resolved.code !== 0) || !path.posix.isAbsolute(canonicalRoot)) {
        if (normalizeMemoryArtifactRelativePath(path.posix.relative(configuredRoot, remotePath))) {
          throw new Error("Could not resolve the OpenShell canonical workspace root");
        }
        continue;
      }
      const relativePath = normalizeMemoryArtifactRelativePath(
        path.posix.relative(canonicalRoot, remotePath),
      );
      if (!relativePath) {
        continue;
      }
      if (canonicalRoot !== configuredRoot) {
        throw new Error(
          "File Transfer canonical workspace must use its resolved root: " + canonicalRoot,
        );
      }
      const id = JSON.stringify(["node", identity.deviceId, canonicalRoot]);
      if (containingReset && (resolved.code !== 0 || observedRoot !== canonicalRoot)) {
        resolution?.replacedResourceIds.add(id);
      }
      matches.set(id, { version: 1, id, relativePath });
    }
    if (matches.size > 1) {
      throw new Error("OpenShell memory mutation overlaps multiple canonical workspaces");
    }
    return matches.values().next().value;
  }

  private createRemoteMemoryReader(sandbox?: OpenShellFsBridgeContext): SandboxFsBridge {
    const { createParams, remoteWorkspaceDir, remoteAgentWorkspaceDir, execContext } = this.params;
    return createRemoteShellSandboxFsBridge({
      sandbox: sandbox ?? {
        workspaceDir: createParams.workspaceDir,
        agentWorkspaceDir: createParams.agentWorkspaceDir,
        skillsWorkspaceDir: createParams.skillsWorkspaceDir,
        workspaceAccess: createParams.cfg.workspaceAccess,
        containerName: execContext.sandboxName,
        containerWorkdir: remoteWorkspaceDir,
        docker: createParams.cfg.docker,
      },
      runtime: {
        remoteWorkspaceDir,
        remoteAgentWorkspaceDir,
        runRemoteShellScript: (command) => this.runRemoteShellScriptInternal(command),
      },
    });
  }

  private createMirrorFsBridge(sandbox: OpenShellFsBridgeContext): SandboxFsBridge {
    const remote = this.createRemoteMemoryReader(sandbox);
    const bridge = new OpenShellFsBridge(sandbox, {
      remoteAgentWorkspaceDir: this.params.remoteAgentWorkspaceDir,
      mkdirpRemotePath: (remotePath, signal) => this.mkdirpRemotePath(remotePath, signal),
      removeRemotePath: (remotePath, params) => this.removeRemotePath(remotePath, params),
      renameRemotePath: (from, to, signal) => this.renameRemotePath(from, to, signal),
      syncLocalPathToRemote: (localPath, remotePath) =>
        this.syncLocalPathToRemote(localPath, remotePath),
    });
    return {
      get pathMappings() {
        return bridge.pathMappings;
      },
      resolvePath: (params) => bridge.resolvePath(params),
      withMemoryMutation: (operation, signal) => this.runWorkspaceOperation(operation, signal),
      resolveMemoryResource: (params) =>
        this.runWorkspaceOperation(
          () => this.resolveMemoryResource(bridge.resolvePath(params).containerPath, params.signal),
          params.signal,
        ),
      readMemoryResource: (params) =>
        remote.readFile({ ...params, filePath: bridge.resolvePath(params).containerPath }),
      readFile: (params) =>
        this.runWorkspaceOperation(() => bridge.readFile(params), params.signal),
      readDirectory: (params) =>
        this.runWorkspaceOperation(() => bridge.readDirectory(params), params.signal),
      writeFile: (params) =>
        this.runWorkspaceOperation(() => bridge.writeFile(params), params.signal),
      createFileExclusive: (params) =>
        this.runWorkspaceOperation(() => bridge.createFileExclusive(params), params.signal),
      mkdirp: (params) => this.runWorkspaceOperation(() => bridge.mkdirp(params), params.signal),
      remove: (params) => this.runWorkspaceOperation(() => bridge.remove(params), params.signal),
      rename: (params) => this.runWorkspaceOperation(() => bridge.rename(params), params.signal),
      stat: (params) => this.runWorkspaceOperation(() => bridge.stat(params), params.signal),
    };
  }

  private async runWorkspaceOperation<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.workspaceAdmission.getStore()?.active) {
      return operation();
    }
    const lease = await this.acquireWorkspaceLease();
    const admission = { active: true };
    try {
      signal?.throwIfAborted();
      return await this.workspaceAdmission.run(admission, operation);
    } finally {
      admission.active = false;
      lease.release();
    }
  }

  private async acquireWorkspaceLease(): Promise<OpenShellWorkspaceLease> {
    const { config, sandboxName } = this.params.execContext;
    const keys = [
      `host:${await canonicalPathFromExistingAncestor(this.params.createParams.workspaceDir)}`,
      `runtime:${JSON.stringify([
        config.gatewayEndpoint ?? "",
        config.gateway ?? "",
        config.workspace ?? process.env.OPENSHELL_WORKSPACE ?? "",
        sandboxName,
      ])}`,
    ].toSorted();
    const acquired = createDeferred<() => void>();
    void enqueueKeyedTask({
      tails: openShellWorkspaceOperations,
      keys,
      task: () => new Promise<void>(acquired.resolve),
    });
    return { release: await acquired.promise };
  }

  async prepareExec(params: {
    command: string;
    workdir?: string;
    env: Record<string, string>;
    usePty: boolean;
  }): Promise<{ argv: string[]; token: PendingExec }> {
    const remoteWorkdir = params.workdir ?? this.params.remoteWorkspaceDir;
    const remoteCommand = buildValidatedExecRemoteCommand({
      command: params.command,
      workdir: remoteWorkdir,
      env: {},
    });
    const workspaceLease =
      this.params.execContext.config.mode === "mirror"
        ? await this.acquireWorkspaceLease()
        : undefined;
    try {
      await this.ensureSandboxExists();
      const baseline = workspaceLease ? new Map<string, string>() : undefined;
      if (baseline) {
        await this.syncWorkspaceToRemote(baseline);
        this.remoteSeedPending = false;
      }
      const sshSession = await createOpenShellSshSession({
        context: this.params.execContext,
      });
      try {
        const prepared = await prepareSshSandboxExec({
          session: sshSession,
          remoteCommand,
          env: params.env,
          tty: params.usePty,
        });
        return {
          argv: prepared.argv,
          token: {
            baseline,
            workspaceLease,
            cleanup: async () => {
              try {
                await prepared.cleanup();
              } finally {
                await disposeSshSandboxSession(sshSession);
              }
            },
          },
        };
      } catch (error) {
        await disposeSshSandboxSession(sshSession);
        throw error;
      }
    } catch (error) {
      workspaceLease?.release();
      throw error;
    }
  }

  async validateWorkdir(workdir: string): Promise<string | null> {
    if (this.params.execContext.config.mode === "mirror") {
      return await this.runWorkspaceOperation(() => this.validateMirrorWorkdir(workdir));
    }
    await this.ensureSandboxExists();
    const sshSession = await createOpenShellSshSession({ context: this.params.execContext });
    try {
      let root = this.params.remoteWorkspaceDir;
      try {
        root = this.resolveRemoteTarget(workdir).root;
      } catch {}
      const result = await runSshSandboxCommand({
        session: sshSession,
        remoteCommand: buildRemoteWorkdirValidationCommand({
          workdir,
          root,
        }),
        allowFailure: true,
      });
      return result.code === 0 ? result.stdout.toString("utf8").trim() || null : null;
    } finally {
      await disposeSshSandboxSession(sshSession);
    }
  }

  private async validateMirrorWorkdir(workdir: string): Promise<string | null> {
    const normalized = normalizeRemotePath(workdir);
    const roots = this.workspaceUploadRoots();
    if (!roots.some((root) => isOpenShellRemotePathInside(root.remote, normalized))) {
      return null;
    }
    const { cfg, skillsWorkspaceDir } = this.params.createParams;
    if (cfg.workspaceAccess === "rw" && skillsWorkspaceDir) {
      roots.push({
        remote: resolveRemoteMaterializedSkillsWorkspaceDir(this.params.remoteWorkspaceDir),
        local: skillsWorkspaceDir,
        owner: "workspace",
      });
    }
    let createdAncestor = false;
    for (const root of roots.toReversed()) {
      if (!isOpenShellRemotePathInside(root.remote, normalized)) {
        createdAncestor ||= isOpenShellRemotePathInside(normalized, root.remote);
        continue;
      }
      if (createdAncestor) {
        return normalized;
      }
      const relative = path.posix.relative(root.remote, normalized);
      if (!relative) {
        return normalized;
      }
      return (await isMirrorWorkdir(
        root.local,
        relative.split("/"),
        root.local === skillsWorkspaceDir,
      ))
        ? normalized
        : null;
    }
    return createdAncestor ? normalized : null;
  }

  async finalizeExec(token?: PendingExec): Promise<void> {
    const workspaceLease =
      token?.workspaceLease ??
      (this.params.execContext.config.mode === "mirror"
        ? await this.acquireWorkspaceLease()
        : undefined);
    try {
      if (this.params.execContext.config.mode === "mirror") {
        await this.syncWorkspaceFromRemote(token?.baseline);
      }
    } finally {
      try {
        await token?.cleanup();
      } finally {
        workspaceLease?.release();
      }
    }
  }

  async runRemoteShellScript(
    params: SandboxBackendCommandParams,
  ): Promise<SandboxBackendCommandResult> {
    await this.ensureSandboxExists();
    if (this.params.execContext.config.mode === "mirror") {
      await this.maybeSeedRemoteWorkspace();
    }
    return await this.runRemoteShellScriptInternal(params);
  }

  async mkdirpRemotePath(remotePath: string, signal?: AbortSignal): Promise<void> {
    const target = this.resolveRemoteTarget(remotePath);
    await this.runPinnedRemotePathMutation({
      args: ["mkdirp", target.root, target.relativePath],
      signal,
    });
  }

  async removeRemotePath(
    remotePath: string,
    params?: {
      recursive?: boolean;
      signal?: AbortSignal;
      ignoreMissing?: boolean;
    },
  ): Promise<void> {
    const target = this.resolveRemoteTarget(remotePath);
    await this.runPinnedRemotePathMutation({
      args: [
        "remove",
        target.root,
        path.posix.dirname(target.relativePath) === "."
          ? ""
          : path.posix.dirname(target.relativePath),
        path.posix.basename(target.relativePath),
        params?.recursive ? "1" : "0",
        "1",
      ],
      ignoreMissingParent: params?.ignoreMissing,
      signal: params?.signal,
    });
  }

  async renameRemotePath(
    fromRemotePath: string,
    toRemotePath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const from = this.resolveRemoteTarget(fromRemotePath);
    const to = this.resolveRemoteTarget(toRemotePath);
    await this.runPinnedRemotePathMutation({
      args: [
        "rename",
        from.root,
        path.posix.dirname(from.relativePath) === "." ? "" : path.posix.dirname(from.relativePath),
        path.posix.basename(from.relativePath),
        to.root,
        path.posix.dirname(to.relativePath) === "." ? "" : path.posix.dirname(to.relativePath),
        path.posix.basename(to.relativePath),
        "1",
      ],
      signal,
    });
  }

  private async runRemoteShellScriptInternal(
    params: SandboxBackendCommandParams,
  ): Promise<SandboxBackendCommandResult> {
    const session = await createOpenShellSshSession({
      context: this.params.execContext,
    });
    try {
      return await runSshSandboxCommand({
        session,
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          params.script,
          "openclaw-openshell-fs",
          ...(params.args ?? []),
        ]),
        stdin: params.stdin,
        allowFailure: params.allowFailure,
        signal: params.signal,
      });
    } finally {
      await disposeSshSandboxSession(session);
    }
  }

  async syncLocalPathToRemote(localPath: string, remotePath: string): Promise<void> {
    await this.ensureSandboxExists();
    await this.maybeSeedRemoteWorkspace();
    const target = this.resolveRemoteTarget(remotePath);
    const stats = await lstatIfExists(localPath, "ENOENT");
    if (!stats || stats.isSymbolicLink()) {
      await this.removeRemotePath(remotePath, { recursive: true, ignoreMissing: true });
      return;
    }
    if (stats.isDirectory()) {
      await this.mkdirpRemotePath(remotePath);
      return;
    }
    await this.runPinnedRemotePathMutation({
      args: [
        "mkdirp",
        target.root,
        path.posix.dirname(target.relativePath) === "."
          ? ""
          : path.posix.dirname(target.relativePath),
      ],
    });
    const destination = await this.resolveMemoryResource(remotePath);
    if (!destination) {
      await this.uploadFileToRemote(localPath, remotePath);
      return;
    }
    const sourceWorkspaceDir = this.workspaceUploadRoots()
      .toReversed()
      .find((root) => isOpenShellRemotePathInside(root.remote, remotePath))?.local;
    if (!sourceWorkspaceDir) {
      throw new Error("OpenShell mirror source has no workspace owner");
    }
    const reader = this.createRemoteMemoryReader();
    await withTempWorkspace(
      { rootDir: resolveOpenShellTmpRoot(), prefix: "openclaw-openshell-upload-" },
      async ({ dir }) => {
        const stagedPath = path.join(dir, path.basename(localPath));
        await fs.copyFile(localPath, stagedPath);
        await withAgentWorkspaceMemoryCopy({
          version: 1,
          copies: [
            {
              sourceWorkspaceDir,
              sourceRelativePath: path
                .relative(sourceWorkspaceDir, localPath)
                .split(path.sep)
                .join("/"),
              content: await fs.readFile(stagedPath),
              destination,
              readDestination: async () => {
                try {
                  return await reader.readFile({ filePath: remotePath });
                } catch (error) {
                  if (isNotFoundPathError(error)) {
                    return undefined;
                  }
                  throw error;
                }
              },
            },
          ],
          publish: () => this.uploadFileToRemote(stagedPath, remotePath),
        });
      },
    );
  }

  private async uploadFileToRemote(localPath: string, remotePath: string): Promise<void> {
    await this.runCli(
      [
        "sandbox",
        "upload",
        "--no-git-ignore",
        this.params.execContext.sandboxName,
        localPath,
        remotePath,
      ],
      "openshell sandbox upload failed",
    );
  }

  private async runCli(args: string[], failureMessage?: string, timeoutMs?: number) {
    const result = await runOpenShellCli({
      context: this.params.execContext,
      args,
      cwd: this.params.createParams.workspaceDir,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    if (failureMessage && result.code !== 0) {
      throw new Error(result.stderr.trim() || failureMessage);
    }
    return result;
  }

  private async runPinnedRemotePathMutation(params: {
    args: string[];
    ignoreMissingParent?: boolean;
    signal?: AbortSignal;
  }): Promise<SandboxBackendCommandResult> {
    return await this.runRemoteShellScript({
      script: 'python_script="$1"; shift; python3 -c "$python_script" "$@"',
      args: [
        OPEN_SHELL_GUEST_MUTATION_PYTHON,
        GUEST_FILESYSTEM_PYTHON,
        params.ignoreMissingParent ? "1" : "0",
        ...params.args,
      ],
      signal: params.signal,
    });
  }

  private resolveRemoteTarget(remotePath: string): { root: string; relativePath: string } {
    const normalized = normalizeRemotePath(remotePath);
    const roots = [
      {
        remote: normalizeRemotePath(this.params.remoteWorkspaceDir),
        owner: "workspace" as const,
        value: undefined,
      },
      {
        remote: normalizeRemotePath(this.params.remoteAgentWorkspaceDir),
        owner: "agent" as const,
        value: undefined,
      },
    ];
    const root = resolveOpenShellWorkspaceRoot(roots, normalized)?.remote;
    if (root) {
      const relativePath = path.posix.relative(root, normalized);
      return { root, relativePath: relativePath === "." ? "" : relativePath };
    }
    throw new Error(`Remote path escapes OpenShell managed roots: ${remotePath}`);
  }

  private async ensureSandboxExists(): Promise<void> {
    if (this.ensurePromise) {
      return await this.ensurePromise;
    }
    const initialize = async () => {
      await this.ensureSandboxExistsInner();
      if (
        this.params.execContext.config.mode === "remote" &&
        !(await this.maybeSeedRemoteWorkspace())
      ) {
        await this.syncSkillsWorkspaceToRemote();
      }
    };
    this.ensurePromise =
      this.params.execContext.config.mode === "remote"
        ? this.runWorkspaceOperation(initialize)
        : initialize();
    try {
      await this.ensurePromise;
    } catch (error) {
      this.ensurePromise = null;
      throw error;
    }
  }

  private async ensureSandboxExistsInner(): Promise<void> {
    const getResult = await this.runCli([
      "sandbox",
      "get",
      this.params.execContext.sandboxName,
      "--output",
      "json",
    ]);
    if (getResult.code === 0) {
      if (!hasTrustedOpenShellCreationSource(getResult.stdout)) {
        const name = shellEscape(this.params.execContext.sandboxName);
        const command = `openclaw sandbox recreate --session ${shellEscape(this.params.createParams.scopeKey)}`;
        throw new Error(
          `OpenShell sandbox ${JSON.stringify(this.params.execContext.sandboxName)} has no verified creation-source provenance. Its files have been preserved. Export any remote work with \`openshell sandbox download ${name} ${shellEscape(this.params.remoteWorkspaceDir)} <backup-directory>\` (and ${shellEscape(this.params.remoteAgentWorkspaceDir)} if needed). Verify the backup, stop the OpenClaw Gateway through its service owner, wait for state ownership to release, then run \`${command}\` while the original OpenShell gateway and workspace are selected. Moving a policy file does not verify an existing sandbox.`,
        );
      }
      if (this.params.legacyRuntimeAdopted) {
        const phase = parseOpenShellSandboxPhase(getResult.stdout);
        if (!phase) {
          throw this.buildLegacyRuntimeUnavailableError(
            "OpenShell did not report a lifecycle phase for this sandbox.",
          );
        }
        if (phase !== "Ready") {
          throw this.buildLegacyRuntimeUnavailableError(`OpenShell reports phase "${phase}".`);
        }
      }
      if (
        this.params.execContext.config.mode === "remote" &&
        (await this.remoteManagedRootsEmpty())
      ) {
        this.remoteSeedPending = true;
      }
      return;
    }
    if (this.params.legacyRuntimeAdopted) {
      throw this.buildLegacyRuntimeUnavailableError(getResult.stderr.trim());
    }
    if (!/\bsandbox not found\b/iu.test(getResult.stderr)) {
      throw new Error(getResult.stderr.trim() || "openshell sandbox get failed");
    }
    const detachedCreateSupported = await this.supportsDetachedSandboxCreation();
    await withOpenShellCreationSource({
      config: this.params.config,
      pluginConfig: this.params.execContext.config,
      createParams: this.params.createParams,
      run: async (source) => {
        const createArgs = [
          "sandbox",
          "create",
          "--name",
          this.params.execContext.sandboxName,
          "--from",
          source.from,
          ...(source.policy ? ["--policy", source.policy] : []),
          "--annotation",
          source.annotation,
          ...(this.params.execContext.config.gpu ? ["--gpu"] : []),
          ...(this.params.execContext.config.autoProviders
            ? ["--auto-providers"]
            : ["--no-auto-providers"]),
          ...this.params.execContext.config.providers.flatMap((provider) => [
            "--provider",
            provider,
          ]),
          ...(detachedCreateSupported ? ["--detach", "--", "sleep", "infinity"] : ["--", "true"]),
        ];
        const created = await runOpenShellCli({
          context: this.params.execContext,
          args: createArgs,
          cwd: source.cwd,
          env: source.env,
          timeoutMs: Math.max(this.params.execContext.config.timeoutMs, 300_000),
        });
        if (created.code !== 0) {
          throw new Error(created.stderr.trim() || "openshell sandbox create failed");
        }
      },
    });
    this.remoteSeedPending = true;
  }

  private async supportsDetachedSandboxCreation(): Promise<boolean> {
    const { config } = this.params.execContext;
    const cliIdentity = JSON.stringify([
      config.command,
      config.gatewayEndpoint ?? "",
      config.gateway ?? "",
      config.workspace ?? process.env.OPENSHELL_WORKSPACE ?? "",
    ]);
    let support =
      openShellDetachedCreateSupport?.key === cliIdentity
        ? openShellDetachedCreateSupport.promise
        : undefined;
    if (!support) {
      support = (async () => {
        const result = await this.runCli(
          ["sandbox", "create", "--help"],
          "openshell sandbox create capability check failed",
        );
        return /^\s*--detach(?:\s|$)/mu.test(result.stdout);
      })();
      openShellDetachedCreateSupport = { key: cliIdentity, promise: support };
    }
    try {
      return await support;
    } catch (error) {
      if (openShellDetachedCreateSupport?.promise === support) {
        openShellDetachedCreateSupport = undefined;
      }
      throw error;
    }
  }

  private buildLegacyRuntimeUnavailableError(detail: string): Error {
    const recreateCommand = `openclaw sandbox recreate --session ${shellEscape(this.params.createParams.scopeKey)}`;
    return new Error(
      [
        `Registered legacy OpenShell sandbox "${this.params.execContext.sandboxName}" is not usable.`,
        detail,
        `OpenClaw will not recreate this retired runtime name. Run \`${recreateCommand}\` to migrate this scope to the current naming format.`,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }

  private workspaceUploadRoots(): Array<{
    remote: string;
    local: string;
    owner: "workspace" | "agent";
  }> {
    const { createParams, remoteWorkspaceDir, remoteAgentWorkspaceDir } = this.params;
    const roots: OpenShellWorkspaceRoot<string>[] = [
      { remote: remoteWorkspaceDir, owner: "workspace", value: createParams.workspaceDir },
    ];
    if (
      createParams.cfg.workspaceAccess !== "none" &&
      path.resolve(createParams.agentWorkspaceDir) !== path.resolve(createParams.workspaceDir)
    ) {
      roots.push({
        remote: remoteAgentWorkspaceDir,
        owner: "agent",
        value: createParams.agentWorkspaceDir,
      });
    }
    return orderOpenShellWorkspaceRoots(roots).map(({ remote, owner, value: local }) => ({
      remote,
      local,
      owner,
    }));
  }

  private async syncWorkspaceToRemote(
    baseline?: Map<string, string>,
    published?: () => void,
  ): Promise<void> {
    const roots = this.workspaceUploadRoots();
    const stage = async (index: number, plans: StagedWorkspaceUpload[]): Promise<void> => {
      const root = roots[index];
      if (!root) {
        await this.withStagedSkillsUpload(
          async (skills) => {
            const all = skills ? [...plans, skills] : plans;
            await withAgentWorkspaceMemoryCopy({
              version: 1,
              copies: all.flatMap((plan) => plan.copies),
              publish: async () => {
                for (const plan of all) {
                  await plan.publish();
                }
                published?.();
              },
            });
          },
          roots.map((uploadRoot) => uploadRoot.remote),
        );
        return;
      }
      const containingRoot = roots
        .slice(0, index)
        .toReversed()
        .find((candidate) => isOpenShellRemotePathInside(candidate.remote, root.remote));
      await this.withStagedUpload(
        root.local,
        root.remote,
        root.owner === "workspace" && baseline
          ? {
              entries: baseline,
              isShadow: await createMirrorShadowMatcher(
                root.local,
                workspaceShadowPaths(root.remote, roots.slice(index + 1)),
              ),
            }
          : undefined,
        async (plan) =>
          stage(index + 1, [
            ...plans,
            {
              copies: plan.copies,
              publish: async () => {
                await this.resetRemoteUploadRoot(root.remote, containingRoot?.remote);
                await plan.publish();
              },
            },
          ]),
        workspaceShadowPaths(root.remote, roots.slice(index + 1)),
        roots.map((uploadRoot) => uploadRoot.remote),
      );
    };
    await stage(0, []);
  }

  private async resetRemoteUploadRoot(remote: string, containingRoot?: string): Promise<void> {
    await this.runRemoteShellScriptInternal({
      script: `${ENSURE_OPEN_SHELL_REMOTE_REAL_DIRECTORY_SCRIPT}\nfind "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`,
      args: [remote, containingRoot ?? remote, containingRoot ? "1" : "0"],
    });
  }

  private async withStagedSkillsUpload(
    run: (plan: StagedWorkspaceUpload | undefined) => Promise<void>,
    resetRoots: readonly string[] = [],
  ): Promise<void> {
    if (
      this.params.createParams.cfg.workspaceAccess !== "rw" ||
      !this.params.createParams.skillsWorkspaceDir
    ) {
      return await run(undefined);
    }
    const remoteSkillsWorkspaceDir = resolveRemoteMaterializedSkillsWorkspaceDir(
      this.params.remoteWorkspaceDir,
    );
    await this.runRemoteShellScriptInternal({
      script: ENSURE_OPEN_SHELL_REMOTE_REAL_DIRECTORY_SCRIPT,
      args: [
        remoteSkillsWorkspaceDir,
        this.params.remoteWorkspaceDir,
        resetRoots.length ? "1" : "0",
        "1",
      ],
    });
    const stats = await lstatIfExists(this.params.createParams.skillsWorkspaceDir, "ENOENT");
    const clear = () =>
      this.resetRemoteUploadRoot(remoteSkillsWorkspaceDir, this.params.remoteWorkspaceDir);
    if (!stats?.isDirectory() || stats.isSymbolicLink()) {
      return await run({ copies: [], publish: clear });
    }
    await this.withStagedUpload(
      this.params.createParams.skillsWorkspaceDir,
      remoteSkillsWorkspaceDir,
      undefined,
      (plan) =>
        run({
          copies: plan.copies,
          publish: async () => {
            await clear();
            await plan.publish();
          },
        }),
      [],
      resetRoots,
    );
  }

  private async syncSkillsWorkspaceToRemote(): Promise<void> {
    await this.withStagedSkillsUpload(async (plan) => {
      if (plan) {
        await withAgentWorkspaceMemoryCopy({ version: 1, ...plan });
      }
    });
  }

  private async syncWorkspaceFromRemote(baseline?: Map<string, string>): Promise<void> {
    const roots = this.workspaceUploadRoots();
    for (const [index, root] of roots.entries()) {
      if (root.owner === "agent") {
        continue;
      }
      await withTempWorkspace(
        { rootDir: resolveOpenShellTmpRoot(), prefix: "openclaw-openshell-sync-" },
        async ({ dir: tmpDir }) => {
          await this.runCli(
            ["sandbox", "download", this.params.execContext.sandboxName, root.remote, tmpDir],
            "openshell sandbox download failed",
          );
          const shadowPaths = workspaceShadowPaths(root.remote, roots.slice(index + 1));
          for (const shadow of shadowPaths) {
            await removeDownloadedWorkspacePath(tmpDir, shadow.split("/"));
          }
          await replaceDirectoryContents({
            sourceDir: tmpDir,
            targetDir: root.local,
            isShadow: await createMirrorShadowMatcher(root.local, shadowPaths),
            merge: baseline && { baseline, recoveryRoot: path.dirname(tmpDir) },
            excludeDirs: DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
          });
        },
      );
    }
  }

  private async withStagedUpload(
    localPath: string,
    remotePath: string,
    baseline: MirrorBaselineCapture | undefined,
    run: (plan: StagedWorkspaceUpload) => Promise<void>,
    shadows: readonly string[] = [],
    resetRoots: readonly string[] = [],
  ): Promise<void> {
    await withTempWorkspace(
      { rootDir: resolveOpenShellTmpRoot(), prefix: "openclaw-openshell-upload-" },
      async ({ dir: tmpDir }) => {
        const remoteRootName = path.posix.basename(normalizeRemotePath(remotePath));
        const stagedRoot = path.join(tmpDir, remoteRootName);
        await stageDirectoryContents({
          sourceDir: localPath,
          targetDir: stagedRoot,
          excludeDirs: DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
        });
        for (const shadow of shadows) {
          await removeDownloadedWorkspacePath(stagedRoot, shadow.split("/"));
        }
        if (baseline) {
          await captureMirrorBaseline(stagedRoot, baseline, localPath);
        }
        const resolution: MemoryResourceResolutionContext | undefined = this.params.execContext
          .config.worker
          ? {
              resourceIds: await listAgentWorkspaceMemoryResourceIds(),
              commands: new Map(),
              resetRoots,
              replacedResourceIds: new Set(),
            }
          : undefined;
        const reader = resolution && this.createRemoteMemoryReader();
        const entries = (await fs.readdir(stagedRoot)).toSorted();
        const copies: Array<AgentWorkspaceMemoryCopyV1["copies"][number]> = [];
        let publishing = false;
        for (const entry of entries) {
          const collect = async (relativePath: string): Promise<void> => {
            const stagedPath = path.join(stagedRoot, relativePath);
            const stats = await fs.lstat(stagedPath);
            if (stats.isDirectory()) {
              for (const name of (await fs.readdir(stagedPath)).toSorted()) {
                await collect(path.join(relativePath, name));
              }
              return;
            }
            if (!stats.isFile() || !relativePath.endsWith(".md") || !resolution || !reader) {
              return;
            }
            const sourceRelativePath = relativePath.split(path.sep).join("/");
            const target = path.posix.join(remotePath, sourceRelativePath);
            const destination = await this.resolveMemoryResource(target, undefined, resolution);
            if (!destination) {
              return;
            }
            copies.push({
              sourceWorkspaceDir: localPath,
              sourceRelativePath,
              content: await fs.readFile(stagedPath),
              destination,
              readDestination: async () => {
                if (!publishing && resolution.replacedResourceIds.has(destination.id)) {
                  return undefined;
                }
                try {
                  const destinationStats = await reader.stat({ filePath: target });
                  return destinationStats?.type === "file"
                    ? await reader.readFile({ filePath: target })
                    : undefined;
                } catch (error: unknown) {
                  if (isNotFoundPathError(error)) {
                    return undefined;
                  }
                  throw error;
                }
              },
            });
          };
          if (resolution) {
            await collect(entry);
          }
        }
        await run({
          copies,
          publish: async () => {
            publishing = true;
            for (const entry of entries) {
              await this.uploadFileToRemote(
                path.join(stagedRoot, entry),
                `${normalizeRemotePath(remotePath)}/`,
              );
            }
          },
        });
      },
    );
  }

  private async remoteManagedRootsEmpty(): Promise<boolean> {
    const result = await this.runRemoteShellScriptInternal({
      script: REMOTE_MANAGED_ROOTS_EMPTY_SCRIPT,
      args: [this.params.remoteWorkspaceDir, this.params.remoteAgentWorkspaceDir],
    });
    return result.stdout.toString("utf8").trim() === "0";
  }

  private async maybeSeedRemoteWorkspace(): Promise<boolean> {
    if (!this.remoteSeedPending) {
      return false;
    }
    this.remoteSeedPending = false;
    let published = false;
    try {
      await this.syncWorkspaceToRemote(undefined, () => {
        published = true;
      });
      return true;
    } catch (error) {
      this.remoteSeedPending = !published;
      throw error;
    }
  }
}

function resolveOpenShellPluginConfigFromConfig(
  config: OpenClawConfig,
  fallback: ResolvedOpenShellPluginConfig,
): ResolvedOpenShellPluginConfig {
  const pluginConfig = config.plugins?.entries?.openshell?.config;
  if (!pluginConfig) {
    return fallback;
  }
  return resolveOpenShellPluginConfig(pluginConfig);
}

function buildOpenShellSandboxName(scopeKey: string): string {
  const trimmed = scopeKey.trim() || "session";
  if (/:workspace:[a-f0-9]{32}$/i.test(trimmed)) {
    const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 20);
    const encoded = BigInt(`0x${hash}`).toString(36).padStart(16, "0");
    return `oc-${encoded}`;
  }
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  return `oc-${hash}`;
}

function buildLegacyOpenShellSandboxName(scopeKey: string): string {
  const trimmed = scopeKey.trim() || "session";
  const safe = normalizeLowercaseStringOrEmpty(trimmed)
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const hash = Array.from(trimmed).reduce(
    (acc, char) => ((acc * 33) ^ char.charCodeAt(0)) >>> 0,
    5381,
  );
  return `openclaw-${safe || "session"}-${hash.toString(16).slice(0, 8)}`;
}

function resolveOpenShellSandboxName(params: {
  scopeKey: string;
  registeredRuntimeIds?: readonly string[];
}): { sandboxName: string; legacyRuntimeAdopted: boolean } {
  const sandboxName = buildOpenShellSandboxName(params.scopeKey);
  if (params.registeredRuntimeIds?.includes(sandboxName)) {
    return { sandboxName, legacyRuntimeAdopted: false };
  }
  const legacySandboxName = buildLegacyOpenShellSandboxName(params.scopeKey);
  if (params.registeredRuntimeIds?.includes(legacySandboxName)) {
    return { sandboxName: legacySandboxName, legacyRuntimeAdopted: true };
  }
  return { sandboxName, legacyRuntimeAdopted: false };
}

function parseOpenShellSandboxPhase(stdout: string): string | undefined {
  const parsed = asOptionalRecord(safeParseJson<unknown>(stdout));
  return typeof parsed?.phase === "string" ? parsed.phase : undefined;
}

function resolveOpenShellTmpRoot(): string {
  return path.resolve(resolvePreferredOpenClawTmpDir());
}

function normalizeRemotePath(remotePath: string): string {
  const normalized = path.posix.normalize(remotePath.replace(/\\/g, "/"));
  if (!path.posix.isAbsolute(normalized)) {
    throw new Error(`OpenShell remote path must be absolute: ${remotePath}`);
  }
  return normalized;
}
