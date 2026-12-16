import { tryResolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { ownsStreamSource } from "../cron/stream-schedule.js";
import type { CronStoredJob } from "../cron/types.js";
import {
  GatewayOperatorAccessUnavailableError,
  isOperatorAuthorityUnavailable,
} from "../infra/operator-authority-error.js";
import type { RestoredGatewayOperatorAuthority } from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export const CRON_STREAM_SOURCE_CHANGED =
  "The operator authority that authorized this stream is no longer current; re-enable it from an authenticated turn.";

export async function prepareCronStreamSourceAuthority(params: {
  job: CronStoredJob;
  scheduleKey: string;
  sourceIdentity: string;
  resolveGatewayContext?: () => GatewayRequestContext | undefined;
  assertCurrent: () => void;
  revoked: () => void;
}): Promise<{ isCurrent: () => boolean; release: () => void } | undefined> {
  const { job } = params;
  const snapshot = job.streamOperatorSource;
  if (job.streamSandbox) {
    return { isCurrent: () => true, release: () => {} };
  }
  let active = true;
  let restored: RestoredGatewayOperatorAuthority | undefined;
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
    restored?.release();
    restored = undefined;
  };
  try {
    const context = params.resolveGatewayContext?.();
    if (!snapshot) {
      throw new Error("Native stream source is missing; re-enable it from an authenticated turn.");
    }
    if (!context) {
      // The resolver returns undefined while the Gateway context is not published yet
      // (startup) or is being replaced. That is retryable, not a revoked authority, so
      // route it through the same backoff as GatewayOperatorAccessUnavailableError
      // instead of stopping the stream for good.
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
    const { restoreScheduledAutomationOperator } = await import("./operator-run-recovery.js");
    restored = await restoreScheduledAutomationOperator({
      executionHost: "gateway",
      agentId: tryResolveCronJobEffectiveAgentId(job, context.cron.getDefaultAgentId()),
      source: "kind" in snapshot ? snapshot : { kind: "gateway", snapshot },
      context,
      assertCurrent,
    });
    return {
      isCurrent: () => {
        try {
          if (!restored) {
            return false;
          }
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
    if (isOperatorAuthorityUnavailable(error)) {
      throw error;
    }
    onRevoked();
    return undefined;
  }
}
