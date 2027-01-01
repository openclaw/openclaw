import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import {
  asPositiveFiniteNumber,
  resolveIntegerOption,
  resolveOptionalIntegerOption,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatChildRuntimeSpawnWarning } from "../../infra/child-runtime-viability.js";
import { materializeErrorStack } from "../../infra/error-graph-internal.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { watchHostExecMemory } from "../child-memory.js";
import * as execCgroup from "../linux-exec-cgroup.js";
import { setProcessTimeout } from "../process-deadline.js";
import { beginProcessExecution } from "../process-execution-witness.js";
import { createChildAdapter } from "./adapters/child.js";
import { createPtyAdapter } from "./adapters/pty.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS, isTimeoutReason } from "./cancellation-policy.js";
import { loadSupervisorLogRuntime, stopReleasedProcesses } from "./released-processes.js";
import {
  appendSupervisorCapturedOutput,
  DEFAULT_MAX_CAPTURED_OUTPUT_CHARS,
} from "./supervisor-captured-output.js";
import { createExecRootCompletion } from "./supervisor-completion.js";
import {
  recordScopeCleanupFailure,
  releaseRuns,
  releasesOnRootExit,
  requiresProcessTree,
} from "./supervisor-scope-policy.js";
import type {
  ManagedRun,
  OwnedRun,
  ProcessExtinctionResult,
  ProcessSupervisor,
  ProcessScopeCleanupPolicy,
  RunExit,
  ScopeCleanupOwner,
  SpawnInput,
  SpawnProcessAdapter,
  StartingScope,
  TerminationReason,
} from "./types.js";

export function createProcessSupervisor(): ProcessSupervisor & {
  shutdown: () => Promise<void>;
} {
  const ownedRuns = new Set<OwnedRun>();
  const scopeCleanupOwners = new Map<string, Set<ScopeCleanupOwner>>();
  const startingScopes = new Map<string, StartingScope>();
  let shutdownPromise: Promise<void> | null = null;
  let cleanupFailure: { error: unknown } | undefined;
  let staleRuntimeReported = false;

  const cancel = (runId: string, reason: TerminationReason = "manual-cancel") => {
    for (const current of ownedRuns) {
      if (current.runId === runId) {
        current.cancel(reason);
      }
    }
  };

  const release: ProcessSupervisor["release"] = (runId) => releaseRuns(ownedRuns, runId);

  const cancelActiveScope = (scopeKey: string, reason: TerminationReason) => {
    for (const current of ownedRuns) {
      if (current.waitForExtinction && current.scopeKey === scopeKey) {
        current.cancel(reason);
      }
    }
  };

  const cancelScope = (scopeKey: string, reason: TerminationReason = "manual-cancel") => {
    if (!scopeKey.trim()) {
      return;
    }
    for (const current of ownedRuns) {
      if (current.scopeKey === scopeKey) {
        current.cancel(reason);
      }
    }
  };

  const waitForRuns = async (
    scopeKey: string | null,
    ignoreStartupFailures = false,
  ): Promise<void> => {
    let firstFailure: PromiseRejectedResult | undefined;
    const observed = new Set<OwnedRun>();
    while (true) {
      const selected = Array.from(ownedRuns).filter(
        (current) => !observed.has(current) && (scopeKey === null || current.scopeKey === scopeKey),
      );
      const starts = selected.flatMap((current) => (current.pending ? [current.pending] : []));
      const owned = selected.flatMap((current) => {
        if (!current.waitForExtinction) {
          return [];
        }
        observed.add(current);
        return [current.waitForExtinction()];
      });
      if (starts.length === 0 && owned.length === 0) {
        if (firstFailure) {
          throw firstFailure.reason;
        }
        return;
      }
      const results = await Promise.allSettled([...owned, ...starts]);
      firstFailure ??= results
        .slice(0, ignoreStartupFailures ? owned.length : undefined)
        .find((result): result is PromiseRejectedResult => result.status === "rejected");
    }
  };
  const acquireScopeCleanup = (
    scopeKey: string,
    options: { processTree: ProcessScopeCleanupPolicy },
  ): (() => Promise<void>) => {
    const cleanupOwner: ScopeCleanupOwner = { processTree: options.processTree };
    const owners = scopeCleanupOwners.get(scopeKey) ?? new Set<ScopeCleanupOwner>();
    owners.add(cleanupOwner);
    scopeCleanupOwners.set(scopeKey, owners);
    let closing: Promise<void> | undefined;
    return () =>
      (closing ??= (async () => {
        try {
          cancelScope(scopeKey);
          await waitForRuns(scopeKey);
        } catch (error) {
          materializeErrorStack(error);
          cleanupOwner.failure ??= { error };
        } finally {
          owners.delete(cleanupOwner);
          if (owners.size === 0) {
            scopeCleanupOwners.delete(scopeKey);
          }
        }
        if (cleanupOwner.failure) {
          throw cleanupOwner.failure.error;
        }
      })());
  };

  const startRun = async (input: SpawnInput, owner: OwnedRun): Promise<ManagedRun> => {
    const external = input.cleanupOwnership === "external";
    const hostExec = execCgroup.usesAgentExecHostMemoryBudget(input);
    const treeCleanupOwners = owner.cleanupOwners.filter((scope) =>
      requiresProcessTree(scope, external),
    );
    const requireProcessTree = treeCleanupOwners.length > 0;
    const releaseOnRootExit = releasesOnRootExit(input, owner.cleanupOwners, external);
    if (!owner.terminationReason) {
      input.assertCurrent?.();
      input.beforeSpawn?.();
      if (input.mode === "pty" && requireProcessTree) {
        throw new Error("PTY is unavailable when execution requires process-tree cleanup");
      }
    }
    const { runId, scopeKey } = owner;
    const startedAtMs = Date.now();

    let pendingLaunch: (() => boolean) | undefined;
    let targetAdmitted = false;
    let inputSubmitted = false;
    const targetLaunch = () =>
      targetAdmitted ? "admitted" : pendingLaunch?.() ? "unconfirmed" : "not-started";
    const settleConstructionResult = (
      reason: TerminationReason,
      cleanup?: Promise<ProcessExtinctionResult>,
      output?: { stdout: string; stderr: string; lastOutputAtMs: number },
    ): ManagedRun => {
      input.onTargetLaunch?.(targetLaunch());
      const exit: RunExit = {
        reason,
        exitCode: null,
        exitSignal: null,
        durationMs: Date.now() - startedAtMs,
        stdout: output?.stdout ?? "",
        stderr: output?.stderr ?? "",
        timedOut: isTimeoutReason(reason),
        noOutputTimedOut: reason === "no-output-timeout",
      };
      return {
        runId,
        startedAtMs,
        activity: Object.freeze({
          resultSettled: true,
          lastOutputAtMs: output?.lastOutputAtMs ?? startedAtMs,
        }),
        wait: async () => exit,
        ...(cleanup && { waitForExtinction: () => cleanup }),
        cancel: () => undefined,
      };
    };
    if (owner.terminationReason) {
      return settleConstructionResult(owner.terminationReason);
    }

    if ((input.mode === "child" || input.mode === "pty") && input.argv.length === 0) {
      throw new Error("spawn argv cannot be empty");
    }
    const resolvedArgs = input.mode === "child" ? input.resolveArgs?.() : undefined;
    const argv =
      input.mode === "anchored-shell" || input.mode === "adapter"
        ? []
        : resolvedArgs
          ? [...input.argv, ...resolvedArgs]
          : input.argv;
    if (
      argv.some((argument) => argument.includes("\0")) ||
      (input.mode === "child" && input.argv0?.includes("\0")) ||
      (input.mode === "anchored-shell" && input.command.includes("\0"))
    ) {
      throw new Error(
        "Execution command and arguments must not contain NUL bytes. Remove them and retry.",
      );
    }
    if (owner.terminationReason) {
      return settleConstructionResult(owner.terminationReason);
    }
    if (input.prepareSpawn) {
      await input.prepareSpawn();
    }
    if (hostExec && !owner.terminationReason) {
      await execCgroup.applyAgentExecMemoryBudget();
    }
    if (owner.terminationReason) {
      return settleConstructionResult(owner.terminationReason);
    }
    input.assertCurrent?.();
    input.beforeSpawn?.();

    if (input.replaceExistingScope && scopeKey) {
      cancelActiveScope(scopeKey, "manual-cancel");
    }

    let forcedReason: TerminationReason | null = owner.terminationReason ?? null;
    let resultSettled = false;
    let lastOutputAtMs = startedAtMs;
    let cleanupSettled = false;
    const outputCompletion = createDeferredCore();
    let outputError: Error | undefined;
    const captured = { stdout: "", stderr: "" };
    let outputDetached = false;
    const detachOutput = () => {
      outputDetached = true;
    };
    let forceKillTimer: NodeJS.Timeout | null = null;
    let stopMemoryWatch: (() => void) | undefined;
    let cancelRequested = false;
    const captureOutput = input.captureOutput !== false;
    const maxCapturedOutputChars = resolveIntegerOption(
      asPositiveFiniteNumber(input.maxCapturedOutputChars),
      DEFAULT_MAX_CAPTURED_OUTPUT_CHARS,
      { min: 256 },
    );

    let cancelAdapter: ((reason: TerminationReason) => void) | null = null;
    const constructionAbort = new AbortController();
    const constructionCancelled = createDeferredCore<TerminationReason>();

    const requestCancel = (reason: TerminationReason) => {
      if (!forcedReason && !resultSettled) {
        forcedReason = reason;
      }
      input.onCancel?.(reason);
      cancelAdapter?.(reason);
      if (!cancelAdapter) {
        constructionCancelled.resolve(forcedReason ?? reason);
        constructionAbort.abort();
      }
    };
    owner.cancel = requestCancel;

    const createDeadline = (reason: "overall-timeout" | "no-output-timeout", value?: number) => {
      const durationMs = resolveOptionalIntegerOption(asPositiveFiniteNumber(value), { min: 1 });
      let deadlineMs: number | null = null;
      let timer: ReturnType<typeof setProcessTimeout> | undefined;
      let cleared = false;
      const schedule = (remainingMs: number, deadline: number) => {
        const cappedIntervalMs = resolveTimerTimeoutMs(remainingMs, 1);
        timer = setProcessTimeout(() => {
          if (resultSettled) {
            return;
          }
          const remaining = Math.min(remainingMs - cappedIntervalMs, deadline - performance.now());
          if (remaining <= 0) {
            requestCancel(reason);
          } else {
            schedule(remaining, deadline);
          }
        }, cappedIntervalMs);
      };
      return {
        get deadlineMs() {
          return deadlineMs;
        },
        reset: () => {
          if (!durationMs || cleared) {
            return;
          }
          timer?.clear();
          deadlineMs = performance.now() + durationMs;
          schedule(durationMs, deadlineMs);
        },
        clear: () => {
          cleared = true;
          timer?.clear();
        },
      };
    };
    const overallDeadline = createDeadline("overall-timeout", input.timeoutMs);
    const outputDeadline = createDeadline("no-output-timeout", input.noOutputTimeoutMs);
    const clearDeadlines = () => {
      overallDeadline.clear();
      outputDeadline.clear();
    };
    const rootCompletion = createExecRootCompletion(
      input,
      () => forcedReason !== null,
      clearDeadlines,
    );
    const touchOutput = () => {
      rootCompletion.onOutput();
      lastOutputAtMs = Date.now();
      outputDeadline.reset();
    };
    const settleResult = (adapter?: SpawnProcessAdapter) => {
      resultSettled = true;
      outputCompletion.resolve();
      clearDeadlines();
      detachOutput();
      if (cleanupSettled) {
        adapter?.dispose();
      }
    };

    try {
      const cleanup = createDeferredCore<ProcessExtinctionResult>();
      owner.waitForExtinction = () => cleanup.promise;
      void cleanup.promise.catch(() => undefined);
      let constructionCleanup: Promise<ProcessExtinctionResult> | undefined;
      let ownedAdapter: SpawnProcessAdapter | undefined;
      overallDeadline.reset();
      outputDeadline.reset();
      const construction = {
        ...(input.onTargetLaunch && {
          onTargetAdmitted: () => {
            targetAdmitted = true;
          },
        }),
        ...((input.onTargetLaunch || (input.mode === "child" && input.onInputSubmitted)) && {
          onPendingLaunch: (mayHaveStarted: () => boolean) => {
            pendingLaunch = mayHaveStarted;
          },
        }),
        executionIntent: input.executionIntent,
        executionScopeKey: input.executionScopeKey ?? scopeKey,
        assertCurrent: input.assertCurrent,
        ...(input.mode === "child" ? { prepareTargetSpawn: input.prepareTargetSpawn } : {}),
        beforeSpawn: input.beforeSpawn,
        initiateSpawn: input.initiateSpawn,
        cwd: input.cwd,
        env: input.env,
        abortSignal: constructionAbort.signal,
        onSpawnCleanup: (promise: Promise<ProcessExtinctionResult>) => {
          constructionCleanup = promise;
          void promise.catch(() => undefined);
        },
      };
      const startupPromise =
        input.mode === "adapter"
          ? input
              .start(constructionAbort.signal)
              .then((adapter) => ({ adapter, ready: Promise.resolve() }))
          : input.mode === "pty"
            ? createPtyAdapter({
                ...construction,
                shell: expectDefined(argv[0], "spawn executable"),
                args: argv.slice(1),
              }).then((adapter) => ({ adapter, ready: Promise.resolve() }))
            : input.mode === "anchored-shell"
              ? createChildAdapter({
                  ...construction,
                  anchoredShellCommand: input.command,
                })
              : createChildAdapter({
                  ...construction,
                  ownProcessTree: (requireProcessTree || hostExec) && !external ? true : undefined,
                  ...(releaseOnRootExit ? { releaseOnRootExit: true as const } : {}),
                  retainNativeCustody:
                    requireProcessTree && !releaseOnRootExit && !external ? true : undefined,
                  argv,
                  argv0: input.argv0,
                  exactEnv: input.exactEnv,
                  sandboxTransport:
                    external && input.executionIntent === "agent-tool" ? true : undefined,
                  windowsVerbatimArguments: input.windowsVerbatimArguments,
                  input: input.input,
                  prepareInput: input.prepareInput,
                  ...(input.onInputSubmitted && {
                    onInputSubmitted: () => {
                      inputSubmitted = true;
                      if (!resultSettled) {
                        input.onInputSubmitted?.();
                      }
                    },
                  }),
                  stdinMode: input.stdinMode,
                  secretInput: input.secretInput,
                });
      const nativeExtinctionPromise = startupPromise
        .then(
          async ({ adapter: started, ready }) => {
            ownedAdapter = started;
            started.onError?.((error, source) => {
              if (source === "stdout" || source === "stderr") {
                outputError ??= error;
                recordScopeCleanupFailure(owner.cleanupOwners, error);
              }
            });
            if (constructionAbort.signal.aborted) {
              started.kill("SIGKILL");
              void started.wait().catch(() => undefined);
            }
            await Promise.allSettled([ready]);
            const nativeCleanup = started.waitForExtinction?.() ?? constructionCleanup;
            if (nativeCleanup) {
              return await nativeCleanup;
            }
            await started.wait();
          },
          async () => {
            return await constructionCleanup;
          },
        )
        .finally(() => {
          cleanupSettled = true;
          stopMemoryWatch?.();
          clearTimeout(forceKillTimer ?? undefined);
          forceKillTimer = null;
          if (resultSettled) {
            ownedAdapter?.dispose();
          }
        })
        .then((outcome) => {
          if (hostExec) {
            void execCgroup.releaseAgentExecCgroupScope(input.executionScopeKey ?? scopeKey);
          }
          return outcome;
        });
      const extinctionPromise = Promise.all([
        nativeExtinctionPromise,
        outputCompletion.promise,
      ]).then(([outcome]) => {
        if (outputError) {
          throw outputError;
        }
        return outcome;
      });
      void extinctionPromise.then(
        (outcome) => {
          if (requireProcessTree && outcome && outcome.status === "uncertain") {
            recordScopeCleanupFailure(
              treeCleanupOwners,
              Object.assign(
                new Error(`Process-tree cleanup is uncertain: ${outcome.reason}`, {
                  cause: outcome,
                }),
                { reason: outcome.reason },
              ),
            );
          } else if (ownedAdapter && (external || !ownedAdapter.waitForExtinction)) {
            recordScopeCleanupFailure(
              treeCleanupOwners,
              new Error("process cleanup cannot confirm owned execution-tree settlement"),
            );
          }
          delete owner.waitForExtinction;
          if (!owner.pending) {
            ownedRuns.delete(owner);
          }
          cleanup.resolve(outcome);
        },
        (error: unknown) => {
          recordScopeCleanupFailure(owner.cleanupOwners, error);
          cleanupFailure ??= { error };
          delete owner.waitForExtinction;
          if (!owner.pending) {
            ownedRuns.delete(owner);
          }
          cleanup.reject(error);
        },
      );
      const settleAbortedConstruction = (reason: TerminationReason) => {
        settleResult(ownedAdapter);
        if (input.mode === "child" && !input.input && !inputSubmitted && pendingLaunch?.()) {
          input.onInputSubmitted?.();
        }
        return settleConstructionResult(reason, cleanup.promise, { ...captured, lastOutputAtMs });
      };
      const startup = await Promise.race([startupPromise, constructionCancelled.promise]);
      if (typeof startup === "string") {
        return settleAbortedConstruction(startup);
      }
      const adapter = startup.adapter;

      const withOutputFence =
        <Chunk>(deliver?: (chunk: Chunk) => void, recordsOutput = true) =>
        (chunk: Chunk) => {
          if (outputDetached) {
            return;
          }
          if (recordsOutput) {
            touchOutput();
          }
          deliver?.(chunk);
        };
      const rawInput = input.mode === "child" ? input : undefined;
      for (const [stream, subscribe, onText, onRaw] of [
        ["stdout", adapter.onStdout, input.onStdout, rawInput?.onStdoutRaw],
        ["stderr", adapter.onStderr, input.onStderr, rawInput?.onStderrRaw],
      ] as const) {
        subscribe(
          withOutputFence((chunk: string) => {
            if (captureOutput) {
              captured[stream] = appendSupervisorCapturedOutput(
                captured[stream],
                chunk,
                stream,
                maxCapturedOutputChars,
              );
            }
            onText?.(chunk);
          }, !adapter.supportsRawOutput),
          withOutputFence(onRaw),
        );
      }

      let cancelled: TerminationReason | void;
      try {
        cancelled = await Promise.race([startup.ready, constructionCancelled.promise]);
      } catch (error) {
        settleResult(adapter);
        throw error;
      }
      if (cancelled) {
        return settleAbortedConstruction(cancelled);
      }

      cancelAdapter = (reason: TerminationReason) => {
        if (
          cleanupSettled ||
          (cancelRequested &&
            reason !== "memory-limit" &&
            (requireProcessTree || !(resultSettled && forceKillTimer)))
        ) {
          return;
        }
        cancelRequested = true;
        if (resultSettled && !requireProcessTree) {
          if (forceKillTimer) {
            clearTimeout(forceKillTimer);
            forceKillTimer = null;
          }
          adapter.kill("SIGKILL");
          return;
        }
        if (
          reason === "memory-limit" ||
          (process.platform === "win32" && isTimeoutReason(reason))
        ) {
          adapter.kill("SIGKILL");
          return;
        }
        adapter.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          if (!cleanupSettled) {
            adapter.kill("SIGKILL");
          }
        }, GRACEFUL_CANCEL_TIMEOUT_MS);
        forceKillTimer.unref?.();
      };

      const memoryRootPid = adapter.memoryRootPid ?? adapter.pid;
      if (hostExec && !cleanupSettled && memoryRootPid) {
        stopMemoryWatch = watchHostExecMemory({
          pid: memoryRootPid,
          onLimit: () => requestCancel("memory-limit"),
          onDiagnostic: withOutputFence((chunk: string) => {
            if (captureOutput) {
              captured.stderr = appendSupervisorCapturedOutput(
                captured.stderr,
                chunk,
                "stderr",
                maxCapturedOutputChars,
              );
            }
            input.onStderr?.(chunk);
          }, false),
        });
      }

      const waitPromise = (async (): Promise<RunExit> => {
        const result = await rootCompletion.wait(adapter);
        const terminalReason = forcedReason;
        settleResult(adapter);

        const reason: TerminationReason =
          terminalReason ?? (result.signal != null ? ("signal" as const) : ("exit" as const));
        return {
          reason,
          exitCode: result.code,
          exitSignal: result.signal,
          oomScoreWrapperSelected: adapter.oomScoreWrapperSelected === true,
          durationMs: Date.now() - startedAtMs,
          ...captured,
          timedOut: isTimeoutReason(reason),
          noOutputTimedOut: terminalReason === "no-output-timeout",
        };
      })().finally(() => {
        if (!resultSettled) {
          settleResult(adapter);
        }
      });
      void waitPromise.catch(() => undefined);

      const adapterRelease = adapter.release;
      if (adapterRelease) {
        owner.release = async () => {
          const survivors = cleanupSettled || resultSettled ? undefined : await adapterRelease();
          if (survivors && !resultSettled) {
            settleResult(adapter);
          }
          return survivors;
        };
      }

      const managedRun: ManagedRun = {
        activity: Object.freeze({
          get deadlineAtMs() {
            return overallDeadline.deadlineMs === null
              ? undefined
              : Date.now() + overallDeadline.deadlineMs - performance.now();
          },
          get resultSettled() {
            return resultSettled;
          },
          get lastOutputAtMs() {
            return lastOutputAtMs;
          },
          escalateCancellation() {
            if (external || !forceKillTimer || cleanupSettled) {
              return false;
            }
            adapter.kill("SIGKILL");
            clearTimeout(forceKillTimer);
            forceKillTimer = null;
            return true;
          },
        }),
        runId,
        pid: adapter.pid,
        startedAtMs,
        stdin: adapter.stdin,
        wait: () => waitPromise,
        waitForExtinction: () => cleanup.promise,
        cancel: (reason = "manual-cancel") => {
          requestCancel(reason);
        },
        ...(adapterRelease ? { releasesOnRootExit: true as const } : {}),
        detachOutput,
      };

      if (forcedReason) {
        managedRun.cancel(forcedReason);
      }
      input.onTargetLaunch?.("admitted");
      return managedRun;
    } catch (err) {
      if (input.onTargetLaunch) {
        const status = targetLaunch();
        if (status !== "not-started") {
          input.onTargetLaunch(status);
        }
      }
      settleResult();
      const runtimeWarning = await formatChildRuntimeSpawnWarning(err);
      if (runtimeWarning && err instanceof Error) {
        err.message = runtimeWarning;
      }
      if (!runtimeWarning || !staleRuntimeReported) {
        staleRuntimeReported ||= runtimeWarning !== undefined;
        const { warnProcessSupervisorFailure } = await loadSupervisorLogRuntime();
        warnProcessSupervisorFailure(`spawn failed: runId=${runId} reason=${String(err)}`);
      }
      throw err;
    }
  };

  const spawn = (input: SpawnInput): Promise<ManagedRun> => {
    if (shutdownPromise) {
      return Promise.reject(new Error("process supervisor is shut down"));
    }
    const scopeKey = normalizeOptionalString(input.scopeKey);
    const runId = normalizeOptionalString(input.runId) ?? crypto.randomUUID();
    const owner: OwnedRun = {
      runId,
      scopeKey,
      cancel: (reason) => {
        owner.terminationReason ??= reason;
        input.onCancel?.(reason);
      },
      cleanupOwners: scopeKey ? [...(scopeCleanupOwners.get(scopeKey) ?? [])] : [],
    };
    const finishExecution = beginProcessExecution();
    ownedRuns.add(owner);

    const starting = scopeKey
      ? (startingScopes.get(scopeKey) ?? { runs: new Set<Promise<ManagedRun>>() })
      : undefined;
    if (scopeKey && starting) {
      startingScopes.set(scopeKey, starting);
    }

    const previous = starting
      ? input.replaceExistingScope
        ? Array.from(starting.runs)
        : starting.replacement
          ? [starting.replacement]
          : []
      : [];
    const pending =
      previous.length > 0
        ? Promise.allSettled(previous).then(() => startRun(input, owner))
        : startRun(input, owner);
    owner.pending = pending;
    const executionSettled = pending.then(async (run) => {
      if (!run.waitForExtinction || input.cleanupOwnership === "external") {
        return false;
      }
      const outcome = await run.waitForExtinction();
      return !outcome || outcome.status === "confirmed";
    });
    void executionSettled.then(finishExecution, () => finishExecution(false));
    starting?.runs.add(pending);
    if (starting && input.replaceExistingScope) {
      starting.replacement = pending;
    }

    const clearPendingStart = () => {
      delete owner.pending;
      if (!owner.waitForExtinction) {
        ownedRuns.delete(owner);
      }
      starting?.runs.delete(pending);
      if (starting?.replacement === pending) {
        delete starting.replacement;
      }
      if (scopeKey && starting?.runs.size === 0 && startingScopes.get(scopeKey) === starting) {
        startingScopes.delete(scopeKey);
      }
    };
    void pending.then(clearPendingStart, clearPendingStart);
    return pending;
  };

  const shutdown = (): Promise<void> =>
    (shutdownPromise ??= Promise.resolve().then(async () => {
      for (const owner of ownedRuns) {
        owner.cancel("manual-cancel");
      }
      await waitForRuns(null, true);
      await stopReleasedProcesses();
      if (cleanupFailure) {
        const { warnProcessSupervisorFailure } = await loadSupervisorLogRuntime();
        warnProcessSupervisorFailure(`Earlier cleanup failed: ${String(cleanupFailure.error)}`);
      }
    }));

  return {
    acquireScopeCleanup,
    spawn,
    cancel,
    cancelScope,
    release,
    shutdown,
  };
}
