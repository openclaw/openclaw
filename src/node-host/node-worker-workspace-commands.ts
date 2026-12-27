import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveRuntimeScriptEnv } from "../../cli-invocation.mjs";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  MAX_WORKSPACE_HASH_MEMO_BYTES,
  parseRemoteWorkspaceManifestEnvelope,
  replaceWorkerWorkspaceHashMemoEntries,
  serializeRemoteWorkspaceHashMemo,
  type WorkspaceHashMemo,
} from "../gateway/worker-environments/workspace-hash-memo.js";
import type { WorkspaceManifestComputationOperations } from "../gateway/worker-environments/workspace-manifest-computation.js";
import {
  computeWorkspaceManifest,
  decodeWorkspaceManifest,
} from "../gateway/worker-environments/workspace-manifest-worker.js";
import {
  createRemoteWorkspaceManifestScript,
  REMOTE_WORKSPACE_MANIFEST_JS,
} from "../gateway/worker-environments/workspace-sync-scripts.js";
import { resolveExecutableFromPathEnv } from "../infra/executable-path.js";
import { executeGitCommandBuffered, executeGitCommandBytes } from "../infra/git-exec.js";
import { gitMaintenanceEnvironment } from "../infra/git-maintenance-env.js";
import {
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  NODE_WORKER_WORKSPACE_STDOUT_MAX_BYTES,
  projectNodeWorkerWorkspaceExecResult,
  type NodeWorkerWorkspaceExecInput,
  type NodeWorkerWorkspaceExecResult,
} from "../worker/node-workspace-protocol.js";
import {
  BIND_PREPARED_REPOSITORY_JS,
  runPreparedRepositoryBinding,
} from "../worker/prepared-repository-binding.js";
import {
  AUTHENTICATED_REF_REFRESH_IMPLEMENTATION_JS,
  AUTHENTICATED_REF_REFRESH_JS,
  parseNodeWorkerGitInspectionCommand,
  workerGitInspectionArgv,
} from "../worker/workspace-git-policy.js";
import {
  withNodeWorkerFilesystemCommands,
  type NodeWorkerCommandIsolation,
} from "./node-worker-command-filesystem.js";
import { assertWorkspaceArgv } from "./node-worker-workspace-identity.js";
import type { NodeWorkerWorkspaceProcesses } from "./node-worker-workspace-processes.js";
import type { NodeWorkerWorkspaceQuiescence } from "./node-worker-workspace-quiescence.js";

export const TRANSFER_TIMEOUT_MS = 10 * 60_000;
const NODE_MANIFEST_MEMO_BYTES = NODE_WORKER_WORKSPACE_STDOUT_MAX_BYTES - 4096;
const boundedManifestScript = createRemoteWorkspaceManifestScript(NODE_MANIFEST_MEMO_BYTES);

function nodeWorkspaceManifestCapture(argv: readonly string[], workspaceDir: string) {
  if (
    argv[0] !== "node" ||
    argv[1] !== "-e" ||
    (argv[2] !== REMOTE_WORKSPACE_MANIFEST_JS && argv[2] !== boundedManifestScript) ||
    argv[3] !== workspaceDir
  ) {
    return undefined;
  }
  const baseCommit = argv[4] || null;
  if (
    baseCommit
      ? !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(baseCommit) ||
        (argv[5] !== "eligible" && argv[5] !== "all")
      : argv[5] !== "all"
  ) {
    return undefined;
  }
  const memoMode = argv.at(-1) === "memo-v1";
  const priorManifestDigests = argv.slice(6, memoMode ? -1 : undefined);
  if (priorManifestDigests.some((digest) => !/^[a-f0-9]{64}$/u.test(digest))) {
    return undefined;
  }
  return {
    argv: argv.slice(3),
    maxHashMemoBytes:
      argv[2] === boundedManifestScript ? NODE_MANIFEST_MEMO_BYTES : MAX_WORKSPACE_HASH_MEMO_BYTES,
  };
}

async function runNodeWorkspaceManifestCapture(
  params: WorkspaceManifestComputationOperations["workspace.manifest.remote-capture"]["input"] & {
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    isolation?: NodeWorkerCommandIsolation;
  },
): Promise<string> {
  const { env, signal, isolation, ...input } = params;
  const commandEnv = { ...workspaceInternalCommandEnv(input.home, env), GIT_NO_LAZY_FETCH: "1" };
  return await computeWorkspaceManifest(
    { type: "workspace.manifest.remote-capture", input },
    signal,
    {
      text: (cwd, args, options) =>
        withNodeWorkerFilesystemCommands(
          { isolation, workspaceDir: cwd, homeDir: input.home, env: commandEnv, signal },
          () =>
            executeGitCommandBytes(cwd, args, { ...options, baseEnv: commandEnv, env: undefined }),
        ),
      buffered: (cwd, args, options) =>
        withNodeWorkerFilesystemCommands(
          { isolation, workspaceDir: cwd, homeDir: input.home, env: commandEnv, signal },
          () =>
            executeGitCommandBuffered(cwd, args, {
              ...options,
              baseEnv: commandEnv,
              env: undefined,
            }),
        ),
    },
  );
}

export async function readWorkspaceManifest(
  homeDir: string,
  manifestRef: string,
  signal?: AbortSignal,
) {
  const raw = await fs.readFile(
    path.join(
      homeDir,
      ".openclaw-worker",
      "manifests",
      `${manifestRef.slice("sha256:".length)}.json`,
    ),
    "utf8",
  );
  const { manifest } = await decodeWorkspaceManifest(raw, manifestRef, signal);
  return { raw, manifest };
}

export function workspaceCommandEnv(
  homeDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    HOME: homeDir,
    ...(process.platform === "linux"
      ? { PATH: path.join(homeDir, ".local", "bin") + path.delimiter + (baseEnv.PATH ?? "") }
      : {}),
    ...(process.platform === "win32" ? { USERPROFILE: homeDir } : {}),
    GCM_INTERACTIVE: "Never",
    GIT_ASKPASS: "",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS: "",
  };
}

export function workspaceInternalCommandEnv(
  homeDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...workspaceCommandEnv(homeDir, baseEnv), PATH: baseEnv.PATH };
}

export function nodeWorkerGitExecutable(env: NodeJS.ProcessEnv): string {
  const executable = resolveExecutableFromPathEnv("git", env.PATH ?? "", env, {
    cwd: process.cwd(),
  });
  if (!executable) {
    throw new Error("Git is required for node worker workspace operations");
  }
  return executable;
}

function workspaceInternalCommand(argv: string[], env: NodeJS.ProcessEnv) {
  if (argv[0] === "node") {
    return { argv: [process.execPath, ...argv.slice(1)], env: resolveRuntimeScriptEnv(env) };
  }
  if (argv[0] === "git") {
    return { argv: [nodeWorkerGitExecutable(env), ...argv.slice(1)], env };
  }
  return { argv, env };
}

export async function runWorkspaceCommand(params: {
  workspaceDir: string;
  homeDir: string;
  argv: string[];
  input?: string | Uint8Array;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  isolation?: NodeWorkerCommandIsolation;
  outputDirectories?: readonly string[];
}): Promise<string> {
  const maxOutputBytes = params.maxOutputBytes ?? 128 * 1024;
  const { argv, env: baseEnv } = workspaceInternalCommand(
    params.argv,
    workspaceInternalCommandEnv(params.homeDir),
  );
  const result = await withNodeWorkerFilesystemCommands({ ...params, env: baseEnv }, () =>
    runCommandWithTimeout(argv, {
      executionIntent: "gateway-internal",
      cwd: params.workspaceDir,
      baseEnv,
      ...(params.input === undefined ? {} : { input: params.input }),
      timeoutMs: resolveTimeoutMs(
        "node-host.node-worker-workspace-commands.transfer",
        TRANSFER_TIMEOUT_MS,
      ),
      signal: params.signal,
      maxOutputBytes,
      maxCombinedOutputBytes: maxOutputBytes + 128 * 1024,
    }),
  );
  if (result.termination !== "exit" || result.code !== 0) {
    throw new Error(`workspace transfer apply failed: ${(result.stderr || result.stdout).trim()}`);
  }
  if (result.stdoutTruncatedBytes || result.outputLimitExceeded) {
    throw new Error("workspace transfer apply failed: command output was truncated");
  }
  return result.stdout;
}

export async function captureManifest(params: {
  mode: "eligible" | "all";
  workspaceDir: string;
  manifestHome: string;
  baseCommit: string | null;
  referenceManifestRef: string;
  baseManifestRef?: string;
  hashMemo?: WorkspaceHashMemo;
  signal?: AbortSignal;
  isolation?: NodeWorkerCommandIsolation;
}): Promise<string> {
  const priorManifestDigests = [
    ...new Set(
      [
        params.referenceManifestRef,
        ...(params.baseManifestRef ? [params.baseManifestRef] : []),
      ].map((ref) => ref.slice("sha256:".length)),
    ),
  ];
  const input =
    params.hashMemo === undefined ? undefined : serializeRemoteWorkspaceHashMemo(params.hashMemo);
  const stdout = (
    await runNodeWorkspaceManifestCapture({
      argv: [
        params.workspaceDir,
        params.baseCommit ?? "",
        params.mode,
        ...priorManifestDigests,
        ...(input === undefined ? [] : ["memo-v1"]),
      ],
      home: params.manifestHome,
      memo: input,
      maxHashMemoBytes: MAX_WORKSPACE_HASH_MEMO_BYTES,
      isolation: params.isolation,
      signal: AbortSignal.any([
        ...(params.signal ? [params.signal] : []),
        AbortSignal.timeout(
          resolveTimeoutMs(
            "node-host.node-worker-workspace-commands.transfer",
            TRANSFER_TIMEOUT_MS,
          ),
        ),
      ]),
    })
  ).trim();
  if (params.hashMemo === undefined) {
    return stdout;
  }
  const envelope = parseRemoteWorkspaceManifestEnvelope(stdout);
  replaceWorkerWorkspaceHashMemoEntries(params.hashMemo, envelope.memo);
  return envelope.manifestRef;
}

export function projectWorkspaceOperationResult(
  workspaceDir: string,
  stdout: string,
  argv?: readonly string[],
): NodeWorkerWorkspaceExecResult {
  return projectNodeWorkerWorkspaceExecResult(
    workspaceDir,
    {
      stdout,
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      termination: "exit",
    },
    argv,
  );
}

export async function executeNodeWorkerWorkspaceCommand(params: {
  input: NodeWorkerWorkspaceExecInput;
  containerIsolation: boolean;
  workspaceDir: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  isolation?: NodeWorkerCommandIsolation;
  signal?: AbortSignal;
  timeoutMs: number;
  assertCurrent: () => void;
  retainWorkspace: () => () => void;
  processes: NodeWorkerWorkspaceProcesses;
  quiescence: NodeWorkerWorkspaceQuiescence;
}): Promise<NodeWorkerWorkspaceExecResult> {
  const { input, workspaceDir, homeDir, env, isolation, signal, timeoutMs } = params;
  const trustedGitRefresh =
    input.argv.length === 3 &&
    input.argv[0] === "node" &&
    input.argv[1] === "-e" &&
    input.argv[2] === AUTHENTICATED_REF_REFRESH_JS;
  const inspection = parseNodeWorkerGitInspectionCommand(input.argv);
  if (
    inspection &&
    (inspection.root !== workspaceDir || input.process || input.input !== undefined)
  ) {
    throw new Error("INVALID_REQUEST: workspace Git inspection does not match its owner");
  }
  const trustedArgv = trustedGitRefresh
    ? ["node", "-e", AUTHENTICATED_REF_REFRESH_IMPLEMENTATION_JS]
    : inspection
      ? workerGitInspectionArgv(inspection.root, inspection.baseCommit, inspection.operation)
      : undefined;
  const internal = params.containerIsolation || trustedArgv !== undefined;
  const commandEnv = internal
    ? workspaceInternalCommandEnv(homeDir, env)
    : workspaceCommandEnv(homeDir, env);
  if (input.quiescence) {
    if (input.argv[1] !== workspaceDir) {
      throw new Error("INVALID_REQUEST: workspace quiescence root does not match its owner");
    }
    const stdout = await params.quiescence.execute(
      { input, workspaceDir, env: commandEnv, retainWorkspace: params.retainWorkspace },
      signal,
    );
    return projectWorkspaceOperationResult(workspaceDir, stdout);
  }
  assertWorkspaceArgv(workspaceDir, input.argv);
  if (
    !input.process &&
    input.argv.length === 3 &&
    input.argv[0] === "node" &&
    input.argv[1] === "-e" &&
    input.argv[2] === BIND_PREPARED_REPOSITORY_JS &&
    input.input !== undefined
  ) {
    const bindingInput = input.input;
    const binding: unknown = JSON.parse(bindingInput);
    const gitTimeoutMs =
      binding && typeof binding === "object" && "gitTimeoutMs" in binding
        ? binding.gitTimeoutMs
        : 30_000;
    if (
      typeof gitTimeoutMs !== "number" ||
      !Number.isSafeInteger(gitTimeoutMs) ||
      gitTimeoutMs < 1 ||
      gitTimeoutMs > 2_147_000_000
    ) {
      throw new Error("Invalid repository binding timeout");
    }
    return await params.processes.executeNative(params, async (nativeSignal) => {
      const bindingSignal = AbortSignal.any([nativeSignal, AbortSignal.timeout(timeoutMs)]);
      const bindingEnv = { ...commandEnv };
      for (const key of Object.keys(bindingEnv)) {
        if (/^(GIT_|GH_TOKEN$|GITHUB_TOKEN$)/iu.test(key)) {
          delete bindingEnv[key];
        }
      }
      const nil = process.platform === "win32" ? "NUL" : "/dev/null";
      Object.assign(bindingEnv, gitMaintenanceEnvironment(), {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: nil,
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
      });
      try {
        await withNodeWorkerFilesystemCommands(
          { isolation, workspaceDir, homeDir, env: bindingEnv, signal: bindingSignal },
          () =>
            runPreparedRepositoryBinding(
              bindingInput,
              workspaceDir,
              realpathSync,
              async (args, allowAbsent) => {
                const result = await executeGitCommandBuffered(
                  workspaceDir,
                  ["-c", "core.hooksPath=" + nil, "-c", "core.fsmonitor=false", ...args],
                  {
                    baseEnv: bindingEnv,
                    signal: bindingSignal,
                    timeoutMs: Math.min(gitTimeoutMs, timeoutMs),
                    maxOutputBytes: 262_144,
                    beforeRun: params.assertCurrent,
                  },
                );
                if (
                  result.error &&
                  (hasCommandProcessCleanupError(result.error) ||
                    readCommandProcessFailure(result.error)?.cleanup === "uncertain")
                ) {
                  throw result.error;
                }
                if (allowAbsent && result.termination === "exit" && result.code === 1) {
                  return undefined;
                }
                if (result.termination !== "exit" || result.code !== 0 || result.error) {
                  throw new Error("Prepared repository Git verification failed");
                }
                return result.stdout.toString("utf8").trim();
              },
            ),
        );
        return projectWorkspaceOperationResult(workspaceDir, "", input.argv);
      } catch (error) {
        if (
          hasCommandProcessCleanupError(error) ||
          readCommandProcessFailure(error)?.cleanup === "uncertain"
        ) {
          throw error;
        }
        bindingSignal.throwIfAborted();
        return projectNodeWorkerWorkspaceExecResult(workspaceDir, {
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          code: 1,
          signal: null,
          killed: false,
          termination: "exit",
        });
      }
    });
  }
  const capture = input.process
    ? undefined
    : nodeWorkspaceManifestCapture(input.argv, workspaceDir);
  if (capture) {
    const stdout = await runNodeWorkspaceManifestCapture({
      ...capture,
      home: homeDir,
      memo: input.input,
      env,
      isolation,
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]),
    });
    return projectWorkspaceOperationResult(workspaceDir, stdout, input.argv);
  }
  const command = internal
    ? workspaceInternalCommand(trustedArgv ?? input.argv, commandEnv)
    : undefined;
  const output = await params.processes.execute({
    input: command ? { ...input, argv: command.argv } : input,
    ...(trustedArgv ? { temporaryHome: true as const } : {}),
    assertCurrent: params.assertCurrent,
    workspaceDir,
    env: command?.env ?? commandEnv,
    homeDir,
    isolation,
    signal,
    timeoutMs,
    retainWorkspace: params.retainWorkspace,
  });
  return input.process ? output : projectNodeWorkerWorkspaceExecResult(workspaceDir, output);
}
