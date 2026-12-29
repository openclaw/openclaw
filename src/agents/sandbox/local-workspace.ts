import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { localWorkspaceProjectionPath } from "../../gateway/worker-environments/local-workspace-checkout.js";
import {
  checkpointLocalWorkspace,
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
import { getSandboxSurvivors, sandboxSurvivors } from "./process-survivors.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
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
    lifetime.use(await acquireSandboxRuntimeUse({ workspaceDir: projectionPath }));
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
    assertCurrent();
    return {
      workspaceDir,
      workspaceCwd: path.join(workspaceDir, relativeCwd),
      assertCurrent,
      reuseChecked: async () => (await reuseCheck) !== undefined,
      protectRuntimeScope: async (scopeKey: string) => {
        const use = await acquireSandboxRuntimeUse({ scopeKey });
        try {
          assertCurrent();
          lifetime.use(use);
        } catch (error) {
          use[Symbol.dispose]();
          throw error;
        }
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
      // Only existing cleanup handles may outlive the execution projection.
      retainCleanup: retainOwner,
      probeCleanup: async (run: () => Promise<boolean>) => {
        const release = retainOwner();
        try {
          return await withLocalWorkspaceProjection(owner, run, { provision: true });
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

export function bindLocalSandboxWorkspace(
  sandbox: SandboxContext,
  projection: Omit<
    NonNullable<Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>>,
    "protectRuntimeScope" | "reuseChecked" | "retainCleanup" | "probeCleanup"
  > &
    Partial<
      Pick<
        NonNullable<Awaited<ReturnType<typeof prepareLocalSandboxWorkspace>>>,
        "retainCleanup" | "probeCleanup"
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
      // The backend can finish before the projection checkpoints final writes.
      // Retry under the same cleanup lease without signaling the group again.
      let adopted = false;
      let groupFinished = false;
      let settlement: Promise<void> | undefined;
      const terminate = () =>
        (settlement ??= projection
          .terminate(async () => {
            if (!groupFinished) {
              await cleanup.terminate();
              groupFinished = true;
            }
          })
          .catch((error: unknown) => {
            settlement = undefined;
            throw error;
          }));
      return {
        env: cleanup.env,
        ...(probe
          ? {
              [sandboxSurvivors]: {
                // Container state remains observable after the projection expires.
                confirmStopped: survivors?.confirmStopped,
                probe: async () => {
                  const running =
                    !groupFinished &&
                    (await (projection.probeCleanup
                      ? projection.probeCleanup(probe)
                      : projection.provision(probe)));
                  // The launcher checkpoints its own writes. Only adopted children need another checkpoint.
                  if (adopted && !running) {
                    groupFinished = true;
                  }
                  if (groupFinished) {
                    await terminate();
                  }
                  return running;
                },
                retain: () => {
                  const release = (projection.retainCleanup ?? projection.retain)();
                  adopted = true;
                  return release;
                },
              },
            }
          : {}),
        terminate,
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
  const shell = backend.runShellCommand.bind(backend);
  backend.runShellCommand = (params) =>
    projection.provision(async () => {
      params.signal?.throwIfAborted();
      projection.assertCurrent();
      return await shell(params);
    }, params.signal);
  const build = backend.buildExecSpec.bind(backend);
  const finalize = backend.finalizeExec?.bind(backend);
  const finalizations = new Map<unknown, { token: unknown; release: () => void }>();
  backend.buildExecSpec = async (params) => {
    const release = projection.retain();
    let spec: Awaited<ReturnType<typeof build>> | undefined;
    try {
      const prepared = await projection.provision(async () => {
        projection.assertCurrent();
        spec = await build(params);
        projection.assertCurrent();
        return spec;
      });
      const token = {};
      finalizations.set(token, { token: prepared.finalizeToken, release });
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
        release();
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
    try {
      await finalize?.({ ...params, token: pending.token });
      await projection.checkpoint();
    } finally {
      pending.release();
    }
  };
  const bridge = sandbox.fsBridge;
  if (!bridge) {
    throw new Error("Managed guest project has no filesystem bridge");
  }
  const mutate = async <T>(operation: () => Promise<T>) => {
    const release = projection.retain();
    try {
      return await operation();
    } finally {
      try {
        await projection.checkpoint();
      } finally {
        release();
      }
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
