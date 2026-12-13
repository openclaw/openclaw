import { createHash } from "node:crypto";
import type { createHeadlessDeadlineScope } from "../agents/code-mode-headless.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { GitHubPublicationReadUnavailableError } from "../gateway/github-publication-json-read.js";
import { SESSION_PR_AUTO_FIX_TRIGGER } from "../shared/session-pr-auto-fix.js";
import type { CronJob } from "./types.js";

const SHIPPED_TRIGGER_SHA256 = "d9d5bb97b815bf3cf58e0b722ade1ecad648947fc182f0b5ebf060baa1ade159";

function isAutoFixScript(script: string | undefined) {
  return (
    script === SESSION_PR_AUTO_FIX_TRIGGER ||
    (script !== undefined &&
      createHash("sha256").update(script).digest("hex") === SHIPPED_TRIGGER_SHA256)
  );
}

export function sessionPrAutoFixTarget(
  job: Pick<
    CronJob,
    "payload" | "declarationKey" | "agentId" | "sessionKey" | "sessionTarget" | "owner" | "trigger"
  >,
) {
  if (
    job.payload.kind !== "agentTurn" ||
    !isAutoFixScript(job.trigger?.script) ||
    !/^session-pr:v1:[a-f0-9]{64}:autoFix$/.test(job.declarationKey ?? "") ||
    !job.agentId ||
    !job.sessionKey ||
    job.owner?.agentId !== job.agentId ||
    job.owner.sessionKey !== job.sessionKey ||
    job.sessionTarget !== `session:` + job.sessionKey
  ) {
    return undefined;
  }
  return { agentId: job.agentId, sessionKey: job.sessionKey };
}

export function prAutoFixFailureCode(params: { job: CronJob }, error: unknown) {
  return error instanceof GitHubPublicationReadUnavailableError &&
    sessionPrAutoFixTarget(params.job)
    ? "runtime_unavailable"
    : "internal_error";
}

export async function observePrAutoFix(
  params: { job: CronJob; script: string; state: unknown },
  caller: Parameters<typeof withGatewayToolCallerIdentity>[0],
  scope: ReturnType<typeof createHeadlessDeadlineScope>,
  assertCurrent: () => void,
): Promise<{ script: string; state: unknown }> {
  if (!sessionPrAutoFixTarget(params.job)) {
    return { script: params.script, state: params.state };
  }
  const { readSessionPrAutoFixObservation } =
    await import("../gateway/github-publication-auto-fix.js");
  const observation = await scope.wait(
    withGatewayToolCallerIdentity(caller, () =>
      readSessionPrAutoFixObservation({ job: params.job, assertCurrent }),
    ),
  );
  assertCurrent();
  return { script: SESSION_PR_AUTO_FIX_TRIGGER, state: { observation } };
}
