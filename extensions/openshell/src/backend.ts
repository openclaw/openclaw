import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GUEST_FILESYSTEM_PYTHON } from "@openclaw/fs-safe/guest";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import { hasNodeErrorCode, lstatIfExists } from "openclaw/plugin-sdk/path-existence-runtime";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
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
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type {
  OpenShellFsBridgeContext,
  OpenShellMirrorSyncContext,
  OpenShellSandboxBackend,
  OpenShellSkillsWorkspacePublication,
} from "./backend.types.js";
import { createOpenShellSshSession, runOpenShellCli, type OpenShellExecContext } from "./cli.js";
import { resolveOpenShellPluginConfig, type ResolvedOpenShellPluginConfig } from "./config.js";
import {
  hasTrustedOpenShellCreationSource,
  withOpenShellCreationSource,
} from "./creation-source.js";
import { OpenShellFsBridge } from "./fs-bridge.js";
import { LEGACY_SKILLS_PUBLICATION_PROBE_PYTHON } from "./legacy-skills-probe.js";
import {
  captureMirrorBaseline,
  createMirrorShadowMatcher,
  DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS,
  isMirrorHostOnlyPath,
  isMirrorWorkdir,
  isOwnedMirrorStage,
  mirrorPublicationExcludes,
  type MirrorBaselineCapture,
  removeDownloadedWorkspacePath,
  replaceDirectoryContents,
  stageDirectoryContents,
} from "./mirror.js";
import {
  isOpenShellRemotePathInside,
  openShellPublicationPlan,
  resolveOpenShellWorkspaceRoot,
  resolveRemoteMaterializedSkillsWorkspaceDir,
  workspaceShadowPaths,
} from "./workspace-roots.js";

type OpenShellSkillsPublicationStore = Pick<
  PluginStateKeyedStore<OpenShellSkillsWorkspacePublication, 2>,
  "lookup" | "register" | "delete"
>;

type CreateOpenShellSandboxBackendFactoryParams = {
  config: OpenClawConfig;
  pluginConfig: ResolvedOpenShellPluginConfig;
  getPublicationStore?: () => OpenShellSkillsPublicationStore;
};

type PendingExec = {
  baseline?: Map<string, string>;
  cleanup: () => Promise<void>;
  workspaceLease?: OpenShellWorkspaceLease;
};

type OpenShellWorkspaceLease = {
  release: () => void;
};

type StagedWorkspaceUpload = { publish: () => Promise<void> };

const openShellWorkspaceOperations = new Map<string, Promise<void>>();
const workspaceSeeds = new Map<string, "pending" | { workspace: string; agentWorkspace: string }>();
const openShellSkillsPublicationStates = new Map<string, OpenShellSkillsWorkspacePublication>();
const openShellSkillsPublicationAvailableEntries = new Map<string, ReadonlySet<string>>();
const pendingPublishedSkillsWrites = new Set<string>();
const persistedPartialInventories = new WeakSet<ReadonlySet<string>>();
const openShellLegacySkillsInspectionPending = new Set<string>();
type OpenShellSkillsPublicationInspection = {
  state: OpenShellSkillsWorkspacePublication;
  availableEntries?: ReadonlySet<string>;
};

function openShellSkillsPublicationStoreKey(execContext: OpenShellExecContext): string {
  return createHash("sha256")
    .update(openShellRuntimeIdentityKey(execContext), "utf8")
    .digest("hex");
}

function isOpenShellSkillsWorkspacePublication(
  value: unknown,
): value is OpenShellSkillsWorkspacePublication {
  return value === "uploaded" || value === "empty" || value === "absent" || value === "incomplete";
}

async function writeOpenShellSkillsPublicationState(
  execContext: OpenShellExecContext,
  publicationStore: OpenShellSkillsPublicationStore | undefined,
  value: OpenShellSkillsWorkspacePublication,
): Promise<void> {
  const key = openShellRuntimeIdentityKey(execContext);
  const storeKey = openShellSkillsPublicationStoreKey(execContext);
  openShellLegacySkillsInspectionPending.delete(key);
  openShellSkillsPublicationAvailableEntries.delete(key);
  pendingPublishedSkillsWrites.delete(key);
  if (publicationStore) {
    try {
      await publicationStore.register(storeKey, value);
    } catch {
      if (value !== "incomplete") {
        pendingPublishedSkillsWrites.add(key);
      }
    }
  }
  openShellSkillsPublicationStates.set(key, value);
}

async function deleteOpenShellSkillsPublicationState(
  execContext: OpenShellExecContext,
  publicationStore?: OpenShellSkillsPublicationStore,
): Promise<void> {
  const key = openShellRuntimeIdentityKey(execContext);
  openShellSkillsPublicationStates.delete(key);
  openShellSkillsPublicationAvailableEntries.delete(key);
  pendingPublishedSkillsWrites.delete(key);
  openShellLegacySkillsInspectionPending.delete(key);
  if (publicationStore) {
    await publicationStore.delete(openShellSkillsPublicationStoreKey(execContext));
  }
}

function openShellRuntimeIdentityKey(execContext: OpenShellExecContext): string {
  const { config, sandboxName } = execContext;
  return JSON.stringify([
    config.gatewayEndpoint ?? "",
    config.gateway ?? "",
    config.workspace ?? process.env.OPENSHELL_WORKSPACE ?? "",
    sandboxName,
  ]);
}
let openShellDetachedCreateSupport: { key: string; promise: Promise<boolean> } | undefined;
const REMOTE_MANAGED_ROOTS_EMPTY_SCRIPT =
  'for root in "$@"; do if [ -d "$root" ] && [ -n "$(ls -A "$root")" ]; then printf "1\\n"; exit 0; fi; done; printf "0\\n"';
async function hostSkillsPublicationEntries(
  root: string,
  guestKeys: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ availableEntries: Set<string>; hasUnpublished: boolean } | undefined> {
  signal?.throwIfAborted();
  const rootStats = await lstatIfExists(root, "ENOENT");
  if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) {
    return undefined;
  }
  const availableEntries = new Set<string>();
  let hasUnpublished = false;
  const walk = async (directory: string, relative: string): Promise<void> => {
    signal?.throwIfAborted();
    const isExcluded = mirrorPublicationExcludes(root, relative);
    const children = await fs.readdir(directory, { encoding: "buffer", withFileTypes: true });
    for (const child of children) {
      signal?.throwIfAborted();
      if (!child.isFile() && !child.isDirectory()) {
        continue;
      }
      const name = child.name.toString("utf8");
      if (!Buffer.from(name, "utf8").equals(child.name)) {
        continue;
      }
      const rel = relative ? `${relative}/${name}` : name;
      const full = path.join(directory, name);
      const key = `${child.isDirectory() ? "d" : "f"}:${rel}`;
      try {
        if (await isExcluded(name)) {
          continue;
        }
        if (!guestKeys.has(key)) {
          if (!child.isDirectory() || !(await isOwnedMirrorStage(full))) {
            hasUnpublished = true;
          }
          continue;
        }
        const stats = await lstatIfExists(full, "ENOENT");
        if (!stats || (child.isDirectory() ? !stats.isDirectory() : !stats.isFile())) {
          hasUnpublished = true;
          continue;
        }
        if (stats.isDirectory() && (await isOwnedMirrorStage(full))) {
          hasUnpublished = true;
          continue;
        }
        if (stats.isDirectory()) {
          await walk(full, rel);
        }
        availableEntries.add(key);
      } catch (error) {
        signal?.throwIfAborted();
        if (!hasNodeErrorCode(error, "EACCES") && !hasNodeErrorCode(error, "EPERM")) {
          throw error;
        }
        hasUnpublished = true;
      }
    }
  };
  await walk(root, "");
  return { availableEntries, hasUnpublished };
}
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
const MIRROR_RUNTIME_LOOKUP_SCRIPT = `workdir=$1; paths=\${2:+$2:}$PATH:; shift 2
while [ -n "$paths" ]; do
  dir=\${paths%%:*}; paths=\${paths#*:}
  case "$dir" in /*) ;; *) dir=$workdir/$dir ;; esac
  for entry in "$dir" "$dir/node" "$dir/bun" "$dir/python3" "$dir/python"; do
    [ "$entry" = "$dir" ] || [ -L "$entry" ] || continue
    cursor=$entry; suffix=
    while [ ! -e "$cursor" ] && [ ! -L "$cursor" ]; do
      cursor=\${cursor%/}
      suffix=/\${cursor##*/}$suffix
      cursor=\${cursor%/*}; cursor=\${cursor:-/}
    done
    target=$(readlink -n -f -- "$cursor" && printf .) || { printf sync; exit 0; }
    target=\${target%.}
    for root do
      case "$entry/" in */../*) ;; "\${root%/}/"*) printf sync; exit 0 ;; esac
      case "$target$suffix/" in "\${root%/}/"*) printf sync; exit 0 ;; esac
    done
  done
done`;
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
    const execContext: OpenShellExecContext = { config: params.pluginConfig, sandboxName };
    const runtimeKey = openShellRuntimeIdentityKey(execContext);
    openShellSkillsPublicationAvailableEntries.delete(runtimeKey);
    const mirrorMode = params.pluginConfig.mode === "mirror";
    const canPublishSkills =
      mirrorMode &&
      createParams.cfg.workspaceAccess === "rw" &&
      Boolean(createParams.skillsWorkspaceDir);
    const hasPublicationStoreProvider = Boolean(params.getPublicationStore);
    let publicationStore: OpenShellSkillsPublicationStore | undefined;
    if (canPublishSkills) {
      try {
        publicationStore = params.getPublicationStore?.();
      } catch {
        publicationStore = undefined;
      }
    }
    const storeKey = openShellSkillsPublicationStoreKey(execContext);
    const registeredRuntime = createParams.registeredRuntimeIds?.includes(sandboxName) ?? false;
    const currentMemoryState = openShellSkillsPublicationStates.get(runtimeKey);
    if (canPublishSkills) {
      if (!publicationStore) {
        if (hasPublicationStoreProvider) {
          openShellSkillsPublicationStates.set(runtimeKey, "incomplete");
          if (registeredRuntime) {
            openShellLegacySkillsInspectionPending.add(runtimeKey);
          }
        }
      } else if (
        !registeredRuntime ||
        currentMemoryState === undefined ||
        currentMemoryState === "incomplete"
      ) {
        // Reconcile unresolved attachments with the durable row, but require a
        // fresh guest inspection before using it even when the row is settled.
        let lookupFailed = false;
        let stored: unknown = undefined;
        try {
          stored = await publicationStore.lookup(storeKey);
        } catch {
          lookupFailed = true;
        }
        if (lookupFailed) {
          openShellSkillsPublicationStates.set(runtimeKey, "incomplete");
          if (registeredRuntime) {
            openShellLegacySkillsInspectionPending.add(runtimeKey);
          }
        } else if (stored === undefined) {
          if (registeredRuntime) {
            openShellLegacySkillsInspectionPending.add(runtimeKey);
            openShellSkillsPublicationStates.set(runtimeKey, "incomplete");
          } else {
            openShellSkillsPublicationStates.set(runtimeKey, "absent");
            try {
              await publicationStore.register(storeKey, "absent");
            } catch {
              openShellSkillsPublicationStates.set(runtimeKey, "incomplete");
            }
          }
        } else if (
          isOpenShellSkillsWorkspacePublication(stored) &&
          (registeredRuntime || stored === "absent")
        ) {
          openShellSkillsPublicationStates.set(runtimeKey, stored);
          if (registeredRuntime) {
            openShellLegacySkillsInspectionPending.add(runtimeKey);
          } else {
            openShellLegacySkillsInspectionPending.delete(runtimeKey);
          }
        } else {
          openShellSkillsPublicationStates.set(runtimeKey, "absent");
          openShellLegacySkillsInspectionPending.delete(runtimeKey);
          try {
            await publicationStore.delete(storeKey);
            await publicationStore.register(storeKey, "absent");
          } catch {
            openShellSkillsPublicationStates.set(runtimeKey, "incomplete");
          }
        }
      }
    }
    const impl = new OpenShellSandboxBackendImpl({
      config: params.config,
      createParams,
      execContext,
      legacyRuntimeAdopted,
      remoteWorkspaceDir: params.pluginConfig.remoteWorkspaceDir,
      remoteAgentWorkspaceDir: params.pluginConfig.remoteAgentWorkspaceDir,
      ...(publicationStore === undefined ? {} : { publicationStore }),
    });
    return impl.asHandle();
  };
}

export function createOpenShellSandboxBackendManager(params: {
  pluginConfig: ResolvedOpenShellPluginConfig;
  getPublicationStore?: () => OpenShellSkillsPublicationStore;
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
      workspaceSeeds.delete(openShellRuntimeIdentityKey(execContext));
      if (execContext.config.mode === "mirror") {
        try {
          const publicationStore = params.getPublicationStore?.();
          await deleteOpenShellSkillsPublicationState(execContext, publicationStore);
        } catch {
          // Preserve settlement of the completed remote deletion; stale metadata is cleared on the next runtime creation.
        }
      }
    },
  };
}

class OpenShellSandboxBackendImpl {
  private handle: OpenShellSandboxBackend | null = null;
  private creationPromise: Promise<void> | null = null;
  private remoteWorkspaceReady = false;

  private getSkillsWorkspacePublication(): OpenShellSkillsWorkspacePublication | undefined {
    return openShellSkillsPublicationStates.get(
      openShellRuntimeIdentityKey(this.params.execContext),
    );
  }

  private getSkillsWorkspacePublicationAvailableEntries(): ReadonlySet<string> | undefined {
    return openShellSkillsPublicationAvailableEntries.get(
      openShellRuntimeIdentityKey(this.params.execContext),
    );
  }

  private async setSkillsWorkspacePublication(
    value: OpenShellSkillsWorkspacePublication | undefined,
  ): Promise<void> {
    if (this.params.execContext.config.mode !== "mirror") {
      return;
    }
    if (value === undefined) {
      await deleteOpenShellSkillsPublicationState(
        this.params.execContext,
        this.params.publicationStore,
      );
      return;
    }
    await writeOpenShellSkillsPublicationState(
      this.params.execContext,
      this.params.publicationStore,
      value,
    );
  }

  private legacySkillsInspectionSignal(signal?: AbortSignal): AbortSignal {
    const timeoutMs = this.params.execContext.config.timeoutMs;
    if (timeoutMs <= 0) {
      return signal ?? new AbortController().signal;
    }
    const deadline = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  }

  async resolveLegacySkillsWorkspacePublication(
    signal?: AbortSignal,
    allowTransient = false,
  ): Promise<void> {
    const runtimeKey = openShellRuntimeIdentityKey(this.params.execContext);
    if (!openShellLegacySkillsInspectionPending.has(runtimeKey)) {
      const settled = openShellSkillsPublicationStates.get(runtimeKey);
      if (
        pendingPublishedSkillsWrites.has(runtimeKey) &&
        settled &&
        settled !== "incomplete" &&
        this.params.publicationStore
      ) {
        signal?.throwIfAborted();
        try {
          await this.params.publicationStore.register(
            openShellSkillsPublicationStoreKey(this.params.execContext),
            settled,
          );
          pendingPublishedSkillsWrites.delete(runtimeKey);
        } catch {
          // Retry on the next admission without replaying the upload.
        }
      }
      return;
    }
    let inspection: OpenShellSkillsPublicationInspection;
    try {
      inspection = await this.inspectLegacySkillsWorkspacePublication(
        this.legacySkillsInspectionSignal(signal),
      );
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      openShellSkillsPublicationStates.set(runtimeKey, "incomplete");
      openShellSkillsPublicationAvailableEntries.delete(runtimeKey);
      return;
    }
    const previous = openShellSkillsPublicationAvailableEntries.get(runtimeKey);
    const alreadyPartial =
      inspection.state === "incomplete" &&
      previous !== undefined &&
      persistedPartialInventories.has(previous);
    let persisted = true;
    if (this.params.publicationStore && !alreadyPartial) {
      try {
        await this.params.publicationStore.register(
          openShellSkillsPublicationStoreKey(this.params.execContext),
          inspection.state,
        );
      } catch {
        // A read-only probe, unlike a destructive publication, needs no durable
        // commit to describe the current view. Reinspect on every subsequent use.
        persisted = false;
        if (!allowTransient) {
          openShellSkillsPublicationStates.set(runtimeKey, "incomplete");
          openShellSkillsPublicationAvailableEntries.delete(runtimeKey);
          return;
        }
      }
    }
    signal?.throwIfAborted();
    if (persisted && inspection.state !== "incomplete") {
      openShellLegacySkillsInspectionPending.delete(runtimeKey);
    }
    openShellSkillsPublicationStates.set(runtimeKey, inspection.state);
    if (inspection.availableEntries && (inspection.state === "incomplete" || !persisted)) {
      if (persisted && this.params.publicationStore) {
        persistedPartialInventories.add(inspection.availableEntries);
      }
      openShellSkillsPublicationAvailableEntries.set(runtimeKey, inspection.availableEntries);
    } else {
      openShellSkillsPublicationAvailableEntries.delete(runtimeKey);
    }
  }

  private async inspectLegacySkillsWorkspacePublication(
    signal?: AbortSignal,
  ): Promise<OpenShellSkillsPublicationInspection> {
    signal?.throwIfAborted();
    const getResult = await this.runCli(
      ["sandbox", "get", this.params.execContext.sandboxName, "--output", "json"],
      undefined,
      undefined,
      signal,
    );
    signal?.throwIfAborted();
    if (getResult.code !== 0) {
      if (this.params.legacyRuntimeAdopted) {
        throw this.buildLegacyRuntimeUnavailableError(getResult.stderr.trim());
      }
      if (/\bsandbox not found\b/iu.test(getResult.stderr)) {
        return { state: "absent" };
      }
      throw new Error(getResult.stderr.trim() || "openshell sandbox get failed");
    }
    if (!hasTrustedOpenShellCreationSource(getResult.stdout)) {
      throw new Error(
        `OpenShell sandbox ${JSON.stringify(this.params.execContext.sandboxName)} has no verified creation-source provenance.`,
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
    const remoteSkillsWorkspaceDir = resolveRemoteMaterializedSkillsWorkspaceDir(
      this.params.remoteWorkspaceDir,
    );
    const result = await this.runRemoteShellScriptInternal({
      script: 'python_script="$1"; shift; python3 -c "$python_script" "$@"',
      args: [LEGACY_SKILLS_PUBLICATION_PROBE_PYTHON, remoteSkillsWorkspaceDir],
      allowFailure: true,
      signal,
    });
    if (result.code !== 0) {
      throw new Error("legacy skills publication probe failed");
    }
    const output = result.stdout.toString("utf8").trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(output);
    } catch {
      throw new Error("legacy skills publication probe returned an invalid result");
    }
    if (!parsed || typeof parsed !== "object" || !("status" in parsed)) {
      throw new Error("legacy skills publication probe returned an invalid result");
    }
    if (parsed.status === "absent") {
      return { state: "absent" };
    }
    if (parsed.status !== "entries" || !("entries" in parsed) || !Array.isArray(parsed.entries)) {
      throw new Error("legacy skills publication probe returned an invalid result");
    }
    const guestKeys = new Set<string>();
    const entries: unknown[] = parsed.entries;
    for (const entry of entries) {
      if (
        !entry ||
        typeof entry !== "object" ||
        !("type" in entry) ||
        (entry.type !== "d" && entry.type !== "f" && entry.type !== "unrepresentable") ||
        !("path" in entry) ||
        typeof entry.path !== "string"
      ) {
        throw new Error("legacy skills publication probe returned an invalid result");
      }
      if (entry.type === "unrepresentable") {
        guestKeys.add(`u:${entry.path}/`);
      } else {
        guestKeys.add(`${entry.type}:${entry.path}`);
      }
    }
    const skillsWorkspaceDir = this.params.createParams.skillsWorkspaceDir;
    if (!skillsWorkspaceDir) {
      return { state: "incomplete" };
    }
    const hostEntries = await hostSkillsPublicationEntries(skillsWorkspaceDir, guestKeys, signal);
    if (hostEntries === undefined) {
      return { state: guestKeys.size === 0 ? "empty" : "incomplete" };
    }
    const { availableEntries, hasUnpublished } = hostEntries;
    if (!hasUnpublished && availableEntries.size === guestKeys.size) {
      return { state: "uploaded", availableEntries };
    }
    availableEntries.add("d:");
    for (const key of guestKeys) {
      if (availableEntries.has(key)) {
        continue;
      }
      availableEntries.delete("d:");
      const relative = key.slice(2);
      for (
        let slash = relative.indexOf("/");
        slash >= 0;
        slash = relative.indexOf("/", slash + 1)
      ) {
        availableEntries.delete("d:" + relative.slice(0, slash));
      }
    }
    return { state: "incomplete", availableEntries };
  }

  constructor(
    private readonly params: {
      config: OpenClawConfig;
      createParams: CreateSandboxBackendParams;
      execContext: OpenShellExecContext;
      legacyRuntimeAdopted: boolean;
      remoteWorkspaceDir: string;
      remoteAgentWorkspaceDir: string;
      publicationStore?: OpenShellSkillsPublicationStore;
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
    const { cfg, skillsWorkspaceDir } = this.params.createParams;
    if (skillsWorkspaceDir) {
      handle.skillRuntimeTransport = {
        prepare: (signal) =>
          this.runRuntimeProbeOperation(() => this.ensureSandboxCreated(), signal),
        runCommand: (command, lookupPaths) =>
          this.runRuntimeProbeOperation(async () => {
            await this.prepareRuntimeProbe(lookupPaths ?? [], command.signal);
            command.signal?.throwIfAborted();
            return this.runRemoteShellScriptInternal({
              ...command,
              script: `${ENSURE_OPEN_SHELL_REMOTE_REAL_DIRECTORY_SCRIPT}\n${command.script}`,
              args: [handle.workdir],
            });
          }, command.signal),
      };
      if (cfg.workspaceAccess !== "rw" && this.params.execContext.config.mode === "remote") {
        handle.skillRuntimeTransport.publish = (params) =>
          this.runRuntimeProbeOperation(() => this.syncRemoteSkillAfterSeed(params), params.signal);
        handle.skillRuntimeTransport.retire = (params) =>
          this.runWorkspaceOperation(async () => {
            await this.syncRemoteSkillAfterSeed(params);
          }, params.signal);
      }
    }
    this.handle = handle;
    return handle;
  }

  private createMirrorFsBridge(sandbox: OpenShellFsBridgeContext): SandboxFsBridge {
    const bridge = new OpenShellFsBridge(sandbox, {
      publicationPlan: this.publicationPlan(),
      remoteAgentWorkspaceDir: this.params.remoteAgentWorkspaceDir,
      skillsWorkspacePublication: () => this.getSkillsWorkspacePublication(),
      skillsWorkspacePublicationAvailableEntries: () =>
        this.getSkillsWorkspacePublicationAvailableEntries(),
      resolveLegacySkillsWorkspacePublication: (signal, allowTransient) =>
        this.resolveLegacySkillsWorkspacePublication(signal, allowTransient),
      mkdirpRemotePath: (remotePath, signal) => this.mkdirpRemotePath(remotePath, signal),
      removeRemotePath: (remotePath, params) => this.removeRemotePath(remotePath, params),
      renameRemotePath: (from, to, signal) => this.renameRemotePath(from, to, signal),
      syncLocalPathToRemote: (localPath, remotePath, context) =>
        this.syncLocalPathToRemote(localPath, remotePath, context),
    });
    return {
      get pathMappings() {
        return bridge.pathMappings;
      },
      resolvePath: (params) => bridge.resolvePath(params),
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
      statCopySource: (params) =>
        this.runWorkspaceOperation(() => bridge.statCopySource(params), params.signal),
      copySourceAdmission: {
        readPublishedDirectory: async ({ filePath, signal }) => {
          if (!bridge.usesPublishedDirectory(filePath)) {
            return undefined;
          }
          const guest = createRemoteShellSandboxFsBridge({
            sandbox,
            runtime: this.asHandle(),
            mirrorListing: bridge.publishedDirectoryRules(filePath),
          });
          if (!guest.copySourceAdmission) {
            throw new Error("OpenShell guest directory admission is unavailable");
          }
          const containerPath = bridge.resolvePath({ filePath }).containerPath;
          const entries = await guest.copySourceAdmission.readDirectory({
            filePath: containerPath,
            signal,
            expectedPolicyPath: containerPath,
          });
          return bridge.eligiblePublishedEntries(filePath, entries);
        },
        resolvePolicyPaths: (params) =>
          this.runWorkspaceOperation(
            () => bridge.copySourceAdmission.resolvePolicyPaths(params),
            params.signal,
          ),
        readDirectory: (params) =>
          this.runWorkspaceOperation(
            () => bridge.copySourceAdmission.readDirectory(params),
            params.signal,
          ),
      },
    };
  }

  private async syncRemoteSkillAfterSeed({
    destination,
    files,
    signal,
    receipt,
  }: Parameters<
    NonNullable<NonNullable<OpenShellSandboxBackend["skillRuntimeTransport"]>["publish"]>
  >[0] & { receipt?: string }): Promise<"verified" | "occupied" | { created: string }> {
    const root = path.posix.join(this.params.remoteWorkspaceDir, "skills");
    const target = path.posix.join(root, destination);
    if (
      !destination ||
      destination === "." ||
      destination === ".." ||
      path.posix.basename(destination) !== destination ||
      this.resolveRemoteTarget(target).root !==
        normalizeRemotePath(this.params.remoteWorkspaceDir) ||
      isOpenShellRemotePathInside(target, this.params.remoteAgentWorkspaceDir)
    ) {
      throw new Error("OpenShell skill destination escapes the workspace");
    }
    const run = async (lines: string[]) => {
      signal.throwIfAborted();
      const result = await this.runRemoteShellScriptInternal({
        script: `${ENSURE_OPEN_SHELL_REMOTE_REAL_DIRECTORY_SCRIPT}\ncd "$1"\nexec /bin/sh -eu -s -- "$5" "$1" "$2"`,
        args: [root, this.params.remoteWorkspaceDir, "0", "0", "./" + destination],
        stdin: lines.join("\n") + "\n",
        signal,
      });
      return result.stdout.toString("utf8");
    };
    if (
      !files.some((file) => file.path === "SKILL.md") ||
      files.some(
        (file) =>
          file.path.split("/").some((part) => !part || part === "." || part === "..") ||
          createHash("sha256").update(file.bytes).digest("hex") !== file.sha256,
      )
    ) {
      throw new Error("OpenShell received an invalid skill bundle");
    }
    const directories = new Set<string>();
    for (const { path: file } of files) {
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i++) {
        directories.add(parts.slice(0, i).join("/"));
      }
    }
    const verify = [
      'check_root() { test ! -L "$3" && test ! -L "$2" && test . -ef "$2"; }',
      'check_root "$@" || exit 1',
      "verify() (",
      'test ! -L "$1" || exit 1',
      'cd -P "$1" || exit 1',
      "invalid=$(find . ! -type d ! -type f -print -quit) || exit 1",
      'test -z "$invalid" || exit 1',
      `find . -type f -print | (n=0; while IFS= read -r f; do n=$((n+1)); done; test "$n" -eq ${files.length}) || exit 1`,
      `find . -type d -print | (n=0; while IFS= read -r f; do n=$((n+1)); done; test "$n" -eq ${directories.size + 1}) || exit 1`,
      ...files.flatMap((file, i) => {
        const name = shellEscape("./" + file.path);
        return [
          `test -f ${name} || exit 1`,
          `test ${file.executable ? "" : "! "}-x ${name} || exit 1`,
          "if command -v sha256sum >/dev/null; then",
          `  actual=$(sha256sum < ${name}) || exit 1`,
          `  test "\${actual%% *}" = ${shellEscape(file.sha256)} || exit 1`,
          "else",
          `  compare emit${i} ${name} ${file.bytes.length} || exit 1`,
          "fi",
        ];
      }),
      'test ! -L "$2/$1" && test . -ef "$2/$1"',
      ")",
    ];
    const verifyDestination = [
      'check_root "$@" || exit 1',
      'if verify "$@"; then status=verified; else status=occupied; fi',
      'check_root "$@" || exit 1',
    ];
    if (receipt === undefined) {
      const existing = await run([
        ...verify,
        'if ! test -e "$1" && ! test -L "$1"; then printf missing; exit 0; fi',
        "if ! command -v sha256sum >/dev/null; then printf compare; exit 0; fi",
        ...verifyDestination,
        'printf %s "$status"',
      ]);
      if (existing === "verified" || existing === "occupied") {
        return existing;
      }
      if (existing !== "missing" && existing !== "compare") {
        throw new Error("OpenShell did not confirm the remote skill state");
      }
    }
    const payload = files.map((file, index) => {
      const bytes = Buffer.from(file.bytes);
      const text = bytes.toString("utf8");
      const binary = bytes.includes(0) || !bytes.equals(Buffer.from(text));
      const content = binary
        ? Array.from(bytes, (byte) => "\\0" + byte.toString(8).padStart(3, "0")).join("")
        : text;
      return {
        ...file,
        binary,
        emit: `emit${index}`,
        write: `emit${index}() { printf '${binary ? "%b" : "%s"}' ${shellEscape(content)}; }`,
      };
    });
    const entrypointLast = payload.toSorted(
      (a, b) => Number(a.path === "SKILL.md") - Number(b.path === "SKILL.md"),
    );
    const compare = [
      ...verify,
      ...payload.map((file) => file.write),
      ...(payload.some((file) => file.binary)
        ? ["command -v sha256sum >/dev/null || command -v cmp >/dev/null || exit 1"]
        : []),
      "read_text() {",
      "  while IFS= read -r line; do printf '%s\\n' \"$line\"; done",
      "  printf '%s.' \"$line\"",
      "}",
      "compare() {",
      '  if command -v cmp >/dev/null; then "$1" | cmp -s - "$2";',
      "  else",
      '    size=$(stat -c %s "$2" 2>/dev/null) || size=$(wc -c < "$2") || return 1',
      '    test "$size" -eq "$3" && test "$(read_text < "$2")" = "$("$1"; printf .)"',
      "  fi",
      "}",
    ];
    const paths = [...directories, ...files.map((file) => file.path)].map((name) =>
      shellEscape("./" + name),
    );
    const stamp = [
      'at_target() { test ! -L "$3" && test ! -L "$2" && test .. -ef "$2" && test ! -L "$2/$1" && test . -ef "$2/$1"; }',
      "stamp_here() (",
      'at_target "$@" || exit 1',
      'if [ -z "${4:-}" ]; then stat -c %z . || exit 1; fi',
      "stat -c %d:%i .. || exit 1",
      "stat -c '%d:%i:%f:%h:%u:%g:%s:%y' . || exit 1",
      `stat -c '%d:%i:%f:%h:%u:%g:%s:%y:%z' ${paths.join(" ")} || exit 1`,
      'at_target "$@"',
      ")",
      "stamp() (",
      'check_root "$@" || exit 1',
      'test ! -L "$1" && cd "$1" || exit 1',
      'if [ -n "${4:-}" ]; then test "$4" = "$(stat -c %d:%i .)" || exit 1; fi',
      'stamp_here "$1" "$2" "$3"',
      ")",
    ];
    const fingerprint = (state: string) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            openShellRuntimeIdentityKey(this.params.execContext),
            target,
            files.map((file) => [file.path, file.sha256, file.executable]),
            state,
          ]),
        )
        .digest("hex");
    // Renaming changes the directory ctime. Keep the full creation proof for
    // the public path and the remaining inode and file stamps for a resumed move.
    const afterMove = (state: string) => state.slice(state.indexOf("\n") + 1);
    const ownership = (state: string) => fingerprint(state) + "-" + fingerprint(afterMove(state));
    if (receipt !== undefined) {
      const held = `.retiring-${fingerprint(receipt)}`;
      const retained = () =>
        new Error(
          `OpenShell skill changed during cleanup. Recover its files from ${path.posix.join(root, held)}.`,
        );
      // A disconnected guest may have finished the move. Settle its exact
      // directory first, even if someone has already reused the public name.
      const snapshot = await run([
        ...compare,
        ...stamp,
        `held=${held}`,
        'if test -e "$held" || test -L "$held"; then set -- "$held" "$2" "$3"; printf moved:; fi',
        'if ! verify "$@"; then printf occupied; exit 0; fi',
        'stamp "$@"',
      ]);
      const moved = snapshot.startsWith("moved:");
      const state = moved ? snapshot.slice("moved:".length) : snapshot;
      const movedState = afterMove(state);
      if (moved) {
        if (state === "occupied" || fingerprint(movedState) !== receipt.split("-")[1]) {
          throw retained();
        }
      } else if (state === "occupied" || ownership(state) !== receipt) {
        return "occupied";
      }
      const changed = moved ? "retained" : "occupied";
      const retired = await run([
        ...compare,
        ...stamp,
        `held=${held}`,
        moved
          ? 'set -- "$held" "$2" "$3"'
          : 'if test -e "$held" || test -L "$held"; then printf retained; exit 0; fi',
        `if ! verify "$@"; then printf ${changed}; exit 0; fi`,
        "command -v rm >/dev/null && command -v rmdir >/dev/null || exit 1",
        'check_root "$@" || exit 1',
        'test ! -L "$1" && cd "$1" || exit 1',
        'actual=$(stamp_here "$@") || exit 1',
        `if [ "$actual" != ${shellEscape(state.trimEnd())} ]; then printf ${changed}; exit 0; fi`,
        'at_target "$@" || exit 1',
        ...(moved ? [] : ['mv -nT "../$1" "../$held" || exit 1']),
        'if ! actual=$(stamp_here "$held" "$2" "$3" moved) ||',
        `   [ "$actual" != ${shellEscape(movedState.trimEnd())} ] ||`,
        '   ! verify . "$2/$held" "$3"; then',
        "  printf retained; exit 0",
        "fi",
        'at_target "$held" "$2" "$3" || exit 1',
        `rm ${files.map((file) => shellEscape("./" + file.path)).join(" ")}`,
        ...Array.from(directories)
          .toReversed()
          .map((dir) => "rmdir " + shellEscape("./" + dir)),
        'at_target "$held" "$2" "$3" || exit 1',
        'rmdir "../$held"',
        "printf verified",
      ]);
      if (retired === "retained") {
        throw retained();
      }
      if (retired !== "verified" && retired !== "occupied") {
        throw new Error("OpenShell did not confirm remote skill retirement");
      }
      return retired;
    }
    const published = await run([
      ...compare,
      ...stamp,
      "owner=",
      "umask 077",
      'if mkdir "$1" 2>/dev/null; then',
      'owner=$(stat -c %d:%i "$1" 2>/dev/null) || owner=',
      "(",
      'test ! -L "$1"',
      'cd "$1"',
      "set -C",
      ...Array.from(directories, (dir) => "mkdir " + shellEscape("./" + dir)),
      ...entrypointLast.flatMap((file) => {
        const name = shellEscape("./" + file.path);
        const write = `${file.emit} > ${name}`;
        return file.executable ? [write, `chmod 700 ${name}`] : [write];
      }),
      ")",
      'elif ! test -e "$1" && ! test -L "$1"; then exit 1; fi',
      ...verifyDestination,
      'if [ "$status" = verified ] && [ -n "$owner" ]; then',
      "  printf created:",
      '  stamp "$@" "$owner"',
      'else printf %s "$status"; fi',
    ]);
    if (published.startsWith("created:") && published.length > "created:".length) {
      return { created: ownership(published.slice("created:".length)) };
    }
    if (published !== "verified" && published !== "occupied") {
      throw new Error("OpenShell did not confirm remote skill publication");
    }
    return published;
  }

  private async prepareRuntimeProbe(lookupPaths: readonly string[], signal?: AbortSignal) {
    await this.ensureSandboxCreated();
    signal?.throwIfAborted();
    if (this.params.execContext.config.mode === "remote") {
      if (!this.remoteWorkspaceReady) {
        await this.seedUninitializedRemoteWorkspace(signal);
      }
      return;
    }
    const roots = this.workspaceUploadRoots();
    const readsMirror = (entry: string) => {
      const candidate = path.posix.resolve(this.params.remoteWorkspaceDir, entry);
      return roots.some(({ remote }) => isOpenShellRemotePathInside(remote, candidate));
    };
    if (!lookupPaths.some(readsMirror)) {
      const lookup = await this.runRemoteShellScriptInternal({
        script: MIRROR_RUNTIME_LOOKUP_SCRIPT,
        args: [
          this.params.remoteWorkspaceDir,
          lookupPaths.join(":"),
          ...roots.map(({ remote }) => remote),
        ],
        signal,
      });
      if (lookup.stdout.length === 0) {
        return;
      }
    }
    signal?.throwIfAborted();
    await this.syncWorkspaceToRemote(undefined, signal);
  }

  private runRuntimeProbeOperation<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return racePromiseWithAbortSignal(
      () => this.runWorkspaceOperation(operation, signal),
      signal,
      (aborted) => aborted.reason,
    );
  }

  private async runWorkspaceOperation<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const lease = await this.acquireWorkspaceLease();
    try {
      signal?.throwIfAborted();
      return await operation();
    } finally {
      lease.release();
    }
  }

  private async acquireWorkspaceLease(): Promise<OpenShellWorkspaceLease> {
    const keys = [
      `host:${await canonicalPathFromExistingAncestor(this.params.createParams.workspaceDir)}`,
      `runtime:${openShellRuntimeIdentityKey(this.params.execContext)}`,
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
      ...(params.signal === undefined ? {} : { signal: params.signal }),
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

  async syncLocalPathToRemote(
    localPath: string,
    remotePath: string,
    context: OpenShellMirrorSyncContext,
  ): Promise<void> {
    await this.ensureSandboxExists();
    await this.maybeSeedRemoteWorkspace();
    const target = this.resolveRemoteTarget(remotePath);
    const localRelative = path.relative(context.localRoot, localPath);
    const localParts = localRelative ? localRelative.split(path.sep) : [];
    if (await isMirrorHostOnlyPath(context.localRoot, localParts, context.depthOffset)) {
      throw new Error(`OpenShell mirror path is host-only and cannot be synced: ${remotePath}`);
    }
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
    await withTempWorkspace(
      { rootDir: resolveOpenShellTmpRoot(), prefix: "openclaw-openshell-upload-" },
      async ({ dir }) => {
        const stagedPath = path.join(dir, path.basename(localPath));
        await fs.copyFile(localPath, stagedPath);
        await this.uploadFileToRemote(stagedPath, remotePath);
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

  private async runCli(
    args: string[],
    failureMessage?: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) {
    const result = await runOpenShellCli({
      context: this.params.execContext,
      args,
      cwd: this.params.createParams.workspaceDir,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal === undefined ? {} : { signal }),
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

  private ensureSandboxCreated(): Promise<void> {
    return (this.creationPromise ??= this.ensureSandboxExistsInner().catch((error: unknown) => {
      this.creationPromise = null;
      throw error;
    }));
  }

  private async ensureSandboxExists(): Promise<void> {
    if (this.params.execContext.config.mode === "mirror") {
      return this.ensureSandboxCreated();
    }
    if (this.remoteWorkspaceReady) {
      return;
    }
    await this.runWorkspaceOperation(async () => {
      if (this.remoteWorkspaceReady) {
        return;
      }
      await this.ensureSandboxCreated();
      if (!(await this.seedUninitializedRemoteWorkspace())) {
        await this.syncSkillsWorkspaceToRemote();
      }
      this.remoteWorkspaceReady = true;
    });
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
    workspaceSeeds.set(openShellRuntimeIdentityKey(this.params.execContext), "pending");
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

  private publicationPlan() {
    const { createParams, remoteWorkspaceDir, remoteAgentWorkspaceDir } = this.params;
    return openShellPublicationPlan({
      workspaceDir: createParams.workspaceDir,
      agentWorkspaceDir: createParams.agentWorkspaceDir,
      skillsWorkspaceDir: createParams.skillsWorkspaceDir,
      workspaceAccess: createParams.cfg.workspaceAccess,
      remoteWorkspaceDir,
      remoteAgentWorkspaceDir,
    });
  }

  private workspaceUploadRoots() {
    return this.publicationPlan().workspaces;
  }

  private async syncWorkspaceToRemote(
    baseline?: Map<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const roots = this.workspaceUploadRoots();
    const stage = async (index: number, plans: StagedWorkspaceUpload[]): Promise<void> => {
      const root = roots[index];
      if (!root) {
        await this.withStagedSkillsUpload(
          async (skills) => {
            signal?.throwIfAborted();
            if (this.params.execContext.config.mode === "remote") {
              workspaceSeeds.set(openShellRuntimeIdentityKey(this.params.execContext), "pending");
            }
            const all = skills ? [...plans, skills] : plans;
            for (const plan of all) {
              await plan.publish();
            }
            if (this.params.execContext.config.mode === "remote") {
              this.rememberInitializedWorkspace();
            } else {
              workspaceSeeds.delete(openShellRuntimeIdentityKey(this.params.execContext));
            }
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
              publish: async () => {
                await this.resetRemoteUploadRoot(root.remote, containingRoot?.remote);
                await plan.publish();
              },
            },
          ]),
        workspaceShadowPaths(root.remote, roots.slice(index + 1)),
      );
    };
    await stage(0, []);
  }

  private async resetRemoteUploadRoot(remote: string, containingRoot?: string): Promise<void> {
    const remoteSkillsWorkspaceDir = resolveRemoteMaterializedSkillsWorkspaceDir(
      this.params.remoteWorkspaceDir,
    );
    const normalizedRemote = normalizeRemotePath(remote);
    const normalizedRemoteSkills = normalizeRemotePath(remoteSkillsWorkspaceDir);
    const affectsSkills =
      this.params.createParams.cfg.workspaceAccess === "rw" &&
      Boolean(this.params.createParams.skillsWorkspaceDir) &&
      isOpenShellRemotePathInside(normalizedRemote, normalizedRemoteSkills);
    if (affectsSkills) {
      await this.setSkillsWorkspacePublication("incomplete");
    }
    await this.runRemoteShellScriptInternal({
      script: `${ENSURE_OPEN_SHELL_REMOTE_REAL_DIRECTORY_SCRIPT}\nfind "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`,
      args: [remote, containingRoot ?? remote, containingRoot ? "1" : "0"],
    });
    if (affectsSkills && normalizedRemote !== normalizedRemoteSkills) {
      await this.setSkillsWorkspacePublication("absent");
    }
  }

  private async withStagedSkillsUpload(
    run: (plan: StagedWorkspaceUpload | undefined) => Promise<void>,
    resetRoots: readonly string[] = [],
  ): Promise<void> {
    const skills = this.publicationPlan().skills;
    if (!skills) {
      return await run(undefined);
    }
    const remoteSkillsWorkspaceDir = skills.remote;
    await this.runRemoteShellScriptInternal({
      script: ENSURE_OPEN_SHELL_REMOTE_REAL_DIRECTORY_SCRIPT,
      args: [
        remoteSkillsWorkspaceDir,
        this.params.remoteWorkspaceDir,
        resetRoots.length ? "1" : "0",
        "1",
      ],
    });
    const stats = await lstatIfExists(skills.local, "ENOENT");
    const clear = () =>
      this.resetRemoteUploadRoot(remoteSkillsWorkspaceDir, this.params.remoteWorkspaceDir);
    if (!stats?.isDirectory() || stats.isSymbolicLink()) {
      await run({
        publish: async () => {
          await clear();
          await this.setSkillsWorkspacePublication("empty");
        },
      });
      return;
    }
    await this.withStagedUpload(skills.local, remoteSkillsWorkspaceDir, undefined, (plan) =>
      run({
        publish: async () => {
          await clear();
          await this.setSkillsWorkspacePublication("incomplete");
          await plan.publish();
          await this.setSkillsWorkspacePublication("uploaded");
        },
      }),
    );
  }

  private async syncSkillsWorkspaceToRemote(): Promise<void> {
    await this.withStagedSkillsUpload(async (plan) => {
      if (plan) {
        await plan.publish();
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
        const entries = (await fs.readdir(stagedRoot)).toSorted();
        await run({
          publish: async () => {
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

  private rememberInitializedWorkspace() {
    workspaceSeeds.set(openShellRuntimeIdentityKey(this.params.execContext), {
      workspace: this.params.remoteWorkspaceDir,
      agentWorkspace: this.params.remoteAgentWorkspaceDir,
    });
  }

  private async seedUninitializedRemoteWorkspace(signal?: AbortSignal): Promise<boolean> {
    const state = workspaceSeeds.get(openShellRuntimeIdentityKey(this.params.execContext));
    if (state !== "pending") {
      if (
        state?.workspace === this.params.remoteWorkspaceDir &&
        state.agentWorkspace === this.params.remoteAgentWorkspaceDir
      ) {
        return false;
      }
      if (!(await this.remoteManagedRootsEmpty(signal))) {
        this.rememberInitializedWorkspace();
        return false;
      }
    }
    signal?.throwIfAborted();
    await this.syncWorkspaceToRemote(undefined, signal);
    return true;
  }

  private async remoteManagedRootsEmpty(signal?: AbortSignal): Promise<boolean> {
    const result = await this.runRemoteShellScriptInternal({
      script: REMOTE_MANAGED_ROOTS_EMPTY_SCRIPT,
      signal,
      args: [this.params.remoteWorkspaceDir, this.params.remoteAgentWorkspaceDir],
    });
    return result.stdout.toString("utf8").trim() === "0";
  }

  private async maybeSeedRemoteWorkspace(): Promise<boolean> {
    if (workspaceSeeds.get(openShellRuntimeIdentityKey(this.params.execContext)) !== "pending") {
      return false;
    }
    await this.syncWorkspaceToRemote();
    return true;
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
