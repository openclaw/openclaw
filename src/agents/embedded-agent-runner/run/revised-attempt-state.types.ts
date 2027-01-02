import type { BlockReplyPayload } from "../../embedded-agent-payloads.js";
import type { ToolEffectReceipt } from "../../tool-effect-receipt.js";
import type { ToolErrorSummary } from "../../tool-error-summary.js";

export type ToolTerminalObserver = (observation: {
  toolCallId?: string;
  toolName: string;
  arguments?: unknown;
  result?: unknown;
  meta?: string;
  executionStarted?: boolean;
  replaySafe?: boolean;
  outcome: "success" | "failure";
  failure?: Omit<ToolErrorSummary, "toolName" | "meta" | "mutatingAction">;
  nativeMutation?: {
    mutatingAction: boolean;
    replaySafe: boolean;
  };
  ownerMutation?: {
    ownerKey: string;
  };
}) => {
  lastToolError?: ToolErrorSummary;
  executionStarted: boolean;
  executedArguments?: Record<string, unknown>;
  sideEffectEvidence: boolean;
  effectReceipt: ToolEffectReceipt;
};

export type RevisedAttemptState = {
  instruction?: string;
  lastToolError?: ToolErrorSummary;
  observeToolTerminal?: ToolTerminalObserver;
  pendingToolMedia?: BlockReplyPayload | null;
  toolAutoDeliveryMediaUrls?: string[];
};
