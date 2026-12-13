import type {
  MessagePresentationAction,
  MessagePresentationButton,
} from "../interactive/payload.js";
import type { ExecApprovalDecision } from "./exec-approvals-core.js";

export type ExecApprovalActionDescriptor = {
  decision: ExecApprovalDecision;
  label: string;
  style: NonNullable<MessagePresentationButton["style"]>;
  action?: MessagePresentationAction;
  command: string;
};
