import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { localWorkspaceProjectionPath } from "../../gateway/worker-environments/local-workspace-checkout.js";
import { reportLocalWorkspaceNote } from "../../gateway/worker-environments/local-workspace-checkpoint.js";
import {
  checkpointLocalWorkspace,
  hasUnsavedLocalWorkspaceChanges,
  readSettledLocalWorkspaceProjection,
  resolveLocalWorkspaceOwner,
  reuseLocalWorkspaceProjection,
  withLocalWorkspacePreparation,
  withLocalWorkspaceProjection,
} from "../../gateway/worker-environments/local-workspace-projection.js";
import type { PreparedLocalWorkspaceTemplate } from "../../gateway/worker-environments/local-workspace-template.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  waitForWorktreeCapacity,
  withWorktreeMutationLease,
  WORKTREE_CREATE_LEASE_WAIT_MS,
} from "../worktrees/allocation.js";
import { WorktreeCapacityContentionError } from "../worktrees/capacity.js";
import {
  markManagedWorktreePreparation,
  setWorktreePreparationTemplate,
  startWorktreePreparationPhase,
} from "../worktrees/preparation-timing.js";
import { isLocalSandboxWorkspaceBackend } from "./config.js";
import { bindSandboxInputStager, getSandboxInputStager } from "./input-staging.js";
import {
  bindSandboxPersistentExecCapability,
  getSandboxPersistentExecCapability,
} from "./persistent-exec.types.js";
import {
  createSandboxScanSignal,
  getSandboxSurvivors,
  sandboxSurvivors,
} from "./process-survivors.js";
import { acquireSandboxRuntimeUse, type SandboxRuntimeUse } from "./registry-lifecycle.js";
import type { SandboxStateOwnerPath } from "./state-owner-path.js";
import type { SandboxConfig, SandboxContext } from "./types.js";

const sandboxLog = createSubsystemLogger("agent/sandbox");

export function assertLocalSandboxWorkspaceBackend(backend: SandboxConfig["backend"]) {
  if (!isLocalSandboxWorkspaceBackend(backend)) {
    throw new Error(
      "Managed guest projects require a local Docker or Podman sandbox; this backend cannot safely reconcile a local managed checkout",
    );
  }
}

export async function prepareLocalSandboxWorkspace(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir?: string;
  sandbox: SandboxConfig;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  assertHost?: () => void;
  stateOwnerPath?: SandboxStateOwnerPath;
  checkReuseInBackground?: boolean;
}) {
  using phases = observeDiagnosticsTimelinePhases(
    "attempt.setup.sandbox.workspace_selection.owner",
  );
  params.assertCurrent?.();
  const owner = await resolveLocalWorkspaceOwner({ ...params, assertCurrent: params.assertHost });
  if (!owner) {
    params.assertCurrent?.();
    return undefined;
  }
  let disposed = false;
  let retained = 0;
  const lifetime = new DisposableStack();
  lifetime.use(owner);
  const releaseOwner = () => {
    if (disposed && retained === 0) {
      lifetime.dispose();
    }
  };
  const retainOwner = () => {
    owner.assertCurrent();
    retained++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        retained--;
        releaseOwner();
      }
    };
  };
  const assertCurrent = () => {
    params.assertCurrent?.();
    if (disposed) {
      throw new Error("The local sandbox workspace was released. Start a new turn to retry.");
    }
    owner.assertCurrent();
  };
  const executionOwner = {
    ...owner,
    assertCurrent,
    workerAuthority: { ...owner.workerAuthority, assertCurrent },
  };
  let reuseCheck: Promise<unknown> | undefined;
  const checkpoint = async (options?: { knownMutation?: true }) => {
    await reuseCheck;
    await checkpointLocalWorkspace(owner, options);
  };
  try {
    const projectionPath = await localWorkspaceProjectionPath(owner);
    assertCurrent();
    const workspaceUse = lifetime.use(
      await acquireSandboxRuntimeUse({ workspaceDir: projectionPath }),
    );
    let scopeUse: SandboxRuntimeUse | undefined;
    assertCurrent();
    markManagedWorktreePreparation();
    assertLocalSandboxWorkspaceBackend(params.sandbox.backend);
    const prepareProjection = () =>
      withLocalWorkspacePreparation(
        executionOwner,
        {
          sandbox: params.sandbox,
          acceleration: params.cfg.worktreeAcceleration !== false,
          signal: params.signal,
        },
        async (beginCapture) => {
          const existing = await reuseLocalWorkspaceProjection(
            executionOwner,
            params.signal,
            beginCapture,
          );
          if (existing) {
            setWorktreePreparationTemplate("reused");
            return existing;
          }
          if (params.cfg.worktreeAcceleration === false) {
            phases.mark("attempt.setup.sandbox.workspace_selection.prepare.acquire");
            return await withLocalWorkspaceProjection(
              executionOwner,
              async (state) => {
                beginCapture();
                phases.mark("attempt.setup.sandbox.workspace_selection.prepare.reconcile");
                try {
                  return await state.prepare({});
                } finally {
                  phases.mark("attempt.setup.sandbox.workspace_selection.prepare.release");
                }
              },
              { signal: params.signal },
            );
          }
          const custody = {
            env: owner.env ?? process.env,
            id: owner.worktree.id,
            signal: params.signal,
            commitGuard: assertCurrent,
            workerAuthority: executionOwner.workerAuthority,
            waitBudget: { remainingMs: WORKTREE_CREATE_LEASE_WAIT_MS },
          };
          for (;;) {
            let template: PreparedLocalWorkspaceTemplate | undefined;
            let outcome: unknown;
            try {
              phases.mark("attempt.setup.sandbox.workspace_selection.prepare.reserve");
              const inputs = await withLocalWorkspaceProjection(
                executionOwner,
                (state) => state.initialTemplateInputs(),
                { provision: true, signal: params.signal },
              );
              if (inputs) {
                const { prepareLocalWorkspaceProjectionTemplate } =
                  await import("../../gateway/worker-environments/local-workspace-template.js");
                template = await prepareLocalWorkspaceProjectionTemplate(
                  executionOwner,
                  inputs,
                  params.sandbox,
                  custody,
                );
              }
              phases.mark("attempt.setup.sandbox.workspace_selection.allocation");
              const allocated = startWorktreePreparationPhase("allocate");
              const prepared = await withWorktreeMutationLease(custody, (allocation) => {
                allocated();
                phases.mark("attempt.setup.sandbox.workspace_selection.prepare.acquire");
                return withLocalWorkspaceProjection(
                  {
                    ...executionOwner,
                    assertCurrent: allocation.commitGuard,
                    workerAuthority: allocation.workerAuthority,
                  },
                  async (state) => {
                    const currentInputs = await state.initialTemplateInputs();
                    if (currentInputs && JSON.stringify(currentInputs) !== JSON.stringify(inputs)) {
                      return undefined;
                    }
                    beginCapture();
                    phases.mark("attempt.setup.sandbox.workspace_selection.prepare.reconcile");
                    try {
                      return await state.prepare({ allocation, template });
                    } finally {
                      phases.mark("attempt.setup.sandbox.workspace_selection.prepare.release");
                    }
                  },
                  { signal: params.signal },
                );
              }).finally(allocated);
              if (prepared !== undefined) {
                return prepared;
              }
            } catch (error) {
              outcome = error;
              if (!(error instanceof WorktreeCapacityContentionError)) {
                throw error;
              }
            } finally {
              await template?.record.release(outcome);
            }
            if (outcome instanceof WorktreeCapacityContentionError) {
              await waitForWorktreeCapacity(outcome, custody);
            }
          }
        },
      );
    phases.mark("attempt.setup.sandbox.workspace_selection.reuse.acquire");
    const relativeCwd = path.relative(
      owner.worktree.path,
      params.workspaceDir ?? owner.worktree.path,
    );
    const settledDir = params.checkReuseInBackground
      ? await readSettledLocalWorkspaceProjection(executionOwner, relativeCwd)
      : undefined;
    if (settledDir) {
      const release = retainOwner();
      reuseCheck = prepareProjection().finally(release);
      reuseCheck.catch((error: unknown) => {
        if (!params.signal?.aborted) {
          sandboxLog.warn(
            `The check of a reused sandbox workspace failed after its turn began: ${formatErrorMessage(error)}`,
          );
        }
      });
    }
    const workspaceDir = settledDir ?? (await prepareProjection());
    const leftUnsaved = async () => {
      await reuseCheck;
      return await hasUnsavedLocalWorkspaceChanges(executionOwner);
    };
    const unsaved = !settledDir && (await leftUnsaved());
    assertCurrent();
    return {
      workspaceDir,
      workspaceCwd: path.join(workspaceDir, relativeCwd),
      unsaved,
      leftUnsaved,
      assertCurrent,
      reuseChecked: async () => (await reuseCheck) !== undefined,
      protectRuntimeScope: async (scopeKey: string) => {
        const use = await acquireSandboxRuntimeUse({ scopeKey });
        try {
          assertCurrent();
          lifetime.use(use);
          scopeUse = use;
        } catch (error) {
          use[Symbol.dispose]();
          throw error;
        }
      },
      retireUnusedRuntime: async (run: (assertCurrent: () => void) => Promise<void>) => {
        if (!scopeUse) {
          return;
        }
        await workspaceUse.retireUnused(async (assertWorkspaceCurrent) => {
          await scopeUse!.retireUnused(async (assertScopeCurrent) => {
            await run(() => {
              assertCurrent();
              assertWorkspaceCurrent();
              assertScopeCurrent();
            });
          });
        });
      },
      retain: () => {
        assertCurrent();
        return retainOwner();
      },
      provision: async <T>(run: () => Promise<T>, signal?: AbortSignal) => {
        await (reuseCheck && racePromiseWithAbortSignal(reuseCheck, signal));
        return await withLocalWorkspaceProjection(
          executionOwner,
          async () => {
            assertCurrent();
            const result = await run();
            assertCurrent();
            return result;
          },
          { provision: true, signal },
        );
      },
      assertOwnerCurrent: () => owner.assertCurrent(),
      retainCleanup: retainOwner,
      probeCleanup: async (run: () => Promise<boolean | undefined>, signal: AbortSignal) => {
        const release = retainOwner();
        try {
          return await withLocalWorkspaceProjection(owner, run, { provision: true, signal });
        } finally {
          release();
        }
      },
      terminate: async (run: () => Promise<void>) => {
        const release = retainOwner();
        try {
          await withLocalWorkspaceProjection(owner, run, { provision: true });
          await checkpoint();
        } finally {
          release();
        }
      },
      checkpoint,
      reportSyncFailure: async (error: unknown) => {
        sandboxLog.warn(
          `Sandbox changes did not reach the project folder: ${formatErrorMessage(error)}`,
        );
        await reportLocalWorkspaceNote(
          owner,
          `The last file changes are in the sandbox but not in the project folder yet. ` +
            `They are kept, and the next message tries again. If this note returns, ask the agent to delete ` +
            `large or temporary files it made. The cause is in the Gateway log.`,
          randomUUID(),
        ).catch((noteError: unknown) => {
          sandboxLog.warn(
            `The notice about unsaved sandbox changes was not recorded: ${formatErrorMessage(noteError)}`,
          );
        });
      },
      [Symbol.dispose]: () => {
        disposed = true;
        releaseOwner();
      },
    };
  } catch (error) {
    lifetime.dispose();
    throw error;
  }
}

function createWorkspaceSync(projection: {
  checkpoint: () => Promise<void>;
  retain: () => () => void;
  leftUnsaved?: () => Promise<boolean>;
  reportSyncFailure?: (error: unknown) => Promise<void>;
}) {
  const quietMs = resolveTimeoutMs("sandbox.workspace-sync-quiet", 500);
  let deferred = false;
  let active = 0;
  let noticed = false;
  let changed: Array<() => void> = [];
  let running: Promise<void> | undefined;
  let failure: { error: unknown; reported: boolean } | undefined;
  let earlierChecked: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const synchronize = async () => {
    const releases = changed;
    changed = [];
    try {
      await projection.checkpoint();
      failure = undefined;
    } catch (error) {
      failure = { error, reported: releases.length === 0 && failure?.reported === true };
    } finally {
      for (const release of releases) {
        release();
      }
    }
  };
  const start = () => {
    clearTimeout(timer);
    running ??= synchronize().finally(() => {
      running = undefined;
      schedule();
    });
    return running;
  };
  const schedule = () => {
    clearTimeout(timer);
    if (changed.length > 0 && !running) {
      timer = setTimeout(() => void start(), active > 0 ? quietMs * 10 : quietMs);
    }
  };
  const drain = async (): Promise<void> => {
    if (running || changed.length > 0) {
      await start();
      await drain();
    }
  };
  const checkEarlier = async () => {
    try {
      if (await projection.leftUnsaved?.()) {
        failure ??= { error: new Error("Earlier sandbox changes are not saved"), reported: true };
      }
    } catch (error) {
      failure ??= { error, reported: true };
    }
  };
  const copyAll = async (includeActive: boolean) => {
    await (earlierChecked ??= checkEarlier());
    if (includeActive && active > 0) {
      await running;
      await start();
    }
    await drain();
    if (failure) {
      await start();
      await drain();
    }
  };
  const throwFailure = () => {
    if (failure) {
      failure.reported = true;
      throw failure.error;
    }
  };
  return {
    begin: () => {
      if (!failure?.reported) {
        throwFailure();
      }
      const release = projection.retain();
      active += 1;
      schedule();
      return {
        cancel: () => {
          active -= 1;
          schedule();
          release();
        },
        complete: async () => {
          active -= 1;
          if (deferred) {
            changed.push(release);
            schedule();
            return;
          }
          try {
            await projection.checkpoint();
          } finally {
            release();
          }
        },
      };
    },
    context: {
      defer: () => {
        deferred = true;
      },
      settle: async () => {
        await copyAll(true);
        throwFailure();
      },
      finish: async () => {
        const includeActive = deferred;
        deferred = false;
        if (noticed) {
          return;
        }
        await copyAll(includeActive);
        if (failure) {
          noticed = true;
          failure.reported = true;
          await projection.reportSyncFailure?.(failure.error);
        }
      },
    } satisfies NonNullable<SandboxContext["workspaceSync"]>,
  };
}

export function bindLocalSandboxWorkspace(
  sandbox: SandboxContext,
  projection: Omit<
    NonNullable<Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>>,
    | "protectRuntimeScope"
    | "reuseChecked"
    | "unsaved"
    | "leftUnsaved"
    | "assertOwnerCurrent"
    | "retainCleanup"
    | "probeCleanup"
  > &
    Partial<
      Pick<
        NonNullable<Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>>,
        "leftUnsaved" | "assertOwnerCurrent" | "retainCleanup" | "probeCleanup"
      >
    >,
) {
  const backend = sandbox.backend;
  if (!backend) {
    throw new Error("Managed guest project has no sandbox execution owner");
  }
  const persistent = getSandboxPersistentExecCapability(backend);
  if (persistent) {
    bindSandboxPersistentExecCapability(backend, {
      ...persistent,
      prepare: async (params) => {
        const prepared = await projection.provision(() =>
          persistent.prepare({
            ...params,
            assertCurrent: () => {
              projection.assertCurrent();
              params.assertCurrent();
            },
          }),
        );
        return {
          ...prepared,
          start: (admit: () => Promise<void>) => projection.provision(() => prepared.start(admit)),
        };
      },
    });
  }
  const prepareCleanup = backend.prepareProcessCleanup?.bind(backend);
  if (prepareCleanup) {
    backend.prepareProcessCleanup = (env) => {
      projection.assertCurrent();
      const cleanup = prepareCleanup(env);
      const survivors = getSandboxSurvivors(cleanup);
      const probe = survivors?.probe;
      let adopted = false;
      let groupFinished = false;
      let settlement: Promise<boolean> | undefined;
      const ownerRetired = () => {
        if (!adopted) {
          return false;
        }
        try {
          projection.assertOwnerCurrent?.();
          return false;
        } catch {
          return true;
        }
      };
      const settle = (stopGroup: () => Promise<boolean>) =>
        (settlement ??= projection
          .terminate(async () => {
            if (!groupFinished) {
              groupFinished = await stopGroup();
            }
          })
          .catch(async (error: unknown) => {
            if (!adopted || !groupFinished) {
              throw error;
            }
            await projection.reportSyncFailure?.(error);
          })
          .then(() => {
            if (!groupFinished) {
              settlement = undefined;
            }
            return groupFinished;
          })
          .catch((error: unknown) => {
            settlement = undefined;
            throw error;
          }));
      return {
        env: cleanup.env,
        ...(survivors && probe
          ? {
              [sandboxSurvivors]: {
                probe: async () => {
                  if (ownerRetired()) {
                    groupFinished ||= (await probe()) === false;
                    return !groupFinished;
                  }
                  const signal = createSandboxScanSignal();
                  const scan = () => probe(signal);
                  const running =
                    !groupFinished &&
                    (await (projection.probeCleanup
                      ? projection.probeCleanup(scan, signal)
                      : projection.provision(scan, signal)));
                  if (adopted && running === false) {
                    groupFinished = true;
                  }
                  if (groupFinished) {
                    await settle(survivors.terminate);
                  }
                  return running;
                },
                terminate: async () => {
                  if (ownerRetired()) {
                    groupFinished ||= await survivors.terminate();
                    return groupFinished;
                  }
                  return await settle(survivors.terminate);
                },
                retain: () => {
                  const release = (projection.retainCleanup ?? projection.retain)();
                  adopted = true;
                  return release;
                },
              },
            }
          : {}),
        terminate: () => projection.terminate(() => cleanup.terminate()),
        interrupt: (timeoutMs) => {
          const signal = AbortSignal.timeout(timeoutMs);
          const deadline = performance.now() + timeoutMs;
          return projection.provision(() => {
            signal.throwIfAborted();
            return cleanup.interrupt(Math.max(0, Math.ceil(deadline - performance.now())));
          }, signal);
        },
      };
    };
  }
  const sync = createWorkspaceSync(projection);
  sandbox.workspaceSync = sync.context;
  const shell = backend.runShellCommand.bind(backend);
  backend.runShellCommand = (params) =>
    projection.provision(async () => {
      params.signal?.throwIfAborted();
      projection.assertCurrent();
      return await shell(params);
    }, params.signal);
  const build = backend.buildExecSpec.bind(backend);
  const finalize = backend.finalizeExec?.bind(backend);
  const finalizations = new Map<
    unknown,
    { token: unknown; operation: ReturnType<typeof sync.begin> }
  >();
  backend.buildExecSpec = async (params) => {
    const operation = sync.begin();
    let spec: Awaited<ReturnType<typeof build>> | undefined;
    try {
      const prepared = await projection.provision(async () => {
        projection.assertCurrent();
        spec = await build(params);
        projection.assertCurrent();
        return spec;
      });
      const token = {};
      finalizations.set(token, { token: prepared.finalizeToken, operation });
      const assertCurrent = prepared.assertCurrent;
      return {
        ...prepared,
        finalizeToken: token,
        assertCurrent: () => {
          projection.assertCurrent();
          assertCurrent?.();
        },
      };
    } catch (error) {
      try {
        if (spec) {
          await finalize?.({
            status: "failed",
            exitCode: null,
            timedOut: false,
            token: spec.finalizeToken,
          });
        }
      } finally {
        operation.cancel();
      }
      throw error;
    }
  };
  backend.finalizeExec = async (params) => {
    const pending = finalizations.get(params.token);
    if (!pending) {
      throw new Error("Managed workspace command finalization has no prepared owner");
    }
    finalizations.delete(params.token);
    let finalized = false;
    try {
      await finalize?.({ ...params, token: pending.token });
      finalized = true;
    } finally {
      if (!finalized) {
        pending.operation.cancel();
      }
    }
    await pending.operation.complete();
  };
  const bridge = sandbox.fsBridge;
  if (!bridge) {
    throw new Error("Managed guest project has no filesystem bridge");
  }
  const mutate = async <T>(operation: () => Promise<T>) => {
    const change = sync.begin();
    try {
      return await operation();
    } finally {
      await change.complete();
    }
  };
  const writeFile = bridge.writeFile.bind(bridge);
  const mkdirp = bridge.mkdirp.bind(bridge);
  const remove = bridge.remove.bind(bridge);
  const rename = bridge.rename.bind(bridge);
  const copyFile = bridge.copyFile?.bind(bridge);
  const createFileExclusive = bridge.createFileExclusive?.bind(bridge);
  bridge.writeFile = (params) => mutate(() => writeFile(params));
  bridge.mkdirp = (params) => mutate(() => mkdirp(params));
  bridge.remove = (params) => mutate(() => remove(params));
  bridge.rename = (params) => mutate(() => rename(params));
  if (copyFile) {
    bridge.copyFile = (params) => mutate(() => copyFile(params));
  }
  if (createFileExclusive) {
    bridge.createFileExclusive = (params) => mutate(() => createFileExclusive(params));
  }
  const stageInput = getSandboxInputStager(bridge);
  if (stageInput) {
    bindSandboxInputStager(bridge, (params) =>
      mutate(() => projection.provision(() => stageInput(params), params.signal)),
    );
  }
}
