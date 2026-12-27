import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import type { SandboxFsBridge } from "./fs-bridge.types.js";
import { bindSandboxInputStager, getSandboxInputStager } from "./input-staging.js";
import {
  bindSandboxPersistentExecCapability,
  getSandboxPersistentExecCapability,
} from "./persistent-exec.types.js";
import type { SandboxContext } from "./types.js";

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
    ready: async () => void (await ready()),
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

  bindSandboxInputStager(planned.fsBridge, async (params) => {
    const stage = getSandboxInputStager((await ready(params.signal)).fsBridge);
    if (!stage) {
      throw new Error("This sandbox cannot receive private input files.");
    }
    return await stage(params);
  });
  const fsBridge = new Proxy(planned.fsBridge, {
    get(target, key) {
      const owner = started?.fsBridge ?? target;
      const member: unknown = Reflect.get(owner, key, owner);
      if (typeof member !== "function") {
        return member;
      }
      if (started || key === "resolvePath" || typeof key === "symbol") {
        return member.bind(owner);
      }
      return async (params: { signal?: AbortSignal }) => {
        const live = (await ready(params.signal)).fsBridge;
        return await Reflect.apply(Reflect.get(live, key, live), live, [params]);
      };
    },
  });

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
    backend,
    fsBridge,
    [Symbol.dispose]: () =>
      void start.then(
        (sandbox) => sandbox[Symbol.dispose]?.(),
        () => undefined,
      ),
  };
}
