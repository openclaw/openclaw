import type { WorkerProvider } from "openclaw/plugin-sdk/plugin-entry";
import type { SecretRef } from "openclaw/plugin-sdk/secret-ref-runtime";
import { crabboxCommandOutput, leaseRunArgs, runCrabboxCommand } from "./crabbox-worker-command.js";
import type { createCrabboxWorkerLeaseLifecycle } from "./crabbox-worker-lease-lifecycle.js";
import { createCrabboxNodeRuntimeSetup } from "./crabbox-worker-node-enrollment.js";
import {
  remainingProvisionTimeout,
  runProvisionSetup,
} from "./crabbox-worker-provision-commands.js";
import { runCrabboxSetupEgress } from "./crabbox-worker-setup-egress.js";
import {
  CRABBOX_PROJECT_PREPARATION_TIMEOUT_MS,
  CRABBOX_SETUP_TIMEOUT_MS,
  resolveCrabboxNodeEnrollmentTimeoutMs,
  WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS,
} from "./crabbox-worker-timeouts.js";
import type { RecipePreparation } from "./crabbox-worker-warm-image-recipe.js";

type ProjectPreparation = NonNullable<
  NonNullable<Parameters<WorkerProvider["provision"]>[2]>["project"]
>;

export function createCrabboxPreparedProjectRefresh(params: {
  signal: AbortSignal;
  resolveLeaseContext: ReturnType<typeof createCrabboxWorkerLeaseLifecycle>["resolveLeaseContext"];
}): NonNullable<WorkerProvider["refreshPreparedProject"]> {
  return async (lease, project) => {
    const signal = AbortSignal.any([params.signal, project.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      project.assertCurrent();
    };
    assertCurrent();
    const { context, profile } = await params.resolveLeaseContext({ ...lease, signal });
    assertCurrent();
    const deadline = performance.now() + CRABBOX_PROJECT_PREPARATION_TIMEOUT_MS;
    await prepareCrabboxProjectFiles({
      ...context,
      project,
      signal,
      setupSecrets: profile.setupSecrets,
      assertCurrent,
      timeoutMs: () => remainingProvisionTimeout(deadline, CRABBOX_SETUP_TIMEOUT_MS),
    });
    assertCurrent();
  };
}

export async function prepareCrabboxWorkerRuntime(params: {
  context: Omit<Parameters<typeof runProvisionSetup>[0], "phase" | "setup">;
  prepareNodeRuntime: NonNullable<Parameters<WorkerProvider["provision"]>[2]>["prepareNodeRuntime"];
  leaseId: string;
  retainedRuntimeDigests?: readonly string[];
  preparationSignal?: AbortSignal;
  assertCurrent: () => void;
  onSetupFailure: () => void;
  deferCleanup?: boolean;
}) {
  if (!params.prepareNodeRuntime) {
    throw new Error("Crabbox project snapshots require node runtime preparation");
  }
  const runtime = await params.prepareNodeRuntime();
  params.context.signal?.throwIfAborted();
  params.assertCurrent();
  const setup = createCrabboxNodeRuntimeSetup({
    nodeBootstrap: runtime.nodeBootstrap,
    workerBundle: runtime.workerBundle,
    leaseId: params.leaseId,
    target: params.context.profile.target,
    retainedRuntimeDigests: params.retainedRuntimeDigests,
  });
  const timeoutMs = resolveCrabboxNodeEnrollmentTimeoutMs(runtime.bootstrapTimeoutMs);
  return {
    timeoutMs,
    async run(scrubScript?: string) {
      params.context.signal?.throwIfAborted();
      runtime.signal?.throwIfAborted();
      params.assertCurrent();
      try {
        await runProvisionSetup({
          ...params.context,
          phase: "node runtime preparation",
          deferCleanup: params.deferCleanup,
          // Node clears its own environment; scrub must also inherit no shell credentials.
          setup: scrubScript
            ? `${setup.command}\nunset ${Object.keys(setup.forwardedEnv).join(" ")}\n${scrubScript}`
            : setup.command,
          forwardedEnv: setup.forwardedEnv,
          timeoutMs: timeoutMs + (scrubScript ? WARM_IMAGE_COMMAND_ROUND_TRIP_TIMEOUT_MS : 0),
          signal:
            runtime.signal && params.preparationSignal
              ? AbortSignal.any([params.preparationSignal, runtime.signal])
              : (params.preparationSignal ?? runtime.signal),
        });
      } catch (error) {
        // The command owner stops on failure; callers must not stop the lease twice.
        params.onSetupFailure();
        throw error;
      }
    },
  };
}

type CrabboxProjectFilesOptions = {
  project: ProjectPreparation;
  binary: string;
  provider: string;
  id: string;
  timeoutMs: () => number;
  signal?: AbortSignal;
  inspectPrepared?: true;
  allowMissingPrepared?: true;
  recordRecipePreparation?: (metadata: RecipePreparation) => Promise<void>;
  setupSecrets?: Readonly<Record<string, SecretRef>>;
  assertCurrent?: () => void;
};

/** Core owns Git contents; this adapter owns only the existing lease's transport. */
export function prepareCrabboxProjectFiles(
  params: CrabboxProjectFilesOptions & { inspectPrepared: true },
): Promise<false | undefined>;
export function prepareCrabboxProjectFiles(
  params: CrabboxProjectFilesOptions & { inspectPrepared?: never },
): ReturnType<ProjectPreparation["prepare"]>;
export async function prepareCrabboxProjectFiles(params: CrabboxProjectFilesOptions) {
  const run = async (
    args: string[],
    signal: AbortSignal,
    createScript?: (timeoutMs: number, setupEnv?: Record<string, string>) => string,
  ) => {
    params.project.assertCurrent();
    const timeoutMs = params.timeoutMs();
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      params.project.assertCurrent();
      params.assertCurrent?.();
    };
    const commandSignal = params.signal ? AbortSignal.any([signal, params.signal]) : signal;
    const result =
      createScript && Object.keys(params.setupSecrets ?? {}).length
        ? await runCrabboxSetupEgress({
            ...params,
            secrets: params.setupSecrets ?? {},
            createScript: (env) => createScript(timeoutMs, env),
            signal: commandSignal,
            timeoutMs,
            assertCurrent,
          })
        : await runCrabboxCommand({
            action: "project preparation",
            args,
            binary: params.binary,
            signal: commandSignal,
            input: createScript?.(timeoutMs),
            timeoutMs,
            assertCurrent,
          });
    assertCurrent();
    return crabboxCommandOutput("project preparation", result);
  };
  if (params.inspectPrepared) {
    if (!params.project.inspectPreparedWorkspace) {
      throw new Error("Enrolled project cannot verify its completed workspace");
    }
    const completed = await params.project.inspectPreparedWorkspace({
      recordRecipePreparation: params.recordRecipePreparation,
      runScript: (input, signal) => run(leaseRunArgs(params), signal, () => input),
    });
    if (completed === false && !params.allowMissingPrepared) {
      throw new Error("Enrolled project has no matching completed workspace");
    }
    return completed === false ? false : undefined;
  }
  return await params.project.prepare({
    ...(params.recordRecipePreparation
      ? { recordRecipePreparation: params.recordRecipePreparation }
      : {}),
    runScript: (input, signal) => run(leaseRunArgs(params), signal, () => input),
    runScriptWithBudget: (createScript, signal) => run(leaseRunArgs(params), signal, createScript),
    upload: async (localPath, remotePath, signal) => {
      await run(
        [
          "cp",
          "--provider",
          params.provider,
          "--id",
          params.id,
          localPath,
          `SANDBOX:${remotePath}`,
        ],
        signal,
      );
    },
  });
}
