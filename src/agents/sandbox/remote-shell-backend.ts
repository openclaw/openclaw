import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import { buildSandboxEnv } from "../bash-tools.shared.js";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
} from "./backend-handle.types.js";
import type { CreateSandboxBackendParams, SandboxBackendHandle } from "./backend.types.js";
import { hashTextSha256 } from "./hash.js";
import {
  createRemoteShellSandboxFsBridge,
  type RemoteShellSandboxHandle,
} from "./remote-fs-bridge.js";
import {
  remoteWorkspaceAdmission,
  PUBLISH_REMOTE_SKILLS,
  PUBLISH_REMOTE_WORKSPACE,
  CLEANUP_REMOTE_WORKSPACE_STAGE,
  RECOVER_REMOTE_SKILLS_UPLOAD,
  VERIFY_REMOTE_SKILLS,
} from "./remote-shell-bootstrap-python.js";
import {
  buildRemoteCommand,
  remoteExecEnvironment,
  shellEscape,
  buildRemoteWorkdirValidationCommand,
  buildValidatedExecRemoteCommand,
  ENSURE_REMOTE_REAL_DIRECTORY_SCRIPT,
} from "./remote-shell-command.js";
import type { RemoteShellSandboxSession } from "./remote-shell-transport.js";
import { describeSkillsWorkspace } from "./remote-skills-manifest.js";
import { bindSandboxSkillRuntimeOwner } from "./skill-runtime.js";

type PendingExec = { session: RemoteShellSandboxSession; cleanup: () => Promise<void> };

const remoteSkillsRefreshTails = new Map<string, Promise<void>>();
function remoteStageDeadline() {
  return AbortSignal.timeout(resolveTimeoutMs("sandbox.remote-stage-control", 5_000));
}

type PreprovisionedRemoteWorkdir = { runtimeId: string; remoteWorkspaceDir: string };
type ResolvedRemoteRuntimePaths = {
  runtimeId: string;
  runtimeRootDir: string;
  remoteWorkspaceDir: string;
  remoteAgentWorkspaceDir: string;
  remoteSkillsWorkspaceDir: string;
};
export type RemoteShellSandboxBackendOptions = {
  createSession: (workspaceClaim?: string) => Promise<RemoteShellSandboxSession>;
  prepareCurrent?: () => Promise<void>;
  backendId?: string;
  runtimeId?: string;
  configLabel?: string;
  configLabelKind?: string;
  preprovisionedWorkdir?: PreprovisionedRemoteWorkdir;
  workspaceClaim?: string;
};

async function createClaimedWorkspaceStage(
  session: RemoteShellSandboxSession,
  root: string,
  signal?: AbortSignal,
  claimName = ".claim-" + randomUUID(),
) {
  signal?.throwIfAborted();
  const directory = `${root}.bootstrap-${randomUUID()}`;
  const claim = path.posix.join(directory, claimName);
  const command = (script: string) =>
    buildRemoteCommand(["/bin/sh", "-c", script, "openclaw-sandbox-stage", directory, claim]);
  const stageNotCreated = 73;
  const stage = await session
    .runCommand({
      signal: remoteStageDeadline(),
      allowFailure: true,
      remoteCommand: command(
        `umask 077
export LC_ALL=C
trap '' HUP
mkdir -- "$1" || exit ${stageNotCreated}
mkdir -- "$2" || { rmdir -- "$1" && exit ${stageNotCreated}; exit 1; }`,
      ),
    })
    .catch((error: unknown) => ({ error }));
  if (!("error" in stage)) {
    if (stage.code === 0) {
      return { directory, claim };
    }
    if (stage.code === stageNotCreated) {
      const diagnostic = stage.stderr.toString("utf8");
      const reason =
        /(?:^|: )(No space left on device|Disk quota exceeded|Permission denied|File exists|Read-only file system)$/mu.exec(
          diagnostic,
        )?.[1];
      throw new Error(
        `Could not create the remote workspace stage${reason ? ` (${reason})` : ""}. Check the sandbox host's disk space and write permissions, then retry.`,
      );
    }
  }
  const error =
    "error" in stage
      ? stage.error
      : new Error(`Remote stage command exited with code ${stage.code}.`);
  const cleanup = await session
    .runCommand({
      signal: remoteStageDeadline(),
      remoteCommand: command('[ ! -L "$1" ] && rmdir -- "$2" && rmdir -- "$1"'),
      allowFailure: true,
    })
    .catch(() => undefined);
  if (cleanup?.code !== 0) {
    throw new Error(
      `Could not confirm remote workspace creation. Inspect ${directory} before retrying.`,
      { cause: error },
    );
  }
  throw error;
}

export async function createRemoteShellSandboxBackend(
  params: CreateSandboxBackendParams,
  options: RemoteShellSandboxBackendOptions,
): Promise<SandboxBackendHandle & RemoteShellSandboxHandle> {
  if ((params.cfg.docker.binds?.length ?? 0) > 0) {
    throw new Error("Remote shell sandbox backend does not support sandbox.docker.binds.");
  }
  const runtimePaths = options.preprovisionedWorkdir
    ? resolvePreprovisionedRuntimePaths(options.preprovisionedWorkdir)
    : resolveRemoteShellRuntimePaths(params.cfg.ssh.workspaceRoot, params.scopeKey);
  const backend = new RemoteShellSandboxBackendImpl({
    ...options,
    createParams: params,
    backendId: options.backendId ?? params.cfg.backend,
    runtimePaths,
  });
  const handle = backend.asHandle();
  if (
    handle.id === "ssh" &&
    !options.preprovisionedWorkdir &&
    params.scopeKey === "shared" &&
    (params.sharedWorkspaceV1 ||
      (params.cfg.workspaceAccess !== "rw" &&
        !params.registeredRuntimeIds?.includes(handle.runtimeId)))
  ) {
    await backend.ensureRuntime({
      requireFresh: !params.registeredRuntimeIds?.includes(handle.runtimeId),
      signal: params.setupSignal,
    });
  }
  if (
    handle.id === "ssh" &&
    params.cfg.workspaceAccess === "rw" &&
    !options.preprovisionedWorkdir
  ) {
    bindSandboxSkillRuntimeOwner(handle, {
      prepareRuntime: (signal) => backend.ensureRuntime({ signal }),
      runRuntimeProbe: ({ script, args, pathPrepend, ...probeOptions }) => {
        const workdir = handle.workdir;
        const validate = buildRemoteWorkdirValidationCommand({ workdir, root: workdir });
        const env = buildSandboxEnv({
          containerWorkdir: workdir,
          sandboxEnv: handle.env,
          pathPrepend,
        });
        return backend.runRemoteShellScript(
          {
            ...probeOptions,
            script: "exec /bin/sh -s",
            stdin: [
              "imagePath=$PATH",
              ...remoteExecEnvironment(env),
              `${validate} >/dev/null && cd ${shellEscape(workdir)} || exit 3`,
              buildRemoteCommand(["set", "--", ...(args ?? [])]),
              script,
              "",
            ].join("\n"),
          },
          "probe",
        );
      },
    });
  }
  return handle;
}

class RemoteShellSandboxBackendImpl {
  private admittedClaim?: string;
  private ensurePromise: Promise<void> | null = null;
  private refreshedSkillsForNextExecWorkdir: string | null = null;
  private readonly pendingExecs = new WeakMap<object, PendingExec>();

  constructor(
    private readonly params: RemoteShellSandboxBackendOptions & {
      createParams: CreateSandboxBackendParams;
      backendId: string;
      runtimePaths: ResolvedRemoteRuntimePaths;
    },
  ) {}

  asHandle(): SandboxBackendHandle & RemoteShellSandboxHandle {
    return {
      id: this.params.backendId,
      runtimeId: this.params.runtimeId ?? this.params.runtimePaths.runtimeId,
      runtimeLabel: this.params.runtimeId ?? this.params.runtimePaths.runtimeId,
      workdir: this.params.runtimePaths.remoteWorkspaceDir,
      env: this.params.createParams.cfg.docker.env,
      configLabel: this.params.configLabel,
      configLabelKind: this.params.configLabelKind,
      workdirValidation: "backend",
      validateWorkdir: (workdir) => this.validateWorkdir(workdir),
      discardPreparedWorkdir: (workdir) => this.discardPreparedWorkdir(workdir),
      workdirRoots: [
        this.params.runtimePaths.remoteWorkspaceDir,
        ...(this.params.preprovisionedWorkdir
          ? []
          : [this.params.runtimePaths.remoteAgentWorkspaceDir]),
      ],
      remoteWorkspaceDir: this.params.runtimePaths.remoteWorkspaceDir,
      remoteAgentWorkspaceDir: this.params.runtimePaths.remoteAgentWorkspaceDir,
      buildExecSpec: async ({ command, workdir, env, usePty }) => {
        const remoteWorkdir = workdir ?? this.params.runtimePaths.remoteWorkspaceDir;
        const remoteCommand = buildValidatedExecRemoteCommand({
          command,
          workdir: remoteWorkdir,
          env: {},
        });
        await this.ensureRuntime();
        const session = await this.createSession();
        try {
          if (!this.consumeRefreshedSkillsForNextExec(remoteWorkdir)) {
            await this.refreshRemoteSkillsWorkspace(session);
          }
          this.params.createParams.assertRuntimeCurrent?.();
          const prepared = await session.prepareExec({
            remoteCommand,
            env,
            tty: usePty,
          });
          try {
            this.params.createParams.assertRuntimeCurrent?.();
          } catch (error) {
            await prepared.cleanup();
            throw error;
          }
          const finalizeToken = {};
          this.pendingExecs.set(finalizeToken, { session, cleanup: prepared.cleanup });
          return {
            argv: prepared.argv,
            ...(prepared.launch ? { launch: prepared.launch } : {}),
            env: prepared.env,
            cwd: prepared.cwd,
            stdinMode: "pipe-open",
            prepareCurrent: this.params.prepareCurrent,
            assertCurrent: this.params.createParams.assertRuntimeCurrent,
            finalizeToken,
          };
        } catch (error) {
          await session.dispose();
          throw error;
        }
      },
      finalizeExec: async ({ token }) => {
        if (!token || typeof token !== "object") {
          return;
        }
        const pending = this.pendingExecs.get(token);
        if (!pending) {
          return;
        }
        this.pendingExecs.delete(token);
        try {
          await pending.cleanup();
        } finally {
          await pending.session.dispose();
        }
      },
      runShellCommand: (command) => this.runRemoteShellScript(command),
      createFsBridge: ({ sandbox }) =>
        createRemoteShellSandboxFsBridge({
          sandbox,
          runtime: this.asHandle(),
        }),
      runRemoteShellScript: (command) => this.runRemoteShellScript(command),
    };
  }

  private async createSession(): Promise<RemoteShellSandboxSession> {
    this.params.createParams.assertRuntimeCurrent?.();
    const session = await this.params.createSession(this.admittedClaim);
    try {
      this.params.createParams.assertRuntimeCurrent?.();
      return session;
    } catch (error) {
      await session.dispose();
      throw error;
    }
  }

  async ensureRuntime({
    signal,
    requireFresh = false,
  }: { signal?: AbortSignal; requireFresh?: boolean } = {}): Promise<void> {
    if (this.ensurePromise) {
      return await racePromiseWithAbortSignal(
        this.ensurePromise,
        signal,
        (aborted) => aborted.reason,
      );
    }
    this.ensurePromise = this.ensureRuntimeInner(requireFresh, signal);
    try {
      await this.ensurePromise;
    } catch (error) {
      this.ensurePromise = null;
      throw error;
    }
  }

  private async ensureRuntimeInner(requireFresh: boolean, signal?: AbortSignal): Promise<void> {
    if (this.params.preprovisionedWorkdir) {
      return;
    }
    const session = await this.createSession();
    let stagingRoot: string | undefined;
    try {
      signal?.throwIfAborted();
      this.params.createParams.assertRuntimeCurrent?.();
      const shared = this.params.createParams.sharedWorkspaceV1;
      const claim = this.params.workspaceClaim;
      const verify = shared && !requireFresh;
      const exists = await session.runCommand({
        signal,
        remoteCommand: remoteWorkspaceAdmission(
          this.params.runtimePaths.runtimeRootDir,
          shared ? { claim, action: verify ? "verify" : "setup" } : undefined,
        ),
      });
      const presence = exists.stdout.toString("utf8").trim();
      if (verify || (claim && presence === "claimed")) {
        this.admittedClaim = claim;
        return;
      }
      if (requireFresh && presence !== "0") {
        throw new Error(
          `Cannot verify the shared SSH workspace at ${this.params.runtimePaths.runtimeRootDir}. Restore the original directory or have its owner save a backup and move the existing directory aside before retrying.`,
        );
      }
      if (presence === "1") {
        return;
      }
      this.params.createParams.assertRuntimeCurrent?.();
      const stage = await createClaimedWorkspaceStage(
        session,
        this.params.runtimePaths.runtimeRootDir,
        signal,
        claim,
      );
      stagingRoot = stage.directory;
      signal?.throwIfAborted();
      this.params.createParams.assertRuntimeCurrent?.();
      await session.uploadDirectory({
        signal,
        localDir: this.params.createParams.workspaceDir,
        remoteDir: path.posix.join(stagingRoot, "workspace"),
        remoteRootDir: stagingRoot,
      });
      signal?.throwIfAborted();
      if (
        this.params.createParams.cfg.workspaceAccess !== "none" &&
        path.resolve(this.params.createParams.agentWorkspaceDir) !==
          path.resolve(this.params.createParams.workspaceDir)
      ) {
        this.params.createParams.assertRuntimeCurrent?.();
        await session.uploadDirectory({
          signal,
          localDir: this.params.createParams.agentWorkspaceDir,
          remoteDir: path.posix.join(stagingRoot, "agent"),
          remoteRootDir: stagingRoot,
        });
        signal?.throwIfAborted();
      }
      const sshClaim = shared ? path.posix.basename(stage.claim) : undefined;
      const publish = async () => {
        this.params.createParams.assertRuntimeCurrent?.();
        await session.runCommand({
          signal,
          remoteCommand: buildRemoteCommand([
            "/bin/sh",
            "-c",
            shared
              ? 'test -d "$1" && test ! -L "$1" && shift && exec "$@"'
              : 'rmdir -- "$1" && shift && exec "$@"',
            "openclaw-sandbox-publish",
            stage.claim,
            "python3",
            "-c",
            PUBLISH_REMOTE_WORKSPACE,
            stage.directory,
            this.params.runtimePaths.runtimeRootDir,
            ...(requireFresh ? ["fresh"] : []),
          ]),
        });
        stagingRoot = undefined;
        return sshClaim;
      };
      if (shared) {
        await shared.provision(publish, sshClaim);
        this.admittedClaim = sshClaim;
      } else {
        await publish();
      }
    } catch (error) {
      if (stagingRoot) {
        const cleaned = await this.cleanupRemoteStage(session, CLEANUP_REMOTE_WORKSPACE_STAGE, [
          stagingRoot,
        ]);
        if (cleaned === undefined) {
          throw new Error(
            `Could not confirm remote workspace cleanup. Inspect ${stagingRoot} for a partial upload before retrying.`,
            { cause: error },
          );
        }
      }
      throw error;
    } finally {
      await session.dispose();
    }
  }

  private async validateWorkdir(workdir: string): Promise<string | null> {
    await this.ensureRuntime();
    const session = await this.createSession();
    let refreshedSkillsForWorkdir: string | null = null;
    try {
      if (isRemotePathInsideRoot(this.params.runtimePaths.remoteSkillsWorkspaceDir, workdir)) {
        await this.refreshRemoteSkillsWorkspace(session);
        refreshedSkillsForWorkdir = workdir;
        this.refreshedSkillsForNextExecWorkdir = workdir;
      }
      this.params.createParams.assertRuntimeCurrent?.();
      const result = await session.runCommand({
        remoteCommand: buildRemoteWorkdirValidationCommand({
          workdir,
          root: this.resolveWorkdirValidationRoot(workdir),
        }),
        allowFailure: true,
      });
      const resolvedWorkdir = result.code === 0 ? result.stdout.toString("utf8").trim() : "";
      if (refreshedSkillsForWorkdir) {
        this.refreshedSkillsForNextExecWorkdir = resolvedWorkdir || null;
      }
      return resolvedWorkdir || null;
    } catch (error) {
      if (
        refreshedSkillsForWorkdir &&
        this.refreshedSkillsForNextExecWorkdir === refreshedSkillsForWorkdir
      ) {
        this.refreshedSkillsForNextExecWorkdir = null;
      }
      throw error;
    } finally {
      await session.dispose();
    }
  }

  private discardPreparedWorkdir(workdir: string): void {
    if (this.refreshedSkillsForNextExecWorkdir === workdir) {
      this.refreshedSkillsForNextExecWorkdir = null;
    }
  }

  private consumeRefreshedSkillsForNextExec(workdir: string): boolean {
    const refreshed = this.refreshedSkillsForNextExecWorkdir === workdir;
    this.refreshedSkillsForNextExecWorkdir = null;
    return refreshed;
  }

  private resolveWorkdirValidationRoot(workdir: string): string {
    const roots = [
      this.params.runtimePaths.remoteAgentWorkspaceDir,
      this.params.runtimePaths.remoteWorkspaceDir,
    ];
    return (
      roots.find((root) => isRemotePathInsideRoot(root, workdir)) ??
      this.params.runtimePaths.remoteWorkspaceDir
    );
  }

  private async refreshRemoteSkillsWorkspace(
    session: RemoteShellSandboxSession,
    signal?: AbortSignal,
  ): Promise<void> {
    const { cfg, skillsWorkspaceDir } = this.params.createParams;
    if (this.params.preprovisionedWorkdir || cfg.workspaceAccess !== "rw" || !skillsWorkspaceDir) {
      return;
    }
    const { remoteSkillsWorkspaceDir, runtimeRootDir } = this.params.runtimePaths;
    await enqueueKeyedTask({
      tails: remoteSkillsRefreshTails,
      key: JSON.stringify([
        this.params.backendId,
        this.params.runtimeId ?? this.params.configLabel ?? cfg.ssh.target,
        remoteSkillsWorkspaceDir,
      ]),
      signal,
      task: async () => {
        const hasSkills = await isExistingDirectory(skillsWorkspaceDir);
        signal?.throwIfAborted();
        this.params.createParams.assertRuntimeCurrent?.();
        const stageName = `upload-${randomUUID()}`;
        const stagingDir = path.posix.join(remoteSkillsWorkspaceDir, ".staging", stageName);
        const scriptArgs = [runtimeRootDir, remoteSkillsWorkspaceDir, stageName];
        const expected = hasSkills ? await describeSkillsWorkspace(skillsWorkspaceDir, signal) : {};
        const runScript = (script: string, stdin?: string) =>
          session.runCommand({
            remoteCommand: buildRemoteCommand(["python3", "-c", script, ...scriptArgs]),
            stdin,
            signal,
          });
        const checkCurrent = () => {
          signal?.throwIfAborted();
          this.params.createParams.assertRuntimeCurrent?.();
        };
        const verification = await runScript(VERIFY_REMOTE_SKILLS, JSON.stringify(expected));
        if (verification.stdout.toString("utf8").trim() === "unchanged") {
          return;
        }
        checkCurrent();
        let staged = !hasSkills;
        while (!staged) {
          try {
            await session.uploadDirectory({
              localDir: skillsWorkspaceDir,
              remoteDir: stagingDir,
              remoteRootDir: runtimeRootDir,
              signal,
            });
            staged = true;
          } catch (error) {
            const recovery = await this.cleanupRemoteStage(session, RECOVER_REMOTE_SKILLS_UPLOAD, [
              ...scriptArgs,
              signal?.aborted ? "stage" : "reclaim",
            ]);
            if (recovery === "full") {
              throw new Error(
                "The sandbox host has no disk space to update changed skills. The current skills were kept. Free some space on the sandbox host and try again.",
                { cause: error },
              );
            }
            if (recovery !== "reclaimed") {
              throw error;
            }
          }
          checkCurrent();
        }
        checkCurrent();
        await session.runCommand({
          remoteCommand: buildRemoteCommand([
            "/bin/sh",
            "-c",
            [
              ...(hasSkills
                ? ['[ -d "$1" ] || { echo "uploaded skills are missing: $1" >&2; exit 1; }']
                : []),
              ENSURE_REMOTE_REAL_DIRECTORY_SCRIPT,
              'script="$3"; shift 3',
              'exec python3 -c "$script" "$@"',
            ].join("\n"),
            "openclaw-sandbox-skills-publish",
            stagingDir,
            runtimeRootDir,
            PUBLISH_REMOTE_SKILLS,
            ...scriptArgs,
          ]),
          signal,
        });
      },
    });
  }

  private async cleanupRemoteStage(
    session: RemoteShellSandboxSession,
    script: string,
    args: string[],
  ): Promise<string | undefined> {
    const result = await session
      .runCommand({
        remoteCommand: buildRemoteCommand(["python3", "-c", script, ...args]),
        allowFailure: true,
        signal: remoteStageDeadline(),
      })
      .catch(() => undefined);
    return result?.code === 0 ? result.stdout.toString("utf8").trim() : undefined;
  }

  async runRemoteShellScript(
    params: SandboxBackendCommandParams,
    purpose: "workspace" | "probe" = "workspace",
  ): Promise<SandboxBackendCommandResult> {
    params.signal?.throwIfAborted();
    if (purpose === "workspace") {
      await this.ensureRuntime({ signal: params.signal });
      params.signal?.throwIfAborted();
    }
    const session = await this.createSession();
    try {
      params.signal?.throwIfAborted();
      if (purpose === "workspace") {
        await this.refreshRemoteSkillsWorkspace(session, params.signal);
      }
      params.signal?.throwIfAborted();
      this.params.createParams.assertRuntimeCurrent?.();
      const result = await session.runCommand({
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          params.script,
          "openclaw-sandbox-fs",
          ...(params.args ?? []),
        ]),
        stdin: params.stdin,
        allowFailure: params.allowFailure,
        signal: params.signal,
      });
      this.params.createParams.assertRuntimeCurrent?.();
      return result;
    } finally {
      await session.dispose();
    }
  }
}

async function isExistingDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

function normalizeRemotePath(input: string): string {
  const normalized = path.posix.normalize(input.replace(/\\/g, "/"));
  return normalized === "/" ? normalized : normalized.replace(/\/+$/g, "");
}

function isRemotePathInsideRoot(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeRemotePath(root);
  const normalizedCandidate = normalizeRemotePath(candidate);
  return (
    normalizedCandidate === normalizedRoot ||
    (normalizedRoot === "/"
      ? normalizedCandidate.startsWith("/")
      : normalizedCandidate.startsWith(`${normalizedRoot}/`))
  );
}

export function resolveRemoteShellRuntimePaths(
  workspaceRoot: string,
  scopeKey: string,
): ResolvedRemoteRuntimePaths {
  const runtimeId = buildRemoteShellRuntimeId(scopeKey);
  const runtimeRootDir = path.posix.join(workspaceRoot, runtimeId);
  return {
    runtimeId,
    runtimeRootDir,
    remoteWorkspaceDir: path.posix.join(runtimeRootDir, "workspace"),
    remoteAgentWorkspaceDir: path.posix.join(runtimeRootDir, "agent"),
    remoteSkillsWorkspaceDir: path.posix.join(
      runtimeRootDir,
      "workspace",
      ".openclaw",
      "sandbox-skills",
    ),
  };
}

function resolvePreprovisionedRuntimePaths(
  params: PreprovisionedRemoteWorkdir,
): ResolvedRemoteRuntimePaths {
  const remoteWorkspaceDir = params.remoteWorkspaceDir;
  if (
    !path.posix.isAbsolute(remoteWorkspaceDir) ||
    remoteWorkspaceDir === "/" ||
    path.posix.normalize(remoteWorkspaceDir) !== remoteWorkspaceDir ||
    remoteWorkspaceDir.endsWith("/")
  ) {
    throw new Error("Preprovisioned remote workdir must be an absolute non-root path.");
  }
  const runtimeId = params.runtimeId.trim();
  if (!runtimeId) {
    throw new Error("Preprovisioned remote runtime id must be a non-empty string.");
  }
  return {
    runtimeId,
    runtimeRootDir: remoteWorkspaceDir,
    remoteWorkspaceDir,
    remoteAgentWorkspaceDir: remoteWorkspaceDir,
    remoteSkillsWorkspaceDir: path.posix.join(remoteWorkspaceDir, ".openclaw", "sandbox-skills"),
  };
}

function buildRemoteShellRuntimeId(scopeKey: string): string {
  const trimmed = scopeKey.trim() || "session";
  if (/:workspace:[a-f0-9]{32}$/i.test(trimmed)) {
    return `openclaw-ssh-workspace-${hashTextSha256(trimmed).slice(0, 32)}`;
  }
  const safe = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const hash = Array.from(trimmed).reduce(
    (acc, char) => ((acc * 33) ^ char.charCodeAt(0)) >>> 0,
    5381,
  );
  return `openclaw-ssh-${safe || "session"}-${hash.toString(16).slice(0, 8)}`;
}
