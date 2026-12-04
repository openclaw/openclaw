/** Shared model-facing sentences. Callers select only the facts they know. */
const returnAnswer = "Return your answer to OpenClaw in your final response";
const returnAnswerWithoutPosting = `${returnAnswer}; don't claim it was posted.`;

export const chatReply = {
  automatic:
    "OpenClaw posts your final response to this chat automatically unless you already posted the completed reply here.",
  toolOnly: "OpenClaw does not post your final response to this chat automatically.",
  requiresTool: "Posting a text reply here requires the `message` tool.",
  send: "To post a text reply here, you MUST use `message(action=send)`.",
  unavailable: `You can't post to this chat on this turn because the \`message\` tool is unavailable. ${returnAnswerWithoutPosting}`,
  returnAnswer: `${returnAnswer}. Include all pending answers.`,
  returnAnswerWithoutPosting,
  separate: "If you need to send a separate message, specify its `target`.",
  override: "Follow this turn's delivery instructions if they differ.",
  update:
    "Use `message(action=send, final=false)` for chat updates and mid-task answers, then continue working.",
  finish: "Finish the work and include all pending answers before a final send.",
  reaction:
    "If a reaction is the complete reply, add it to the current message with `message(action=react, final=true)` only if permitted.",
  after: "Do not expect another model step after confirmed final delivery.",
  dedup: "You MUST NOT repeat a reply already delivered here.",
  other: "Sending elsewhere does not answer this chat.",
  omission:
    "For solo sends, omitting `final` means `final=true` unless this turn explicitly says omission means `final=false`.",
  explicitTarget: "Specify `target` on every send this turn.",
  unknownTarget:
    "Specify `target` if there is no default destination or you are sending somewhere else.",
} as const;
