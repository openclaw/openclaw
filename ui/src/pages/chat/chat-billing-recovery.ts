import type { RunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { normalizeChatModelProviderId } from "../../lib/chat/model-ref.ts";

export function canContinueBillingFailure(
  { cause }: RunFailureNotice,
  model: Pick<GatewaySessionRow, "model" | "modelProvider"> | undefined,
) {
  return Boolean(
    cause?.failoverReason === "billing" &&
    model?.model?.trim() &&
    model.modelProvider &&
    normalizeChatModelProviderId(model.modelProvider) !==
      normalizeChatModelProviderId(cause.provider),
  );
}
