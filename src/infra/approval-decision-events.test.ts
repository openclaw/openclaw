import { expect, it, vi } from "vitest";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import {
  bindApprovalAuditSource,
  getApprovalReviewerId,
  onApprovalDecision,
  publishApprovalDecision,
} from "./approval-decision-events.js";

it("isolates observer failures and delivers reviewer attribution before returning", async (test) => {
  const record = { id: "approval" };
  bindApprovalAuditSource(record, { kind: "exec", runId: "run", sessionKey: "chat" });
  const rejected = vi.fn().mockRejectedValue(new Error("async observer failed"));
  const delivered = vi.fn();
  test.onTestFinished(
    onApprovalDecision(() => {
      throw new Error("observer failed");
    }),
  );
  test.onTestFinished(onApprovalDecision(rejected));
  test.onTestFinished(onApprovalDecision(() => delivered(getApprovalReviewerId(record))));
  publishApprovalDecision(record, "deny", 123, "reviewer");
  expect(delivered).toHaveBeenCalledWith("reviewer");
  expect(rejected).toHaveBeenCalledOnce();
  await drainGlobalSingletonLifecycleState("restart");
  publishApprovalDecision(record, "deny", 124, "reviewer");
  expect(delivered).toHaveBeenCalledOnce();
});
