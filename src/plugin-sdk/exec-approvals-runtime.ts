import {
  loadExecApprovals as loadExecApprovalsSync,
  readExecApprovalsSnapshot as readExecApprovalsSnapshotSync,
  readExecApprovalsSnapshotAsync as readExecApprovalsSnapshotAsyncInternal,
} from "../infra/exec-approvals.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";

/** @deprecated Await loadExecApprovalsReadOnlyAsync; removal is pending until published plugins have migrated. */
function loadExecApprovalsDeprecated() {
  warnPluginSdkDeprecation({
    family: "exec-approvals-sync-read",
    method: "loadExecApprovals",
    replacement: "loadExecApprovalsReadOnlyAsync",
  });
  return loadExecApprovalsSync();
}

/** @deprecated Await readExecApprovalsSnapshotAsync; removal is pending until published plugins have migrated. */
function readExecApprovalsSnapshotDeprecated() {
  warnPluginSdkDeprecation({
    family: "exec-approvals-sync-read",
    method: "readExecApprovalsSnapshot",
    replacement: "readExecApprovalsSnapshotAsync",
  });
  return readExecApprovalsSnapshotSync();
}

async function readExecApprovalsSnapshotForPlugin(
  context?: Parameters<typeof readExecApprovalsSnapshotAsyncInternal>[0],
) {
  return structuredClone(await readExecApprovalsSnapshotAsyncInternal(context));
}

export {
  loadExecApprovalsDeprecated as loadExecApprovals,
  readExecApprovalsSnapshotDeprecated as readExecApprovalsSnapshot,
  readExecApprovalsSnapshotForPlugin as readExecApprovalsSnapshotAsync,
};

export {
  loadExecApprovalsReadOnlyAsync,
  resolveExecApprovalsDisplayPath,
  resolveExecApprovalsFromFile,
  resolveExecModePolicy,
  type ExecApprovalsFile,
} from "../infra/exec-approvals.js";
export { applyExecPolicyLayer } from "../infra/exec-policy.js";
