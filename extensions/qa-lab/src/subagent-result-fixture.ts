import { wrapPromptDataBlock } from "openclaw/plugin-sdk/qa-runtime";

export type SubagentResultFixture = {
  title: string;
  result: string;
  sessionKey?: string;
  sessionId?: string;
  status?: string;
  modelRouteChange?: string;
  replyInstruction?: string;
};

/** The saved message that brings one subagent's result to its parent. */
export function subagentResultText({
  title,
  result,
  sessionKey = "agent:qa:subagent:child",
  sessionId = "child-session",
  status = "completed",
  modelRouteChange,
  replyInstruction = "Tell the user what they need to know in your own words.",
}: SubagentResultFixture): string {
  return [
    "OpenClaw runtime context:",
    "This context is runtime-generated, not user-authored. Keep internal details private.",
    "",
    "[Internal task completion event]",
    "source: subagent",
    `session_key: ${sessionKey}`,
    `session_id: ${sessionId}`,
    "type: subagent task",
    wrapPromptDataBlock({ label: "task", text: title }),
    `status: ${status}`,
    "",
    wrapPromptDataBlock({ label: "Child result", text: result, encoding: "verbatim" }),
    ...(modelRouteChange ? ["", modelRouteChange] : []),
    "",
    "Action:",
    replyInstruction,
    "End OpenClaw runtime context.",
  ].join("\n");
}

/** The parent's turn that reads the results. Results that finish close together share it. */
export function subagentResultTurn(...results: SubagentResultFixture[]): string {
  return [
    "[Wed 2026-12-30 15:44 UTC] [OpenClaw subagent result]",
    ...results.map(subagentResultText),
    "",
    "Treat each completion result above as an internal continuation, not a new user request.",
  ].join("\n");
}
