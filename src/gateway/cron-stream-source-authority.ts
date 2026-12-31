import {
  assertCronOccurrenceHumanOwner,
  CronHumanOwnerUnavailableError,
} from "../cron/human-owner.js";
import { ownsStreamSource } from "../cron/stream-schedule.js";
import type { CronStoredJob } from "../cron/types.js";
import {
  GatewayOperatorAccessUnavailableError,
  isOperatorAuthorityUnavailable,
} from "../infra/operator-authority-error.js";
import { admitCronHostRun } from "./cron-owner-admission.js";
import { isOwnerAccessMissing } from "./operator-refusal.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export const CRON_STREAM_SOURCE_CHANGED =
  "This automation stopped because its owner can no longer run it. Restore the owner's access, then turn it off and on again. If they’ve left, an administrator can take it over on the Automations page.";

const OWNER_STOPS = new Set<string | undefined>([
  CRON_STREAM_SOURCE_CHANGED,
  "The operator authority that authorized this stream is no longer current; re-enable it from an authenticated turn.",
]);

export function isOwnerStop(text: string | undefined): boolean {
  const refusal = text?.split(/^stream source failed to start: Error: /u)[1];
  return OWNER_STOPS.has(text) || isOwnerAccessMissing(new Error(refusal));
}

export async function prepareCronStreamSourceAuthority(params: {
  job: CronStoredJob;
  scheduleKey: string;
  sourceIdentity: string;
  resolveGatewayContext?: () => GatewayRequestContext | undefined;
  assertCurrent: () => void;
  revoked: () => void;
}): Promise<{ isCurrent: () => boolean; release: () => void } | undefined> {
  const { job } = params;
  if (job.streamSandbox) {
    return { isCurrent: () => true, release: () => {} };
  }
  if (!isOwnerStop(job.state.streamError)) {
    await assertCronOccurrenceHumanOwner(job);
  }
  let active = true;
  const onRevoked = () => {
    try {
      params.assertCurrent();
    } catch {
      return;
    }
    params.revoked();
  };
  const release = () => {
    active = false;
  };
  try {
    const context = params.resolveGatewayContext?.();
    if (!context) {
      throw new GatewayOperatorAccessUnavailableError();
    }
    const assertCurrent = () => {
      params.assertCurrent();
      const current = context.cron.getJob(job.id);
      if (
        !active ||
        params.resolveGatewayContext?.() !== context ||
        !current?.enabled ||
        current.state.streamRestartExhausted ||
        !ownsStreamSource(current, params.scheduleKey, params.sourceIdentity)
      ) {
        throw new Error("Native stream source identity is no longer current.");
      }
    };
    if (!(await admitCronHostRun({ job, context, assertCurrent, watcher: true }))) {
      throw new Error("Native stream has no owner.");
    }
    return {
      isCurrent: () => {
        try {
          assertCurrent();
          return true;
        } catch {
          onRevoked();
          return false;
        }
      },
      release,
    };
  } catch (error) {
    release();
    if (
      isOwnerAccessMissing(error) ||
      isOperatorAuthorityUnavailable(error) ||
      (error instanceof CronHumanOwnerUnavailableError && error.retryable)
    ) {
      throw error;
    }
    onRevoked();
    return undefined;
  }
}
