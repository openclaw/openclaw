import type { QuestionWaitAnswerResult } from "../../../packages/gateway-protocol/src/schema/questions.js";
import type { GatewayQuestionCall } from "../tools/gateway-question-lifecycle.js";
import type { PreparedQuestionAnswerAuthority } from "./host-private-capabilities.js";
import type { AgentHarnessUserInputQuestion } from "./user-input-types.js";

type PendingAgentGatewayQuestion = {
  kind: "gateway";
  questionId: string;
  sessionKey: string;
  answerAuthority?: PreparedQuestionAnswerAuthority;

  questions: readonly AgentHarnessUserInputQuestion[];
  gatewayCall: GatewayQuestionCall;
  supportsSourceBound: boolean;
  registration: Promise<unknown>;
  rejectRegistration: (error: unknown) => void;
  attachRegistration: (promise: Promise<unknown>) => void;
  answer?: Promise<QuestionWaitAnswerResult>;
  cancelRequested: boolean;
  onCancel?: (resolvedBy: string) => void;
  isAskUser?: boolean;
  resolving: boolean;
};

type PendingAgentSecretInput = {
  kind: "secret";
  sessionKey: string;
  answerAuthority?: PreparedQuestionAnswerAuthority;
  resolving: boolean;
  settle: (text?: string) => boolean;
};

export type PendingAgentQuestion = (PendingAgentGatewayQuestion | PendingAgentSecretInput) & {
  channelAnswerScope?: string;
};
