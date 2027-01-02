import type { StandingGrantScope } from "../infra/approval-scope.js";
import type { ExecAutoReviewDecision, ExecAutoReviewInput } from "../infra/exec-auto-review.js";

export type ExecApprovalRegistration = {
  id: string;
  expiresAtMs: number;
  finalDecision?: string | null;
  scope?: StandingGrantScope;
  hasAlternateDeliveryRoute?: true;
};

export type ExecApprovalExecution = {
  command: string;
  execCommand: string;
  cwd: string;
  env: Record<string, string>;
  pty: boolean;
};

export type ExecApprovalTransport = {
  readonly observeToolAttempts: boolean;
  bindExecution(input: ExecApprovalExecution): void;
  assertExecution(input: ExecApprovalExecution): void;
  review(input: ExecAutoReviewInput, reviewId?: string): Promise<ExecAutoReviewDecision>;
  request(input: { id: string; warningText?: string }): Promise<ExecApprovalRegistration>;
  waitDecision(input: {
    id: string;
  }): Promise<{ decision: string | null; terminalReason?: string }>;
};
