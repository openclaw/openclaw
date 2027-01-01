import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { OperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import type { ScheduledOwnerSender } from "../agents/scheduled-tool-policy.js";
import type { TelegramPostingRestriction } from "../channels/telegram-posting-restrictions.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ScheduledRequesterAccess,
  ScheduledRequesterCeiling,
} from "../gateway/scheduled-requester-ceiling.types.js";
import type { ToolGrant } from "../shared/tool-grant.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import type {
  ScheduledExecutionContextResult,
  ScheduledExecutionFacts,
} from "./execution-context.js";
import type { CronParentUnavailable } from "./types.js";

export type ScheduledExecutionContext = ScheduledExecutionFacts &
  Readonly<{
    telegramPostingRestrictions?: readonly TelegramPostingRestriction[];
    requesterCeiling?: ScheduledRequesterCeiling;
    requesterAccess?: ScheduledRequesterAccess;
    ownerChecked?: boolean;
    signedIn?: boolean;
    requesterProfileId?: string;
    assertCurrent: () => void;
    assertOwnerCurrent?: () => void;
    verifiedJobOwner?: boolean;
  }>;

type ScheduledOccurrenceRun = {
  cfg: OpenClawConfig;
  agentId: string;
  runId: string;
  runSessionKey: string;
  executionSessionDelivery?: DeliveryContext;
  toolsAllow?: ToolGrant<readonly string[]>;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  beforePreparation?: true;
};

export type MintedScheduledExecution = Readonly<{
  result: ScheduledExecutionContextResult;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  bind: (run: OperationalRunInstanceRef, assertAdmitted: () => void) => void;
  current: () => ScheduledExecutionContext | undefined;
  release: () => void;
}>;

export type ScheduledOccurrence = Readonly<{
  agentId?: string;
  pause?: CronParentUnavailable;
  ownerSender?: () => ScheduledOwnerSender | undefined;
  childParent?: Readonly<{
    binding?: Readonly<{ sessionKey: string; entry: SessionEntry }>;
    sandbox?: "required";
    assertCurrent: () => void;
    signal?: AbortSignal;
  }>;
  admitGuest?: (
    agentId: string,
  ) => Promise<{ authority: AdmittedRunOperatorAuthority; release: () => void } | undefined>;
  admitRequester: (
    run: Pick<ScheduledOccurrenceRun, "agentId" | "operatorAuthority">,
  ) => Promise<void>;
  mint: (run: ScheduledOccurrenceRun) => Promise<MintedScheduledExecution>;
  release: () => void;
}>;

export function failedScheduledExecution(error: string): MintedScheduledExecution {
  return {
    result: { status: "fail", error },
    bind() {},
    current: () => undefined,
    release() {},
  };
}

export function unadmittedScheduledOccurrence(error: string): ScheduledOccurrence {
  return {
    admitRequester: async () => {
      throw new Error(error);
    },
    mint: async () => failedScheduledExecution(error),
    release() {},
  };
}

export const SCHEDULED_PARENT_UNAVAILABLE_ERROR =
  "This automation did not run. Its conversation is unavailable. Recreate the automation from a chat that still has access.";

export function buildScheduledParentPauseNotice(params: {
  job: { id: string; name?: string };
  pause: CronParentUnavailable;
}): string {
  const name = truncateUtf16Safe(
    (params.job.name || params.job.id).replace(/\s+/g, " ").trim(),
    120,
  );
  const { pause } = params;
  return [
    `⚠️ Automation "${name}" is paused because the conversation that created it, \`${pause.parentSessionKey}\`, is unavailable: it was ${pause.reason}.`,
    "Its runs used that conversation's access, and no other access is used in its place.",
    `Restore the conversation and run \`openclaw automations enable ${params.job.id}\`, or recreate the automation from another conversation.`,
  ].join("\n");
}
