import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";

export function matchesOperatorApprovalReviewerBinding(
  binding: { reviewerDeviceIds?: readonly string[] | null },
  deviceId: string | null | undefined,
): boolean {
  const clientDeviceId = normalizeOptionalString(deviceId);
  const reviewerDeviceIds = normalizeUniqueTrimmedStringList([
    ...(binding.reviewerDeviceIds ?? []),
  ]);
  if (reviewerDeviceIds.length > 0) {
    return Boolean(clientDeviceId && reviewerDeviceIds.includes(clientDeviceId));
  }

  return true;
}

export type OperatorApprovalExecSelection = Readonly<{
  include: readonly string[];
  exclude: readonly string[];
  ordinary: boolean;
}>;

/** Selection overrides reviewer bindings for the participation approvals it names. */
export function matchesOperatorApprovalSelection(
  record: { id: string; reviewerDeviceIds?: readonly string[] | null },
  reviewerDeviceId: string | undefined,
  selection: OperatorApprovalExecSelection | undefined,
): boolean {
  if (selection) {
    if (selection.exclude.includes(record.id)) {
      return false;
    }
    if (selection.include.includes(record.id)) {
      return true;
    }
    if (!selection.ordinary) {
      return false;
    }
  }
  return (
    reviewerDeviceId === undefined ||
    matchesOperatorApprovalReviewerBinding(record, reviewerDeviceId)
  );
}
