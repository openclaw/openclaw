import type { WindowsJobExtinction } from "../../../scripts/lib/managed-windows-job.mts";
import type { ProcessExecutionIntent } from "../linux-exec-cgroup.js";
import type { SpawnInitiation } from "../spawn-initiation.js";

export type ReleasedProcess = { pid: number; command?: string };

export type ProcessRelease = { status: "released"; survivors: ReleasedProcess[] };

export type ProcessExtinctionResult = void | WindowsJobExtinction | ProcessRelease;

export type TerminationReason =
  | "manual-cancel"
  | "overall-timeout"
  | "no-output-timeout"
  | "memory-limit"
  | "spawn-error"
  | "signal"
  | "exit";

export type ProcessRunActivity = {
  readonly deadlineAtMs?: number;
  readonly resultSettled: boolean;
  readonly lastOutputAtMs: number;
  readonly escalateCancellation?: () => boolean;
};

export type RunExit = {
  reason: TerminationReason;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | number | null;
  oomScoreWrapperSelected?: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  noOutputTimedOut: boolean;
};

export type ManagedRun = {
  readonly activity: ProcessRunActivity;
  runId: string;
  pid?: number;
  startedAtMs: number;
  stdin?: ManagedRunStdin;
  wait: () => Promise<RunExit>;
  waitForExtinction?: () => Promise<ProcessExtinctionResult>;
  cancel: (reason?: TerminationReason) => void;
  releasesOnRootExit?: true;
  detachOutput?: () => void;
};

export type ManagedRunStdin = {
  readonly terminalName?: string;
  write: (data: string | Buffer, cb?: (err?: Error | null) => void) => void;
  end: () => void;
  destroy?: () => void;
  destroyed?: boolean;
  writable?: boolean;
  writableEnded?: boolean;
  writableFinished?: boolean;
};

export type SpawnSecretInput = {
  fd: number;
  createData: () => Buffer;
};

export type TargetLaunch = "not-started" | "unconfirmed" | "admitted";

export type ProcessAdapterConstruction = {
  onTargetAdmitted?: () => void;
  onPendingLaunch?: (mayHaveStarted: () => boolean) => void;
  sandboxTransport?: true;
  executionIntent?: ProcessExecutionIntent;
  executionScopeKey?: string;
  assertCurrent?: () => void;
  initiateSpawn?: SpawnInitiation;
  beforeSpawn?: () => void;
  abortSignal?: AbortSignal;
  onSpawnCleanup?: (cleanup: Promise<ProcessExtinctionResult>) => void;
};

export type AwaitedStdoutConsumer = {
  consumeStdout: (listener: (chunk: string) => void | Promise<void>) => Promise<void>;
};

export type ProcessCleanupResult = {
  readonly reason: "forced-relay-exit";
  readonly signalRequested: "SIGKILL";
  readonly signalError?: Error;
  readonly exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
  readonly durationMs: number;
  readonly escalationAfterMs: number;
};

export type SpawnProcessAdapter<WaitSignal = NodeJS.Signals | number | null> = {
  pid?: number;
  memoryRootPid?: number;
  stdin?: ManagedRunStdin;
  oomScoreWrapperSelected?: boolean;
  supportsRawOutput: boolean;
  onStdout: (listener: (chunk: string) => void, onRaw?: (chunk: Buffer) => void) => void;
  onStderr: (listener: (chunk: string) => void, onRaw?: (chunk: Buffer) => void) => void;
  onExit?: (listener: (code: number | null, signal: WaitSignal) => void) => void;
  onError?: (
    listener: (error: Error, source: "process" | "stdin" | "stdout" | "stderr") => void,
  ) => void;
  wait: () => Promise<{ code: number | null; signal: WaitSignal }>;
  waitForExtinction?: () => Promise<ProcessExtinctionResult>;
  release?: () => Promise<ReleasedProcess[] | undefined>;
  readonly cleanupResult?: ProcessCleanupResult;
  kill: (signal?: NodeJS.Signals) => void;
  dispose: () => void;
};

export type ProcessAdapterStartup<Adapter extends SpawnProcessAdapter> = {
  adapter: Adapter;
  ready: Promise<void>;
};

type SpawnBaseInput = {
  onTargetLaunch?: (status: TargetLaunch) => void;
  workerMemoryBoundary?: "sandbox";
  executionIntent?: ProcessExecutionIntent;
  executionScopeKey?: string;
  initiateSpawn?: SpawnInitiation;
  cleanupOwnership?: "external";
  assertCurrent?: () => void;
  prepareSpawn?: () => void | Promise<void>;
  beforeSpawn?: () => void;
  runId?: string;
  scopeKey?: string;
  replaceExistingScope?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  noOutputTimeoutMs?: number;
  captureOutput?: boolean;
  maxCapturedOutputChars?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onCancel?: (reason: TerminationReason) => void;
};

export type ChildStdinMode = "inherit" | "pipe-open" | "pipe-closed" | "overlapped";

export type SpawnInput =
  | (SpawnBaseInput & {
      mode: "child";
      argv: string[];
      resolveArgs?: () => string[];
      argv0?: string;
      exactEnv?: true;
      windowsVerbatimArguments?: boolean;
      input?: string | (() => Promise<string>);
      prepareInput?: () => void | Promise<void>;
      onInputSubmitted?: () => void;
      prepareTargetSpawn?: () => void | Promise<void>;
      stdinMode?: ChildStdinMode;
      secretInput?: SpawnSecretInput;
      releaseOnRootExit?: true;
      onStdoutRaw?: (chunk: Buffer) => void;
      onStderrRaw?: (chunk: Buffer) => void;
    })
  | (SpawnBaseInput & {
      mode: "pty";
      argv: string[];
    })
  | (SpawnBaseInput & {
      mode: "anchored-shell";
      command: string;
    })
  | (SpawnBaseInput & {
      mode: "adapter";
      start: (signal: AbortSignal) => Promise<SpawnProcessAdapter>;
    });

export type ProcessScopeCleanupPolicy = "required-all" | "owned-only" | "transport-only";

export interface ProcessSupervisor {
  acquireScopeCleanup(
    scopeKey: string,
    options: { processTree: ProcessScopeCleanupPolicy },
  ): () => Promise<void>;
  spawn(input: SpawnInput): Promise<ManagedRun>;
  cancel(runId: string, reason?: TerminationReason): void;
  cancelScope(scopeKey: string, reason?: TerminationReason): void;
  release(runId: string): Promise<ReleasedProcess[] | undefined>;
}

export type OwnedRun = {
  runId: string;
  scopeKey?: string;
  terminationReason?: TerminationReason;
  cancel: (reason: TerminationReason) => void;
  release?: () => Promise<ReleasedProcess[] | undefined>;
  pending?: Promise<ManagedRun>;
  waitForExtinction?: () => Promise<ProcessExtinctionResult>;
  cleanupOwners: ScopeCleanupOwner[];
};

export type ScopeCleanupOwner = {
  processTree: ProcessScopeCleanupPolicy;
  failure?: { error: unknown };
};

export type StartingScope = {
  runs: Set<Promise<ManagedRun>>;
  replacement?: Promise<ManagedRun>;
};
