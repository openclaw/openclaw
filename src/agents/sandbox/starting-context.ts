import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import type { SandboxFsBridge } from "./fs-bridge.types.js";
import { bindSandboxInputStager } from "./input-staging.js";
import {
  bindSandboxPersistentExecCapability,
  getSandboxPersistentExecCapability,
} from "./persistent-exec.types.js";
import type { SandboxContext } from "./types.js";

// These read only the configured mounts, so they need no container.
const CONFIGURED_PATH_LOOKUPS: ReadonlySet<PropertyKey> = new Set([
  "resolvePath",
  "resolvePathInWorker",
]);

type SandboxStart = (signal?: AbortSignal) => Promise<void>;
const sandboxStarts = new WeakMap<SandboxBackendHandle | SandboxFsBridge, SandboxStart>();

/** Waits for the container behind a backend or file bridge that may still be starting. */
export function getSandboxStart(
  owner: SandboxBackendHandle | SandboxFsBridge,
): SandboxStart | undefined {
  return sandboxStarts.get(owner);
}

type StartedSandbox = SandboxContext & {
  backend: SandboxBackendHandle;
  fsBridge: SandboxFsBridge;
};

/**
 * A sandbox whose container is still starting. Everything known from configuration is
 * available at once; each operation that needs the container waits for `start` first.
 */
export function createStartingSandboxContext(
  planned: StartedSandbox,
  start: Promise<StartedSandbox>,
  leftUnsaved?: () => Promise<boolean>,
): SandboxContext {
  let started: StartedSandbox | undefined;
  const ready = async (signal?: AbortSignal) =>
    started ?? (await racePromiseWithAbortSignal(start, signal, (aborted) => aborted.reason));

  const { id, runtimeId, runtimeLabel, workdir, env, configLabel, configLabelKind, capabilities } =
    planned.backend;
  const backend: SandboxBackendHandle = {
    id,
    runtimeId,
    runtimeLabel,
    workdir,
    env,
    configLabel,
    configLabelKind,
    capabilities,
    buildExecSpec: async (params) => (await ready()).backend.buildExecSpec(params),
    finalizeExec: async (params) => (await ready()).backend.finalizeExec?.(params),
    runShellCommand: async (params) => (await ready(params.signal)).backend.runShellCommand(params),
    prepareProcessCleanup(processEnv) {
      const prepare = started?.backend.prepareProcessCleanup;
      if (!prepare) {
        throw new Error("The sandbox container has not finished starting.");
      }
      return prepare(processEnv);
    },
  };

  // The started bridge owns staging; this makes the proxy offer it before then.
  bindSandboxInputStager(planned.fsBridge, async () => {
    throw new Error("The sandbox container has not finished starting.");
  });
  const fsBridge = new Proxy(planned.fsBridge, {
    get(target, key) {
      const owner = started?.fsBridge ?? target;
      const member: unknown = Reflect.get(owner, key, owner);
      if (typeof member !== "function") {
        return member;
      }
      if (started || CONFIGURED_PATH_LOOKUPS.has(key)) {
        return member.bind(owner);
      }
      return async (params?: { signal?: AbortSignal }) => {
        const live = (await ready(params?.signal)).fsBridge;
        return await Reflect.apply(Reflect.get(live, key, live), live, [params]);
      };
    },
  });

  for (const owner of [backend, fsBridge]) {
    sandboxStarts.set(owner, async (signal) => void (await ready(signal)));
  }

  void start.then(
    (sandbox) => {
      started = sandbox;
      const persistent = getSandboxPersistentExecCapability(sandbox.backend);
      if (persistent) {
        bindSandboxPersistentExecCapability(backend, persistent);
      }
    },
    () => undefined,
  );
  return {
    ...planned,
    get skillsEligibility() {
      return (started ?? planned).skillsEligibility;
    },
    get skillUsagePaths() {
      return (started ?? planned).skillUsagePaths;
    },
    get skillsSelectionBound() {
      return (started ?? planned).skillsSelectionBound;
    },
    get startingSkills() {
      return started ? undefined : planned.startingSkills;
    },
    get skillsPending() {
      return (started ?? planned).skillsPending;
    },
    backend,
    fsBridge,
    workspaceSync: {
      defer: () =>
        void start.then(
          (sandbox) => sandbox.workspaceSync?.defer(),
          () => undefined,
        ),
      settle: async () => {
        if (!started && (await leftUnsaved?.())) {
          await ready();
        }
        await started?.workspaceSync?.settle();
      },
      finish: async () => await started?.workspaceSync?.finish(),
    },
    [Symbol.dispose]: () =>
      void start.then(
        () => planned[Symbol.dispose]?.(),
        () => planned[Symbol.dispose]?.(),
      ),
  };
}
