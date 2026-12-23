import { LruCache } from "../../infra/lru-cache.js";
import { registerOpenClawStateDatabaseAsyncResource } from "../../state/openclaw-state-db-cache.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { SandboxContainerEngine, SandboxContainerEngineTarget } from "./container-engine.js";
import { containerState, inspectContainerStates } from "./container-inspect.js";
import { createSharedWorkspaceProbeSignal } from "./shared-workspace-engine.js";

type Container = Extract<Awaited<ReturnType<typeof containerState>>, { exists: true }>;
type Layout = Pick<
  Container,
  "exists" | "id" | "configHash" | "sessionKey" | "sharedWorkspaceCutover" | "mounts"
>;
type Inspection = Layout | { exists: false };
const layouts = new LruCache<{ owner: string; layout: Layout }>(8192, {
  maxBytes: 16 * 1024 * 1024,
  sizeOf: (entry) => Buffer.byteLength(JSON.stringify(entry)),
});

registerOpenClawStateDatabaseAsyncResource({
  async close(identity) {
    if (!identity) {
      layouts.clear();
      return;
    }
    for (const key of layouts.keys()) {
      if (layouts.peek(key)?.owner === identity.key) {
        layouts.delete(key);
      }
    }
  },
});

export async function inspectSharedWorkspaceContainerLayouts(
  engine: SandboxContainerEngine,
  target: SandboxContainerEngineTarget,
  store: string | undefined,
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, Inspection>> {
  const { admission } = captureOpenClawStateReadWorkerContext();
  admission.assertCurrent();
  const owner = admission.identity.key;
  const prefix = JSON.stringify([owner, engine.id, target, store]);
  const key = (id: string) => `${prefix}:${id}`;
  const states = new Map<string, Inspection>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const cached = layouts.get(key(id));
    if (cached) {
      states.set(id, cached.layout);
    } else {
      missing.push(id);
    }
  }
  const inspected = await inspectContainerStates(engine, missing, {
    signal,
    createProbeSignal: () => createSharedWorkspaceProbeSignal(signal),
  });
  admission.assertCurrent();
  signal?.throwIfAborted();
  for (const [id, state] of inspected) {
    if (!state.exists) {
      states.set(id, { exists: false });
      continue;
    }
    const layout: Layout = {
      exists: true,
      id: state.id,
      configHash: state.configHash,
      sessionKey: state.sessionKey,
      sharedWorkspaceCutover: state.sharedWorkspaceCutover,
      mounts: state.mounts,
    };
    layouts.set(key(id), { owner, layout });
    states.set(id, layout);
  }
  return states;
}
