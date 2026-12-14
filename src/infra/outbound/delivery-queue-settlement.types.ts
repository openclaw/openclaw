export type AckDeliveryOptions = {
  confirmedDelivery?: { canonicalTo?: string; directDelivery?: true };
  retainSpoolArtifacts?: boolean;
  suppressCompletionReceipt?: boolean;
  expectedPlatformSendAttemptId?: string | null;
};

export type FailPendingDeliveryResult = { status: "failed" } | { status: "not_pending" };
