import { prepareExecApprovalsCurrentRead } from "../infra/exec-approvals-store.js";
import {
  captureOpenClawStateWorkerContext,
  prepareOpenClawStateReadSource,
} from "../state/openclaw-state-worker-context.js";
import {
  prepareExecDefaults,
  resolveExecConfigState,
  resolvePreparedExecDefaultsAsync,
  type ResolveExecDefaultsParams,
  type ResolvedExecDefaults,
} from "./exec-defaults.js";
import { withSandboxRuntimeStatusInWorker } from "./sandbox/runtime-status.js";
import type { PreparedToolConstruction } from "./tool-construction-preparation.js";

/** Keep classification and approval preparation inside the consuming construction's lifetime. */
export async function withPreparedExecDefaults<T>(
  params: ResolveExecDefaultsParams,
  shared: PreparedToolConstruction,
  consume: (
    defaults: ResolvedExecDefaults,
    prepareCurrentRead: () => Promise<() => ResolvedExecDefaults>,
  ) => Promise<T>,
): Promise<T> {
  const { agentId } = resolveExecConfigState(params);
  const scope = { cfg: params.cfg, agentId, sessionKey: params.sessionKey };
  return await withSandboxRuntimeStatusInWorker(scope, shared, async (sandbox) => {
    const preparation = prepareExecDefaults(params, sandbox);
    const defaults = await resolvePreparedExecDefaultsAsync(preparation, shared.loadExecApprovals);
    shared.assertCurrent();
    const context =
      preparation.kind === "needs-approvals"
        ? captureOpenClawStateWorkerContext({ env: shared.env })
        : undefined;
    const source =
      context &&
      prepareOpenClawStateReadSource({
        path: context.admission.databasePath,
        env: context.environment,
      });
    return await consume(defaults, async () => {
      if (preparation.kind === "resolved") {
        return () => preparation.defaults;
      }
      // A future operation may capture a new policy from this same physical owner after tool
      // construction ends. Its caller owns operation lifetime; this source owns database identity.
      if (!source) {
        throw new Error("Exec approval source is unavailable");
      }
      const read = await source.withCurrent((readContext) =>
        prepareExecApprovalsCurrentRead(readContext, shared.refreshStateReadAdmission),
      );
      return () => preparation.resolve(read());
    });
  });
}
