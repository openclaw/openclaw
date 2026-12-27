import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runUtf8CommandWithTimeout } from "../process/exec.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";

export const POST_CORE_EXECUTOR_CAPABILITY = "stdin-pid-start-v1";
export const POST_CORE_MUTATION_PROTOCOL = "original-cancellation-v1";

export async function supportsPostCoreExecutor(root: string, nodeRunner: string): Promise<boolean> {
  const check = await runUtf8CommandWithTimeout(
    [
      nodeRunner,
      ...resolveRuntimeWorkerArgv(
        resolveRuntimeWorkerUrl({ ...runtimeProcessEntrypoints.updateMigratedFinalize, root }),
        nodeRunner,
      ),
      "--check",
    ],
    {
      cwd: root,
      baseEnv: {},
      timeoutMs: resolveTimeoutMs(
        "infra.update-post-core-capability.supports-post-core-executor",
        30_000,
      ),
      killProcessTree: true,
      requireProcessTreeExtinction: true,
      killGraceMs: resolveTimeoutMs("infra.update-post-core-capability.kill-grace", 500),
      maxOutputBytes: 64 * 1024,
    },
  );
  if (check.termination !== "exit" || check.code !== 0 || check.cleanup !== "normal") {
    return false;
  }
  const contract = safeParseJsonRecord(check.stdout);
  if (!contract || contract.postCoreExecutor !== POST_CORE_EXECUTOR_CAPABILITY) {
    return false;
  }
  if (contract.mutationProtocol !== POST_CORE_MUTATION_PROTOCOL) {
    throw new Error("Target update worker does not support original cancellation.");
  }
  return true;
}
