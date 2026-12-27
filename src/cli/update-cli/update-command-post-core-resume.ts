import { tryProcessCwd } from "../../infra/safe-cwd.js";
import { withRetainedUpdateRuntime } from "../../infra/update-retained-runtime.js";
import { DEFAULT_UPDATE_STEP_TIMEOUT_MS } from "../../infra/update-run-timeouts.js";
import { withSystemPackageOwnershipRun } from "../../infra/update-system-package-ownership.js";
import { withDeferredDebugProxyCapture } from "../../proxy-capture/runtime-deferral.js";
import type { UpdateCommandOptions } from "./shared.js";
import { withUpdateAdmissionReporting } from "./update-command-admission-report.js";
import { withUpdateDatabaseEngine } from "./update-command-database-engine.js";
import { prepareUpdateCommand } from "./update-command-run.js";
import { resolveServiceRefreshEnv, withUpdateInProgressEnv } from "./update-command-service-env.js";

export async function resumeDelegatedPostCoreUpdate(opts: UpdateCommandOptions): Promise<void> {
  return await withSystemPackageOwnershipRun(() =>
    withDeferredDebugProxyCapture(() =>
      withRetainedUpdateRuntime(import.meta.url, async () => {
        const cwd = tryProcessCwd();
        const env = resolveServiceRefreshEnv(process.env, cwd);
        const prepared = await withUpdateAdmissionReporting(opts, () =>
          withUpdateInProgressEnv(cwd, () => prepareUpdateCommand(opts)),
        );
        if (!prepared.postCoreUpdateResume) {
          throw new Error("Missing delegated post-core update context.");
        }
        return await resumePreparedPostCoreUpdate(opts, prepared, cwd, env);
      }),
    ),
  );
}

export async function resumePreparedPostCoreUpdate(
  opts: UpdateCommandOptions,
  prepared: Awaited<ReturnType<typeof prepareUpdateCommand>>,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return await withUpdateAdmissionReporting(opts, () =>
    withUpdateDatabaseEngine(env, () =>
      withUpdateInProgressEnv(cwd, async () =>
        (await import("./update-command-resume.js")).resumePostCoreUpdate({
          root: prepared.discoveredRoot,
          channel: prepared.postCoreUpdateChannel,
          opts,
          timeoutMs: prepared.timeoutMs ?? DEFAULT_UPDATE_STEP_TIMEOUT_MS,
        }),
      ),
    ),
  );
}
