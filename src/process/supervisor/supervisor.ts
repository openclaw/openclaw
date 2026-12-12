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
import { waitForExecRootCompletion } from "./supervisor-completion.js";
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

function isConfirmedExtinction(outcome: ProcessExtinctionResult): boolean {
  return !outcome || outcome.status === "confirmed";
}

function createRunResultWaiter(result: Promise<RunExit>): ManagedRun["wait"] {
  return () => result;
}

export function createProcessSupervisor(): ProcessSupervisor & {
  shutdown: () => Promise<void>;
} {
  // Retries share a run ID while an older command can still own descendants.
  // Keep each admission until its own cleanup completes.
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
        return [
          current.waitForStop
            ? current.waitForStop().then((outcome) => {
                if (outcome.status === "uncertain") {
                  throw new Error(outcome.reason);
                }
              })
            : current.waitForExtinction(),
        ];
      });
      if (starts.length === 0 && owned.length === 0) {
        if (firstFailure) {
          throw firstFailure.reason;
        }
        return;
      }
      // Startup can become active while the snapshot settles; recheck admissions
      // so shutdown cannot outrun an admitted command or retained descendants.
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
    // A queued replacement must still own authority before stopping the surviving run.
    if (!owner.terminationReason) {
      input.assertCurrent?.();
      input.beforeSpawn?.();
      // Native PTY has no tree-extinction owner. Reject before spawning so exec's
      // existing PTY-unavailable fallback can run once under the child anchor.
      if (input.mode === "pty" && requireProcessTree) {
        throw new Error("PTY is unavailable when execution requires process-tree cleanup");
      }
    }
    const { runId, scopeKey } = owner;
    const startedAtMs = Date.now();

    const settleConstructionResult = (
      reason: TerminationReason,
      cleanup?: Promise<ProcessExtinctionResult>,
      output?: { stdout: string; stderr: string; lastOutputAtMs: number },
    ): ManagedRun => {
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
        wait: createRunResultWaiter(Promise.resolve(exit)),
        ...(cleanup && { waitForExtinction: () => cleanup }),
        cancel: () => undefined,
      };
    };
    if (owner.terminationReason) {
      // A replacement can be cancelled behind its scope fence. Never launch
      // its command or terminate the surviving scope after that cancellation.
      return settleConstructionResult(owner.terminationReason);
    }

    // Finish fallible argument preparation before affecting a surviving scope or arming cancellation.
    if (input.mode !== "anchored-shell" && input.argv.length === 0) {
      throw new Error("spawn argv cannot be empty");
    }
    const resolvedArgs = input.mode === "child" ? input.resolveArgs?.() : undefined;
    const argv =
      input.mode === "anchored-shell"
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
      // Scope admission already waited for predecessor startups. Do not
      // cancel this replacement or later runs reserved behind its fence.
      cancelActiveScope(scopeKey, "manual-cancel");
    }

    let forcedReason: TerminationReason | null = owner.terminationReason ?? null;
    let resultSettled = false;
    let lastOutputAtMs = startedAtMs;
    let cleanupSettled = false;
    const outputCompletion = createDeferredCore();
    let outputError: Error | undefined;
    const captured = { stdout: "", stderr: "" };
    // Forced settlement (kill-wait fallback, Windows forced close) resolves the
    // result while inherited pipes stay open, and callers finalize their own
    // output state from that terminal result. One fence closes every output path
    // together: a late chunk reaches no listener, capture buffer, or output clock.
    let outputDetached = false;
    const detachOutput = () => {
      outputDetached = true;
    };
    let forceKillTimer: NodeJS.Timeout | null = null;
    let stopMemoryWatch: (() => void) | undefined;
    let cancelRequested = false;
    let callbacks: SpawnInput | undefined = input;
    const executionScopeKey = input.executionScopeKey ?? scopeKey;
    const captureOutput = input.captureOutput !== false;
    const maxCapturedOutputChars = resolveIntegerOption(
      asPositiveFiniteNumber(input.maxCapturedOutputChars),
      DEFAULT_MAX_CAPTURED_OUTPUT_CHARS,
      { min: 256 },
    );

    let cancelAdapter: ((reason: TerminationReason) => void) | null = null;
    const constructionAbort = new AbortController();
    const constructionAbortError = new Error("adapter construction aborted");
    const constructionAbortPromise = new Promise<never>((_, reject) => {
      const rejectConstruction = () => reject(constructionAbortError);
      constructionAbort.signal.addEventListener("abort", rejectConstruction, { once: true });
    });

    const requestCancel = (reason: TerminationReason) => {
      if (!forcedReason && !resultSettled) {
        forcedReason = reason;
      }
      callbacks?.onCancel?.(reason);
      cancelAdapter?.(reason);
      // Any cancel must abort construction: the relay may already be spawned
      // and waiting for ready, and a later deadline must not replace this reason.
      if (!cancelAdapter) {
        constructionAbort.abort();
      }
    };
    owner.cancel = requestCancel;

    const createDeadline = (reason: "overall-timeout" | "no-output-timeout", value?: number) => {
      const durationMs = resolveOptionalIntegerOption(asPositiveFiniteNumber(value), { min: 1 });
      let deadlineMs: number | null = null;
      let timer: ReturnType<typeof setProcessTimeout> | undefined;
      // Re-arm bounded intervals: a long deadline must not overflow Node's timer cap.
      const schedule = (remainingMs: number, deadline: number) => {
        const intervalMs = resolveTimerTimeoutMs(remainingMs, 1);
        timer = setProcessTimeout(() => {
          if (resultSettled) {
            return;
          }
          const remaining = Math.min(remainingMs - intervalMs, deadline - performance.now());
          if (remaining <= 0) {
            requestCancel(reason);
          } else {
            schedule(remaining, deadline);
          }
        }, intervalMs);
      };
      return {
        get deadlineMs() {
          return deadlineMs;
        },
        reset: () => {
          if (!durationMs || resultSettled) {
            return;
          }
          timer?.clear();
          deadlineMs = performance.now() + durationMs;
          schedule(durationMs, deadlineMs);
        },
        clear: () => timer?.clear(),
      };
    };
    const overallDeadline = createDeadline("overall-timeout", input.timeoutMs);
    const outputDeadline = createDeadline("no-output-timeout", input.noOutputTimeoutMs);
    const touchOutput = () => {
      lastOutputAtMs = Date.now();
      outputDeadline.reset();
    };
    const settleResult = (adapter?: SpawnProcessAdapter) => {
      resultSettled = true;
      callbacks = undefined;
      outputCompletion.resolve();
      overallDeadline.clear();
      outputDeadline.clear();
      detachOutput();
      if (cleanupSettled) {
        adapter?.dispose();
      }
    };

    try {
      // Reserve the join before construction: a timeout result does not release
      // resources acquired later, or hide cleanup when readiness rejects after spawn.
      const cleanup = createDeferredCore<ProcessExtinctionResult>();
      owner.waitForExtinction = () => cleanup.promise;
      void cleanup.promise.catch(() => undefined);
      let constructionCleanup: Promise<ProcessExtinctionResult> | undefined;
      let ownedAdapter: SpawnProcessAdapter | undefined;
      overallDeadline.reset();
      outputDeadline.reset();
      const construction = {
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
        input.mode === "pty"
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
                retainOwnerOnRootExit: input.retainOwnerOnRootExit,
                retainNativeCustody:
                  requireProcessTree && !releaseOnRootExit && !external ? true : undefined,
                argv,
                argv0: input.argv0,
                exactEnv: input.exactEnv,
                windowsVerbatimArguments: input.windowsVerbatimArguments,
                input: input.input,
                prepareInput: input.prepareInput,
                stdinMode: input.stdinMode,
                secretInput: input.secretInput,
              });
      const nativeExtinctionPromise = startupPromise
        .then(
          async ({ adapter: started, ready }) => {
            ownedAdapter = started;
            // The adapter retains errors from construction. Subscribe before readiness
            // and keep observation until both output and native cleanup settle.
            started.onError?.((error, source) => {
              if (source === "stdout" || source === "stderr") {
                outputError ??= error;
                recordScopeCleanupFailure(owner.cleanupOwners, error);
              }
            });
            if (constructionAbort.signal.aborted) {
              started.kill("SIGKILL");
              // Drain a late adapter's output without reopening the terminal result.
              void started.wait().catch(() => undefined);
            }
            // Child close can precede a descendant's private-input consumption.
            // Readiness failure is separate from the cleanup owner's outcome.
            await Promise.allSettled([ready]);
            // The admitted adapter's join also reports hand-off; both observe one cleanup.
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
            void execCgroup.releaseAgentExecCgroupScope(executionScopeKey);
          }
          return outcome;
        });
      // Successful cleanup joins every output tail. A known native failure must
      // remain reportable even if an inherited pipe never produces EOF.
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
        const result = settleConstructionResult(reason, cleanup.promise, {
          ...captured,
          lastOutputAtMs,
        });
        captured.stdout = captured.stderr = "";
        return result;
      };
      let startup: Awaited<typeof startupPromise>;
      try {
        startup = await Promise.race([startupPromise, constructionAbortPromise]);
      } catch (err) {
        if (err !== constructionAbortError || !forcedReason) {
          throw err;
        }
        return settleAbortedConstruction(forcedReason);
      }
      const adapter = startup.adapter;

      for (const [stream, subscribe] of [
        ["stdout", adapter.onStdout],
        ["stderr", adapter.onStderr],
      ] as const) {
        subscribe(
          (chunk: string) => {
            if (outputDetached) {
              return;
            }
            if (!adapter.supportsRawOutput) {
              touchOutput();
            }
            if (captureOutput) {
              captured[stream] = appendSupervisorCapturedOutput(
                captured[stream],
                chunk,
                stream,
                maxCapturedOutputChars,
              );
            }
            if (stream === "stdout") {
              callbacks?.onStdout?.(chunk);
            } else {
              callbacks?.onStderr?.(chunk);
            }
          },
          (chunk: Buffer) => {
            if (outputDetached) {
              return;
            }
            touchOutput();
            if (callbacks?.mode === "child") {
              if (stream === "stdout") {
                callbacks.onStdoutRaw?.(chunk);
              } else {
                callbacks.onStderrRaw?.(chunk);
              }
            }
          },
        );
      }

      try {
        await Promise.race([startup.ready, constructionAbortPromise]);
      } catch (error) {
        if (error === constructionAbortError && forcedReason) {
          return settleAbortedConstruction(forcedReason);
        }
        settleResult(adapter);
        throw error;
      }

      cancelAdapter = (reason: TerminationReason) => {
        if (!cleanupSettled && cancelRequested && adapter.waitForStop) {
          adapter.kill("SIGTERM");
        }
        if (
          cleanupSettled ||
          (cancelRequested &&
            reason !== "memory-limit" &&
            (requireProcessTree || adapter.waitForSurvivors || !(resultSettled && forceKillTimer)))
        ) {
          return;
        }
        cancelRequested = true;
        if (resultSettled && !requireProcessTree && !adapter.waitForSurvivors) {
          if (forceKillTimer) {
            clearTimeout(forceKillTimer);
            forceKillTimer = null;
          }
          // Root completion closes its terminal record, not ownership of
          // descendants still retained by the authoritative group or Job.
          adapter.kill("SIGKILL");
          return;
        }
        // Windows has no catchable SIGTERM equivalent: the adapter implements it
        // with asynchronous taskkill, so waiting the cleanup grace only delays an
        // already-expired deadline before the same forced tree termination.
        if (
          reason === "memory-limit" ||
          (process.platform === "win32" && isTimeoutReason(reason))
        ) {
          adapter.kill("SIGKILL");
          return;
        }
        adapter.kill("SIGTERM");
        if (adapter.waitForStop) {
          return;
        }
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
          onDiagnostic: (chunk) => {
            if (outputDetached) {
              void loadSupervisorLogRuntime()
                .then(({ warnProcessSupervisorFailure }) => {
                  warnProcessSupervisorFailure(
                    `memory guard: runId=${runId} pid=${memoryRootPid} ${chunk.trim()}`,
                  );
                })
                .catch(() => undefined);
              return;
            }
            if (captureOutput) {
              captured.stderr = appendSupervisorCapturedOutput(
                captured.stderr,
                chunk,
                "stderr",
                maxCapturedOutputChars,
              );
            }
            callbacks?.onStderr?.(chunk);
          },
        });
      }

      const rootCompletion = waitForExecRootCompletion(input, adapter, () => forcedReason !== null);
      const waitPromise = (async (): Promise<RunExit> => {
        const result = await rootCompletion;
        const terminalReason = forcedReason;
        settleResult(adapter);

        const reason: TerminationReason =
          terminalReason ?? (result.signal != null ? ("signal" as const) : ("exit" as const));
        const exit: RunExit = {
          reason,
          exitCode: result.code,
          exitSignal: result.signal,
          oomScoreWrapperSelected: adapter.oomScoreWrapperSelected === true,
          durationMs: Date.now() - startedAtMs,
          ...captured,
          timedOut: isTimeoutReason(reason),
          noOutputTimedOut: terminalReason === "no-output-timeout",
        };
        captured.stdout = captured.stderr = "";
        return exit;
      })().finally(() => {
        if (!resultSettled) {
          settleResult(adapter);
        }
      });
      void waitPromise.catch(() => undefined);

      owner.waitForStop = adapter.waitForStop;
      const adapterRelease = adapter.release;
      if (adapterRelease) {
        owner.release = async () => {
          const survivors =
            cleanupSettled || (resultSettled && !adapter.waitForSurvivors)
              ? undefined
              : await adapterRelease();
          // A handed-off root has no result: retire deadlines, memory accounting
          // and output so this cleanup join can settle.
          if (survivors) {
            if (!resultSettled) {
              settleResult(adapter);
            }
            await Promise.allSettled([cleanup.promise]);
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
        }),
        runId,
        pid: adapter.pid,
        startedAtMs,
        stdin: adapter.stdin,
        wait: createRunResultWaiter(waitPromise),
        waitForExtinction: () => cleanup.promise,
        ...(adapter.waitForSurvivors ? { waitForSurvivors: adapter.waitForSurvivors } : {}),
        ...(adapter.waitForStop ? { waitForStop: adapter.waitForStop } : {}),
        ...(adapter.stopTarget ? { stopTarget: adapter.stopTarget } : {}),
        cancel: (reason = "manual-cancel") => {
          requestCancel(reason);
        },
        ...(adapterRelease ? { releasesOnRootExit: true as const, release: owner.release } : {}),
        detachOutput,
      };

      if (forcedReason) {
        managedRun.cancel(forcedReason);
      }
      return managedRun;
    } catch (err) {
      settleResult();
      const runtimeWarning = await formatChildRuntimeSpawnWarning(err);
      if (runtimeWarning && err instanceof Error) {
        // Preserve errno/path for callers while returning the operator's recovery action.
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
    // Reserve cancellation before either adapter startup or a replacement
    // fence, so stopping a run cannot silently leave a late child alive.
    ownedRuns.add(owner);

    const starting = scopeKey
      ? (startingScopes.get(scopeKey) ?? { runs: new Set<Promise<ManagedRun>>() })
      : undefined;
    if (scopeKey && starting) {
      startingScopes.set(scopeKey, starting);
    }

    // Ordinary runs start together, but replacements fence later arrivals so
    // delayed cancellation cannot accidentally terminate a newer scoped run.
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
    const externalCleanup = input.cleanupOwnership === "external";
    const executionSettled = pending.then((run) => {
      if (!run.waitForExtinction || externalCleanup) {
        return false;
      }
      return run.waitForExtinction().then(isConfirmedExtinction);
    });
    void executionSettled.then(finishExecution, finishExecution.bind(undefined, false));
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

  // Publish the admission fence before cancellation can invoke owner callbacks.
  const shutdown = (): Promise<void> =>
    (shutdownPromise ??= Promise.resolve().then(async () => {
      for (const owner of ownedRuns) {
        owner.cancel("manual-cancel");
      }
      // The admission fence is closed; this join includes pending starts and fails on live cleanup.
      // A long-lived host still owns what its commands left running.
      await Promise.all([waitForRuns(null, true), stopReleasedProcesses()]);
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
