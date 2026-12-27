import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Transferable } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  GitWorktreeEffect,
  GitWorktreeEffectResult,
} from "../agents/worktrees/git-worktree-operations.js";
import { runGitBytes, runGitBuffered } from "../agents/worktrees/git.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../process/exec-result.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { supportsSpawnBrokerCommandTransport } from "../process/spawn-broker/pipe.js";
import { withGitProcessOperation, type GitProcessOperation } from "../process/spawn-diagnostics.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createPendingPromiseTracker } from "../shared/pending-promises.js";
import type { DiffReadTiming } from "./diff-read-timing.js";
import { withContentGitSlot } from "./git-content-budget.js";
import { runWorkspaceGitCommand } from "./git-exec.js";
import { startGitOperationTiming } from "./git-operation-timing.js";
import { isLocalOnlyGit, withLocalOnlyGit } from "./git-transport-policy.js";
import { restoreGitWorkerFailure, serializeGitWorkerFailure } from "./git-worker-context.js";
import type {
  GitWorkerCommand,
  GitWorkerHostRequest,
  GitWorkerOperations,
  GitWorkerReply,
  GitWorkerResult,
} from "./git-worker-contract.js";
import {
  captureGitCheckoutDiscovery,
  GIT_WORKER_HOST_BATCH_LIMIT,
  WORKSPACE_GIT_INPUT_REFUSED,
} from "./git-worker-contract.js";
import { resolveEnvironmentValue } from "./process-env.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { resolvePreferredOpenClawTmpDir } from "./tmp-openclaw-dir.js";
import { createWorkerMutationAuthority } from "./worker-mutation-authority.js";
import { tryAcquireWorkerComputePermits } from "./worker-task-capacity.js";
import {
  WorkerTaskError,
  createOwnedWorkerTaskPool,
  type WorkerTaskResponse,
} from "./worker-task-pool.js";
import { ownedWorkerBytes } from "./worker-transfer-bytes.js";

type GitPool = ReturnType<
  typeof createOwnedWorkerTaskPool<GitWorkerCommand, GitWorkerReply<GitWorkerResult>>
>;
const POOL_OWNERS = [
  "reads",
  "summary",
  "content",
  "workspace",
  "workspaceReconciliationOutput",
  "worktrees",
  "worktreeMaintenance",
  "worktreeAdmissionEviction",
] as const;
type GitWorkerRuntime = Partial<Record<(typeof POOL_OWNERS)[number], GitPool>> & {
  pending: Set<Promise<unknown>>;
  closing?: Promise<void>;
};
const MAX_PENDING_OPERATIONS = 128;
const getWorkerPhaseTimeoutMs = () => resolveTimeoutMs("infra.git.worker-phase", 30 * 60_000);
let reportedMissingWorkspaceGitBroker = false;
const log = createSubsystemLogger("git/worker");
const operationDiagnostics = channel("openclaw.git.operation");
const SPAWN_OPERATIONS = {
  "github.profile-token": "github.identity",
  "github.profile-stage": "github.identity",
  "github.profile-refresh": "github.identity",
  "checkout.bootstrap-workspace": "repository.identities",
  "repository.identities": "repository.identities",
  "repository.branches": "repository.branches",
  "checkout.revision": "checkout.revision",
  "checkout.context": "checkout.context",
  "checkout.diff": "checkout.diff",
  "checkout.baseline": "checkout.baseline",
  "pull-request.branch-facts": "pull-request.branch-facts",
  "pull-request.branch-comparison": "pull-request.branch-facts",
  "worktree.snapshot": "worktree.snapshot",
  "worktree.snapshot-verify-exact": "worktree.snapshot",
  "worktree.cleanup-inspection": "worktree.cleanup",
  "worktree.cleanup-fingerprint": "worktree.cleanup",
  "worktree.eviction-classify": "worktree.cleanup",
  "worktree.eviction-source": "worktree.cleanup",
  "worktree.eviction-repositories": "worktree.cleanup",
  "worktree.eviction-purge": "worktree.cleanup",
  "worktree.provisioning-inspection": "worktree.provision",
  "worktree.git-size": "worktree.inspect",
  "worktree.checkout-transition-size": "worktree.inspect",
  "workspace.artifacts": "workspace.inventory",
  "workspace.inventory.select": "workspace.inventory",
  "workspace.inventory.existing": "workspace.inventory",
  "workspace.inventory.paths": "workspace.inventory",
  "workspace.inventory.staged-directories": "workspace.inventory",
  "workspace.manifest.local": "workspace.manifest",
  "workspace.manifest.capture": "workspace.manifest",
  "workspace.manifest.base-refresh": "workspace.manifest",
  "workspace.manifest.snapshot": "workspace.manifest",
  "workspace.manifest.document": "workspace.manifest",
  "workspace.manifest.initial": "workspace.manifest",
  "workspace.manifest.template": "workspace.manifest",
  "workspace.manifest.reference": "workspace.manifest",
  "workspace.manifest.parse": "workspace.manifest",
  "workspace.manifest.paths": "workspace.manifest",
  "workspace.manifest.serialize": "workspace.manifest",
  "workspace.manifest.overlay": "workspace.manifest",
  "workspace.manifest.pair": "workspace.manifest",
  "workspace.manifest.staged": "workspace.manifest",
  "workspace.manifest.result": "workspace.manifest",
  "workspace.manifest.file": "workspace.manifest",
  "workspace.manifest.nodes": "workspace.manifest",
  "workspace.manifest.stage-input": "workspace.manifest",
  "workspace.manifest.tree-input": "workspace.manifest",
  "workspace.manifest.remote-capture": "workspace.manifest",
  "workspace.reconcile.preflight": "workspace.manifest",
  "workspace.reconcile.patch": "workspace.manifest",
  "workspace.reconcile.ownership": "workspace.manifest",
  "workspace.reconcile.apply": "workspace.manifest",
  "workspace.reconcile.recover": "workspace.manifest",
  "workspace.reconcile.temporary": "workspace.manifest",
} satisfies Record<keyof GitWorkerOperations, GitProcessOperation>;

function runtime(): GitWorkerRuntime {
  return resolveGlobalSingleton<GitWorkerRuntime>(
    Symbol.for("openclaw.gitOperations"),
    () => ({ pending: new Set() }),
    (state) => {
      state.closing ??= (async () => {
        await Promise.all(POOL_OWNERS.map((owner) => state[owner]?.close() ?? Promise.resolve()));
        await Promise.allSettled(state.pending);
        for (const owner of POOL_OWNERS) {
          state[owner] = undefined;
        }
      })().finally(() => {
        state.closing = undefined;
      });
      return state.closing;
    },
  );
}

function poolFor(
  state: GitWorkerRuntime,
  command: GitWorkerCommand,
  contentRead: boolean,
  interactive: boolean,
  foregroundWorktreeEviction: boolean,
): GitPool {
  const owner = interactive
    ? "summary"
    : foregroundWorktreeEviction ||
        (command.type === "worktree.eviction-repositories" && command.input.includeHeads === false)
      ? "worktreeAdmissionEviction"
      : command.type === "worktree.snapshot" ||
          command.type === "worktree.eviction-purge" ||
          command.type === "worktree.cleanup-inspection" ||
          command.type === "worktree.cleanup-fingerprint" ||
          command.type === "worktree.eviction-classify" ||
          command.type === "worktree.eviction-repositories"
        ? "worktreeMaintenance"
        : command.type.startsWith("worktree.") ||
            command.type === "github.profile-stage" ||
            command.type === "github.profile-refresh"
          ? "worktrees"
          : command.type === "workspace.reconcile.patch"
            ? "workspaceReconciliationOutput"
            : command.type.startsWith("workspace.")
              ? "workspace"
              : contentRead
                ? "content"
                : "reads";
  return (state[owner] ??= createGitPool(owner));
}

function createGitPool(owner: (typeof POOL_OWNERS)[number]): GitPool {
  return createOwnedWorkerTaskPool<GitWorkerCommand, GitWorkerReply<GitWorkerResult>>(
    {
      workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.gitOperations),
      workerClass:
        owner === "summary"
          ? "singleton"
          : owner === "reads" || owner === "content"
            ? "reader"
            : owner === "workspace"
              ? "compute"
              : "writer",
      workerOptions:
        owner === "summary" || owner === "workspace" || owner === "workspaceReconciliationOutput"
          ? {
              resourceLimits: { maxOldGenerationSizeMb: owner === "summary" ? 512 : 1024 },
              ...(owner === "workspace" ? { workerData: "workspace" } : {}),
            }
          : undefined,
      idleTimeoutMs:
        owner === "reads" || owner === "workspace"
          ? resolveTimeoutMs("infra.git.idle", 120_000)
          : undefined,
      onWorkerRetiring:
        owner === "workspace"
          ? (workerId, reason) => log.info("workspace worker retiring", { workerId, reason })
          : undefined,
      sharedCompute: owner === "workspace",
    },
    owner === "content" || owner === "workspace" || owner === "workspaceReconciliationOutput"
      ? { retainOneIdleWorker: true }
      : undefined,
  );
}

export function prewarmWorkspaceGitWorker(owner: string): void {
  const state = runtime();
  if (state.closing) {
    return;
  }
  const pool = (state.workspace ??= createGitPool("workspace"));
  setImmediate(() => pool.prewarm(owner)).unref();
}

export type GitWorkerOperationOptions = {
  idleIoPriority?: boolean;
  foregroundWorktreeEviction?: boolean;
  diffTiming?: DiffReadTiming;
  inputBytes?: number;
  transferList?: (command: GitWorkerCommand) => readonly Transferable[];
  signal?: AbortSignal;
  assertCurrent?: () => void;
  onNotification?: () => boolean;
  git?: {
    text: typeof runGitBytes;
    buffered: typeof runGitBuffered;
  };
  onInventoryChunk?: (bytes: Uint8Array, context: { signal: AbortSignal }) => Promise<void>;
  readWorkspaceManifest?: (
    knownTreeRoot: string | undefined,
    context: { signal: AbortSignal; workerId: number },
  ) => Promise<Uint8Array<ArrayBuffer>>;
  onEffect?: (
    effect: GitWorktreeEffect,
    context: { signal: AbortSignal },
  ) => Promise<GitWorktreeEffectResult> | GitWorktreeEffectResult;
};

function checkoutConfigPaths(env: NodeJS.ProcessEnv) {
  const globalConfig = resolveEnvironmentValue(env, "GIT_CONFIG_GLOBAL");
  const home = resolveEnvironmentValue(env, "HOME") || os.homedir();
  const xdg = resolveEnvironmentValue(env, "XDG_CONFIG_HOME") || path.join(home, ".config");
  const paths = globalConfig
    ? [globalConfig]
    : [path.join(home, ".gitconfig"), path.join(xdg, "git", "config")];
  let gitSearchPath: string | undefined;
  if (!/^(?:1|true|yes|on)$/i.test(resolveEnvironmentValue(env, "GIT_CONFIG_NOSYSTEM") ?? "")) {
    const system = resolveEnvironmentValue(env, "GIT_CONFIG_SYSTEM");
    if (system) {
      paths.push(system);
    } else {
      gitSearchPath = resolveEnvironmentValue(env, "PATH") ?? "";
    }
  }
  return { paths, gitSearchPath };
}

export async function runGitWorkerOperation<Command extends GitWorkerCommand>(
  command: Command,
  options: GitWorkerOperationOptions = {},
): Promise<GitWorkerOperations[Command["type"]]["output"]> {
  const state = runtime();
  if (state.closing || state.pending.size >= MAX_PENDING_OPERATIONS) {
    throw new WorkerTaskError(
      "Git operation capacity is unavailable; retry the request.",
      "unavailable",
    );
  }
  options.signal?.throwIfAborted();
  options.assertCurrent?.();
  const transferList = options.transferList?.(command);
  const admitted = transferList
    ? structuredClone(command, { transfer: [...new Set(transferList)] })
    : structuredClone(command);
  const filesystemOnly =
    admitted.type.startsWith("github.profile-") || admitted.type === "checkout.bootstrap-workspace";
  const baseEnv = filesystemOnly ? {} : { ...process.env };
  admitted.filesystemRefs =
    !filesystemOnly &&
    options.git === undefined &&
    !Object.entries(baseEnv).some(
      ([key, value]) =>
        value !== undefined &&
        (/^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CEILING_DIRECTORIES|GIT_DISCOVERY_ACROSS_FILESYSTEM|GIT_NAMESPACE|GIT_SHALLOW_FILE|GIT_GRAFT_FILE|GIT_REPLACE_REF_BASE|GIT_NO_REPLACE_OBJECTS|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CONFIG_PARAMETERS)$/i.test(
          key,
        ) ||
          (admitted.type === "checkout.revision" &&
            (admitted.input.scope === "diff" || admitted.input.scope === "context") &&
            /^GIT_CONFIG_COUNT$/i.test(key) &&
            Number(value) !== 0) ||
          (/^(HOME|XDG_CONFIG_HOME|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM)$/i.test(key) &&
            /[\r\n]/u.test(value))),
    )
      ? createHash("sha256")
          .update(
            JSON.stringify(
              Object.entries(baseEnv)
                .filter(([key]) => /^(GIT_|HOME$|XDG_CONFIG_HOME$|PATH$|SUDO_UID$)/i.test(key))
                .toSorted(([left], [right]) => left.localeCompare(right)),
            ),
          )
          .digest("hex")
      : undefined;
  if (admitted.type === "checkout.revision" && admitted.input.scope === "context") {
    admitted.input = { ...admitted.input, ...checkoutConfigPaths(baseEnv) };
  }
  const operation = executeOperation(state, admitted, baseEnv, {
    ...options,
    git: options.git ? { text: options.git.text, buffered: options.git.buffered } : undefined,
  });
  // SAFETY: Private typed workers bind the operation discriminant to this result contract.
  return createPendingPromiseTracker(state.pending)(operation) as Promise<
    GitWorkerOperations[Command["type"]]["output"]
  >;
}

async function executeOperation(
  state: GitWorkerRuntime,
  command: GitWorkerCommand,
  baseEnv: NodeJS.ProcessEnv,
  options: GitWorkerOperationOptions,
): Promise<GitWorkerResult> {
  const brokerEligible =
    process.platform === "linux" &&
    baseEnv.OPENCLAW_GATEWAY_HOST_LIFELINE?.trim() !== "stdin" &&
    (command.type === "workspace.reconcile.patch" ||
      command.type === "workspace.reconcile.apply" ||
      command.type === "workspace.reconcile.recover");
  const brokerCandidate =
    brokerEligible && supportsSpawnBrokerCommandTransport() ? getSpawnBroker() : undefined;
  const workspaceBroker =
    brokerCandidate &&
    (await brokerCandidate.ready().then(
      () => true,
      () => false,
    ))
      ? brokerCandidate
      : undefined;
  command.workspaceGitBroker = workspaceBroker ? true : undefined;
  if (brokerEligible && !workspaceBroker && !reportedMissingWorkspaceGitBroker) {
    reportedMissingWorkspaceGitBroker = true;
    log.warn("Workspace Git spawn broker unavailable. Using the Git worker.");
  }
  const localOnlyGit = isLocalOnlyGit();
  const observedAt = operationDiagnostics.hasSubscribers ? performance.now() : undefined;
  const branchRead =
    command.type === "pull-request.branch-facts" ||
    command.type === "pull-request.branch-comparison";
  const contentRoot =
    command.type === "checkout.diff" || command.type === "checkout.baseline"
      ? command.input.cwd
      : branchRead
        ? command.input.root
        : undefined;
  const contentRead = contentRoot !== undefined;
  const checkoutCwd =
    command.type === "checkout.context"
      ? command.input.root
      : branchRead
        ? (command.input.sourceCwd ?? command.input.root)
        : contentRoot;
  if (checkoutCwd !== undefined) {
    if (!branchRead) {
      command.checkoutDiscovery = captureGitCheckoutDiscovery(baseEnv);
    }
    for (const key of ["GIT_DIR", "GIT_WORK_TREE"]) {
      const value = resolveEnvironmentValue(baseEnv, key);
      if (value && !path.isAbsolute(value)) {
        const base = path.isAbsolute(checkoutCwd)
          ? checkoutCwd
          : `${process.cwd()}${path.sep}${checkoutCwd}`;
        baseEnv[key] = `${base}${path.sep}${value}`;
      }
    }
  }
  const interactive =
    (command.type === "checkout.diff" && command.input.summaryOnly === true) ||
    (command.type === "checkout.revision" && command.input.scope === "diff");
  const snapshot =
    command.type === "worktree.snapshot" || command.type === "worktree.snapshot-verify-exact";
  const contentGit = contentRead || snapshot;
  if (snapshot) {
    baseEnv.GIT_NO_LAZY_FETCH = "1";
    baseEnv.GIT_ALLOW_PROTOCOL = "";
  }
  let gitCommandCount = 0;
  let summedGitWallMs = 0;
  let summedGitQueueWaitMs = 0;
  let gitStdoutBytes = 0;
  let gitStderrBytes = 0;
  let gitTimeoutCount = 0;
  let workerQueueWaitMs: number | null = null;
  let slowestGitCommand:
    | { command: string; diffMode?: string; durationMs: number; termination: string }
    | undefined;
  const timing =
    contentRoot !== undefined
      ? startGitOperationTiming("content-read", log, () => ({
          operation: command.type,
          ...(command.type === "checkout.diff"
            ? {
                scope: command.input.scope ?? "all",
                summaryOnly: command.input.summaryOnly === true,
              }
            : {}),
          checkoutId: createHash("sha256")
            .update(path.resolve(contentRoot))
            .digest("hex")
            .slice(0, 16),
          checkoutClass:
            command.type === "pull-request.branch-facts" && command.input.refreshIndex
              ? "managed"
              : "unspecified",
          gitCommandCount,
          workerQueueWaitMs,
          summedGitWallMs: Math.round(summedGitWallMs),
          summedGitQueueWaitMs: Math.round(summedGitQueueWaitMs),
          gitStdoutBytes,
          gitStderrBytes,
          gitTimeoutCount,
          slowestGitCommand,
        }))
      : undefined;
  let firstHostRequest = true;
  const measure = timing || options.diffTiming;
  let outcome: "returned" | "threw" = "threw";
  const hostWork = new Set<Promise<WorkerTaskResponse>>();
  const temporaryDirectories = new Set<string>();
  const computeGrants = new Map<number, () => void>();
  let computeGrantSequence = 0;
  const hostErrors = new Map<number, unknown>();
  let cleanupFailure: Error | undefined;
  let errorSequence = 0;
  const inputCancellation =
    workspaceBroker &&
    (command.type === "workspace.reconcile.apply" || command.type === "workspace.reconcile.recover")
      ? new AbortController()
      : undefined;
  const request = async (value: unknown, signal: AbortSignal): Promise<WorkerTaskResponse> => {
    try {
      signal.throwIfAborted();
      // SAFETY: Only the registered typed operation worker can send requests on this live channel.
      const effect = value as GitWorkerHostRequest;
      let result: unknown;
      const transferList: Transferable[] = [];
      if (effect.type === "git.workspace") {
        if (!workspaceBroker) {
          throw new Error("Workspace Git operation has no admitted spawn broker");
        }
        result = await runWithSpawnBroker(workspaceBroker, () =>
          withGitProcessOperation(SPAWN_OPERATIONS[command.type], () =>
            runWorkspaceGitCommand(
              effect.input,
              baseEnv,
              inputCancellation ? AbortSignal.any([signal, inputCancellation.signal]) : signal,
              temporaryDirectories,
            ),
          ),
        );
      } else if (effect.type === "git.text" || effect.type === "git.buffer") {
        const queuedAt = measure ? performance.now() : 0;
        const execute = async () => {
          const startedAt = measure ? performance.now() : 0;
          let termination = "threw";
          if (timing) {
            gitCommandCount++;
            summedGitQueueWaitMs += startedAt - queuedAt;
          }
          try {
            const output = await withGitProcessOperation(
              SPAWN_OPERATIONS[command.type],
              async () => {
                const runOptions = {
                  ...effect.input.options,
                  operation: SPAWN_OPERATIONS[command.type],
                  baseEnv,
                  signal,
                  beforeRun: options.assertCurrent,
                  killProcessTree: true,
                  lowerPriority: contentGit,
                  idleIoPriority: options.idleIoPriority,
                };
                if (runOptions.env && checkoutCwd !== undefined) {
                  runOptions.env = {
                    GIT_CONFIG_COUNT: resolveEnvironmentValue(baseEnv, "GIT_CONFIG_COUNT"),
                    ...runOptions.env,
                  };
                }
                if (effect.type === "git.text") {
                  const textOutput = await (options.git?.text ?? runGitBytes)(
                    effect.input.cwd,
                    effect.input.args,
                    runOptions,
                  );
                  if (textOutput.cleanup === "uncertain") {
                    throw new CommandProcessCleanupError();
                  }
                  return textOutput;
                }
                const bufferedOutput = await (options.git?.buffered ?? runGitBuffered)(
                  effect.input.cwd,
                  effect.input.args,
                  runOptions,
                );
                if (
                  bufferedOutput.error &&
                  (hasCommandProcessCleanupError(bufferedOutput.error) ||
                    readCommandProcessFailure(bufferedOutput.error)?.cleanup === "uncertain")
                ) {
                  throw bufferedOutput.error;
                }
                return bufferedOutput;
              },
            );
            if (timing) {
              termination = output.termination;
              gitStdoutBytes += output.stdout.byteLength;
              gitStderrBytes += output.stderr.byteLength;
              gitTimeoutCount += Number(termination === "timeout");
            }
            return output;
          } finally {
            if (options.diffTiming) {
              const durations = options.diffTiming.durations;
              durations["git-wall"] = (durations["git-wall"] ?? 0) + performance.now() - startedAt;
            }
            if (timing) {
              const durationMs = Math.round(performance.now() - startedAt);
              summedGitWallMs += durationMs;
              if (!slowestGitCommand || durationMs > slowestGitCommand.durationMs) {
                const args = effect.input.args;
                let i = 0;
                while (i < args.length && args[i]!.startsWith("-")) {
                  i += args[i] === "-c" || args[i] === "-C" ? 2 : 1;
                }
                const name = args[i] ?? "";
                slowestGitCommand = {
                  command:
                    /^(diff|ls-files|rev-parse|rev-list|merge-base|cat-file|symbolic-ref|for-each-ref|version|log|show|hash-object)$/.test(
                      name,
                    )
                      ? name
                      : "other",
                  ...(name === "diff"
                    ? {
                        diffMode: args.includes("--no-index")
                          ? "--no-index"
                          : (args
                              .slice(i + 1)
                              .find((arg) =>
                                /^(--shortstat|--raw|--patch|--name-status)$/.test(arg),
                              ) ?? "other"),
                      }
                    : {}),
                  durationMs,
                  termination,
                };
              }
            }
          }
        };
        const output = await (contentGit
          ? withContentGitSlot(execute, signal, interactive)
          : execute());
        const stdout = ownedWorkerBytes(output.stdout);
        const stderr = ownedWorkerBytes(output.stderr);
        result = { ...output, stdout, stderr };
        transferList.push(stdout.buffer, stderr.buffer);
      } else if (effect.type === "git.temporary-directory") {
        const workspace = effect.input.workspace;
        const directory = await fs.mkdtemp(
          workspace
            ? path.join(
                resolvePreferredOpenClawTmpDir(),
                workspace === "apply" ? "openclaw-no-git-" : `openclaw-workspace-${workspace}-`,
              )
            : path.join(os.tmpdir(), "openclaw-git-operation-"),
        );
        temporaryDirectories.add(directory);
        result = directory;
      } else if (effect.type === "compute.acquire") {
        const grant = tryAcquireWorkerComputePermits(effect.input.requested);
        if (grant.count > 0) {
          const grantId = ++computeGrantSequence;
          computeGrants.set(grantId, grant.release);
          result = { grantId, granted: grant.count };
        } else {
          result = { grantId: 0, granted: 0 };
        }
      } else if (effect.type === "compute.release") {
        const release = computeGrants.get(effect.input.grantId);
        if (release) {
          computeGrants.delete(effect.input.grantId);
          release();
        }
      } else if (effect.type === "workspace.inventory.write") {
        if (!options.onInventoryChunk) {
          throw new Error("Workspace inventory has no active output owner");
        }
        options.assertCurrent?.();
        await options.onInventoryChunk(effect.input.bytes, { signal });
      } else if (effect.type === "workspace.manifest.read") {
        if (!options.readWorkspaceManifest) {
          throw new Error("Workspace manifest has no active read owner");
        }
        options.assertCurrent?.();
        const bytes = await options.readWorkspaceManifest(effect.input.knownTreeRoot, {
          signal,
          workerId: effect.input.workerId,
        });
        result = bytes;
        transferList.push(bytes.buffer);
      } else {
        if (!options.onEffect) {
          throw new Error("Git read operation requested a lifecycle effect");
        }
        options.assertCurrent?.();
        result = await options.onEffect(effect, { signal });
      }
      return {
        input: { ok: true, value: result },
        transferList: [...new Set(transferList)],
        timeoutMs: getWorkerPhaseTimeoutMs(),
      };
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        cleanupFailure ??=
          error instanceof Error ? error : new CommandProcessCleanupError({ cause: error });
      } else if (readCommandProcessFailure(error)?.cleanup === "uncertain") {
        cleanupFailure ??= new CommandProcessCleanupError({ cause: error });
      }
      const origin = ++errorSequence;
      hostErrors.set(origin, error);
      return {
        input: { ok: false, error: { ...serializeGitWorkerFailure(error), origin } },
        timeoutMs: getWorkerPhaseTimeoutMs(),
      };
    }
  };
  const authority =
    command.type === "github.profile-refresh"
      ? createWorkerMutationAuthority(() => options.assertCurrent?.(), options.signal)
      : undefined;
  command.mutationAuthority = authority?.buffer;
  const onNotification = authority?.onNotification ?? options.onNotification;
  try {
    const enqueuedAt = measure ? performance.now() : 0;
    const input = measure
      ? () => {
          const elapsedMs = performance.now() - enqueuedAt;
          workerQueueWaitMs = Math.round(elapsedMs);
          if (options.diffTiming) {
            options.diffTiming.durations["worker-queue"] = elapsedMs;
          }
          return command;
        }
      : command;
    const reply = await poolFor(
      state,
      command,
      contentRead,
      interactive,
      options.foregroundWorktreeEviction === true,
    ).run(input, {
      affinityKey: command.type === "workspace.manifest.local" ? command.input.owner : undefined,
      inputBytes: options.inputBytes,
      transferList: options.transferList,
      signal: options.signal,
      timeoutMs: getWorkerPhaseTimeoutMs(),
      onNotification: inputCancellation
        ? (value) => {
            if (value === WORKSPACE_GIT_INPUT_REFUSED) {
              inputCancellation.abort();
            } else {
              onNotification?.();
            }
          }
        : onNotification,
      onRequest: (value, context) => {
        if (firstHostRequest) {
          firstHostRequest = false;
          timing?.markPhase();
        }
        if (
          !isRecord(value) ||
          value.type !== "git.batch" ||
          !isRecord(value.input) ||
          !Array.isArray(value.input.requests) ||
          value.input.requests.length === 0 ||
          value.input.requests.length > GIT_WORKER_HOST_BATCH_LIMIT
        ) {
          throw new Error("Invalid Git worker request batch");
        }
        const pending = Promise.all(
          value.input.requests.map((item) =>
            localOnlyGit
              ? withLocalOnlyGit(() => request(item, context.signal))
              : request(item, context.signal),
          ),
        ).then((replies): WorkerTaskResponse => ({
          input: replies.map((response) => response.input),
          transferList: [...new Set(replies.flatMap((response) => response.transferList ?? []))],
          timeoutMs: getWorkerPhaseTimeoutMs(),
        }));
        return createPendingPromiseTracker(hostWork)(pending);
      },
    });
    timing?.markPhase();
    authority?.throwIfRefused();
    if (!reply.ok) {
      if (reply.error.origin !== undefined && hostErrors.has(reply.error.origin)) {
        throw hostErrors.get(reply.error.origin);
      }
      throw restoreGitWorkerFailure(reply.error);
    }
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    if (options.diffTiming) {
      options.diffTiming.revisionUnavailableReason = reply.revisionUnavailableReason;
    }
    outcome = "returned";
    return reply.value;
  } catch (error) {
    authority?.throwIfRefused();
    throw error;
  } finally {
    for (const release of computeGrants.values()) {
      release();
    }
    computeGrants.clear();
    authority?.dispose();
    let cleanupSucceeded = false;
    try {
      await Promise.allSettled(hostWork).then(() => {
        if (cleanupFailure) {
          throw cleanupFailure;
        }
        return Promise.all(
          [...temporaryDirectories].map((directory) =>
            fs.rm(directory, { recursive: true, force: true }),
          ),
        );
      });
      cleanupSucceeded = true;
    } finally {
      timing?.finish(cleanupSucceeded ? outcome : "threw");
      if (observedAt !== undefined) {
        operationDiagnostics.publish({
          operation: command.type,
          outcome: cleanupSucceeded && outcome === "returned" ? "ok" : "error",
          elapsedMs: performance.now() - observedAt,
        });
      }
    }
  }
}
