import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDiagnosticsEnabled } from "../infra/diagnostic-events.js";
import { runWithBackgroundCompletionTrace } from "../infra/diagnostic-trace-propagation.js";

export {
  listWorkshopChanges,
  readWorkshopActivity,
  recordWorkshopChange,
  WORKSHOP_CHANGES_MAX_LIMIT,
} from "../skills/workshop-changes/changes.js";
export type {
  WorkshopActor,
  WorkshopChange,
  WorkshopChangeAction,
} from "../skills/workshop-changes/changes.kernel.js";
export { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
export { isExpectedRunCancellation } from "../process/expected-run-cancellation.js";
export { canonicalizePath } from "../agents/utils/paths.js";
export { normalizeAgentIdSelectorStrict } from "../routing/session-key.js";
export { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
export { resolveFailoverReasonFromError } from "../agents/failover-error.js";

export async function hasActiveSessionRuns(): Promise<boolean> {
  const { getActiveSessionRunCount } = await import("../sessions/session-controller.queries.js");
  return getActiveSessionRunCount() > 0;
}

export async function resolveAgentSandboxMode(
  config: OpenClawConfig,
  agentId: string,
): Promise<string> {
  const { resolveSandboxConfigForAgent } = await import("../agents/sandbox/config.js");
  return resolveSandboxConfigForAgent(config, agentId).mode;
}

export async function readCronPayloadText(config: OpenClawConfig): Promise<string> {
  const [{ loadCronJobsStore }, { resolveCronJobsStorePathFromConfigAsync }] = await Promise.all([
    import("../cron/store.js"),
    import("../cron/store/paths.js"),
  ]);
  const store = await loadCronJobsStore(await resolveCronJobsStorePathFromConfigAsync(config));
  return store.jobs.map((job) => JSON.stringify(job.payload ?? {})).join("\n");
}

export function runWithWorkshopTrace<T>(
  config: OpenClawConfig,
  purpose: "skill-diet" | "skill-workshop-review",
  run: () => Promise<T>,
  isFailure?: (result: T) => boolean,
): Promise<T> {
  return isDiagnosticsEnabled(config)
    ? runWithBackgroundCompletionTrace(purpose, run, isFailure)
    : run();
}

export async function loadUtilityCompletion() {
  const { prepareUtilityCompletionForAgent, runUtilityCompletion } =
    await import("../agents/utility-completion.js");
  return { prepareUtilityCompletionForAgent, runUtilityCompletion };
}
export { pathExists } from "../infra/fs-safe.js";
export { removePathWithinRoot } from "../infra/fs-safe-remove.js";
