import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
} from "./backend-handle.types.js";
import type { CreateSandboxBackendParams, SandboxBackendHandle } from "./backend.types.js";
import { hashTextSha256 } from "./hash.js";
import { listingScopes } from "./listing-scopes.js";
import {
  createRemoteShellSandboxFsBridge,
  type RemoteShellSandboxHandle,
} from "./remote-fs-bridge.js";
import {
  ADMIT_REMOTE_WORKSPACE_ROOT,
  PUBLISH_REMOTE_SKILLS,
  PUBLISH_REMOTE_WORKSPACE,
  CLEANUP_REMOTE_SKILLS_STAGE,
  CLEANUP_REMOTE_WORKSPACE_STAGE,
} from "./remote-shell-bootstrap-python.js";
import {
  buildRemoteCommand,
  buildRemoteWorkdirValidationCommand,
  buildValidatedExecRemoteCommand,
  ENSURE_REMOTE_REAL_DIRECTORY_SCRIPT,
} from "./remote-shell-command.js";
import type { RemoteShellSandboxSession } from "./remote-shell-transport.js";

type PendingExec = { session: RemoteShellSandboxSession; cleanup: () => Promise<void> };

const remoteSkillsRefreshTails = new Map<string, Promise<void>>();
const REMOTE_SKILLS_CLEANUP_TIMEOUT_MS = 5_000;

type PreprovisionedRemoteWorkdir = { runtimeId: string; remoteWorkspaceDir: string };
type ResolvedRemoteRuntimePaths = {
  runtimeId: string;
  runtimeRootDir: string;
  remoteWorkspaceDir: string;
  remoteAgentWorkspaceDir: string;
  remoteSkillsWorkspaceDir: string;
};
export type RemoteShellSandboxBackendOptions = {
  createSession: () => Promise<RemoteShellSandboxSession>;
  prepareCurrent?: () => Promise<void>;
  backendId?: string;
  runtimeId?: string;
  configLabel?: string;
  configLabelKind?: string;
  preprovisionedWorkdir?: PreprovisionedRemoteWorkdir;
};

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
  return new RemoteShellSandboxBackendImpl({
    ...options,
    createParams: params,
    backendId: options.backendId ?? params.cfg.backend,
    runtimePaths,
  }).asHandle();
}

class RemoteShellSandboxBackendImpl {
  private readonly listing = new AsyncLocalStorage<{ refresh?: Promise<void> }>();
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
    const handle: SandboxBackendHandle & RemoteShellSandboxHandle = {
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
    listingScopes().set(handle.runShellCommand, (list) => this.listing.run({}, list));
    return handle;
  }

  private async createSession(): Promise<RemoteShellSandboxSession> {
    this.params.createParams.assertRuntimeCurrent?.();
    const session = await this.params.createSession();
    try {
      this.params.createParams.assertRuntimeCurrent?.();
      return session;
    } catch (error) {
      await session.dispose();
      throw error;
    }
  }

  private async ensureRuntime(diagnoseTransport = false): Promise<void> {
    try {
      await this.ensureSharedRuntime();
    } catch (error) {
      throw diagnoseTransport ? error : originalTransportFailure(error);
    }
  }

  private async ensureSharedRuntime(): Promise<void> {
    if (this.ensurePromise) {
      return await this.ensurePromise;
    }
    this.ensurePromise = this.ensureRuntimeInner();
    try {
      await this.ensurePromise;
    } catch (error) {
      this.ensurePromise = null;
      throw error;
    }
  }

  private async ensureRuntimeInner(): Promise<void> {
    if (this.params.preprovisionedWorkdir) {
      return;
    }
    const session = await this.createSession();
    let stagingRoot: string | undefined;
    try {
      this.params.createParams.assertRuntimeCurrent?.();
      const exists = await session.runCommand({
        ...managedProbe,
        remoteCommand: buildRemoteCommand([
          "python3",
          "-c",
          ADMIT_REMOTE_WORKSPACE_ROOT,
          this.params.runtimePaths.runtimeRootDir,
        ]),
      });
      if (exists.stdout.toString("utf8").trim() === "1") {
        return;
      }
      const candidate = `${this.params.runtimePaths.runtimeRootDir}.bootstrap-${randomUUID()}`;
      this.params.createParams.assertRuntimeCurrent?.();
      await session.runCommand({
        ...managedProbe,
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          'umask 077; mkdir -- "$1"',
          "openclaw-sandbox-stage",
          candidate,
        ]),
      });
      stagingRoot = candidate;
      this.params.createParams.assertRuntimeCurrent?.();
      await session.uploadDirectory({
        localDir: this.params.createParams.workspaceDir,
        remoteDir: path.posix.join(stagingRoot, "workspace"),
        remoteRootDir: stagingRoot,
      });
      if (
        this.params.createParams.cfg.workspaceAccess !== "none" &&
        path.resolve(this.params.createParams.agentWorkspaceDir) !==
          path.resolve(this.params.createParams.workspaceDir)
      ) {
        this.params.createParams.assertRuntimeCurrent?.();
        await session.uploadDirectory({
          localDir: this.params.createParams.agentWorkspaceDir,
          remoteDir: path.posix.join(stagingRoot, "agent"),
          remoteRootDir: stagingRoot,
        });
      }
      this.params.createParams.assertRuntimeCurrent?.();
      await session.runCommand({
        ...managedProbe,
        remoteCommand: buildRemoteCommand([
          "python3",
          "-c",
          PUBLISH_REMOTE_WORKSPACE,
          stagingRoot,
          this.params.runtimePaths.runtimeRootDir,
        ]),
      });
      stagingRoot = undefined;
    } finally {
      if (stagingRoot) {
        await this.cleanupRemoteStage(session, CLEANUP_REMOTE_WORKSPACE_STAGE, [stagingRoot]);
      }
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
        ...managedProbe,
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
      throw originalTransportFailure(error);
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
    diagnoseTransport = false,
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
        if (hasSkills) {
          if (diagnoseTransport) {
            // Refuse an obstructed mount before streaming skills. The upload
            // still checks the root independently and publishes atomically.
            await session.runCommand({
              ...managedProbe,
              remoteCommand: buildRemoteCommand([
                "/bin/sh",
                "-c",
                ENSURE_REMOTE_REAL_DIRECTORY_SCRIPT,
                "openclaw-sandbox-skills-check",
                path.posix.dirname(stagingDir),
                runtimeRootDir,
              ]),
              signal,
            });
            signal?.throwIfAborted();
            this.params.createParams.assertRuntimeCurrent?.();
          }
          try {
            await session.uploadDirectory({
              localDir: skillsWorkspaceDir,
              remoteDir: stagingDir,
              remoteRootDir: runtimeRootDir,
              signal,
            });
          } catch (error) {
            await this.cleanupRemoteStage(
              session,
              CLEANUP_REMOTE_SKILLS_STAGE,
              scriptArgs,
              AbortSignal.timeout(REMOTE_SKILLS_CLEANUP_TIMEOUT_MS),
            );
            throw error;
          }
        }
        signal?.throwIfAborted();
        this.params.createParams.assertRuntimeCurrent?.();
        await session.runCommand({
          ...managedProbe,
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
    }).catch((cause: unknown) => {
      if (
        diagnoseTransport &&
        !signal?.aborted &&
        cause instanceof Error &&
        cause.message.includes("unsafe remote root symlink:") &&
        !("code" in cause && typeof cause.code === "string")
      ) {
        throw Object.assign(
          new Error("Sandbox workspace root is a symlink. Check the workspace mount.", { cause }),
          { code: "SANDBOX_WORKSPACE_ROOT_SYMLINK" },
        );
      }
      if (
        diagnoseTransport &&
        !signal?.aborted &&
        cause instanceof Error &&
        /unsafe remote directory (?:symlink|component):/.test(cause.message) &&
        !("code" in cause && typeof cause.code === "string")
      ) {
        throw Object.assign(
          new Error(
            cause.message.includes("unsafe remote directory symlink:")
              ? "Sandbox workspace preparation failed: unsafe remote directory symlink. Check the workspace mounts."
              : "Sandbox workspace preparation failed: unsafe remote directory component. Check the skills mount.",
            { cause },
          ),
          {
            code: cause.message.includes("unsafe remote directory symlink:")
              ? "SANDBOX_WORKSPACE_SYMLINK"
              : "SANDBOX_WORKSPACE_COMPONENT",
          },
        );
      }
      throw diagnoseTransport || signal?.aborted ? cause : originalTransportFailure(cause);
    });
  }

  private async cleanupRemoteStage(
    session: RemoteShellSandboxSession,
    script: string,
    args: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    await session
      .runCommand({
        remoteCommand: buildRemoteCommand(["python3", "-c", script, ...args]),
        allowFailure: true,
        signal,
      })
      .catch(() => undefined);
  }

  async runRemoteShellScript(
    params: SandboxBackendCommandParams & { diagnoseTransport?: boolean },
  ): Promise<SandboxBackendCommandResult> {
    params.signal?.throwIfAborted();
    await this.ensureRuntime(params.diagnoseTransport || Boolean(this.listing.getStore()));
    params.signal?.throwIfAborted();
    const session = await this.createSession();
    try {
      params.signal?.throwIfAborted();
      // The bridge resolver and the backend enumeration use separate sessions.
      // Keep cancellation and runtime validation per command, not per listing.
      const scope = this.listing.getStore();
      if (scope) {
        scope.refresh ??= this.refreshRemoteSkillsWorkspace(session, params.signal, true);
        await scope.refresh;
      } else {
        await this.refreshRemoteSkillsWorkspace(session, params.signal, params.diagnoseTransport);
      }
      params.signal?.throwIfAborted();
      this.params.createParams.assertRuntimeCurrent?.();
      return await session.runCommand({
        ...(params.diagnoseTransport ? managedProbe : {}),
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

function originalTransportFailure(error: unknown): unknown {
  return error instanceof Error &&
    "code" in error &&
    error.code === 255 &&
    "sshFailure" in error &&
    error.cause instanceof Error
    ? error.cause
    : error;
}

const managedProbe = { diagnoseTransport: true } as const;
