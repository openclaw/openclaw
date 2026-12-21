export type ReplyExpectation = "required" | "optional" | "result-required";

export type ReplyCompletionEvidence =
  | "ready"
  | "delivered"
  | "pending"
  | "blocked"
  | "empty"
  | "silent";

export type ReplyCompletion = {
  readonly expectation: ReplyExpectation;
  readonly outcome: ReplyCompletionEvidence | "missing";
  // A settled tool batch may end without a final; this does not attest delivery or silence.
  readonly intentionalTerminalCompletion?: "tool-batch";
};
