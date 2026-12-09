import { lazy } from "solid-js";
import "../../../styles/chat/skill-learned-notice.css";
import { AgentRunFrame } from "./chat-agent-run-frame.tsx";
import { ActivityGroup, MessageGroup } from "./chat-message-group-view.tsx";
import { StreamGroup, UnplacedSubagentWait } from "./chat-message-stream-view.tsx";
import { ChatNotice } from "./chat-notice-view.tsx";
import { RealtimeTalkConversation } from "./chat-realtime-controls.tsx";
import { WorkGroupSummary } from "./chat-work-group-summary.tsx";
import { ChatTranscriptStatus } from "./chat-working-indicator.tsx";

export const nativeRows = {
  "system-events": lazy(() => import("./chat-system-events.tsx"), { export: "ChatSystemEvents" }),
  group: MessageGroup,
  activity: ActivityGroup,
  stream: StreamGroup,
  work: WorkGroupSummary,
  frame: AgentRunFrame,
  wait: UnplacedSubagentWait,
  status: ChatTranscriptStatus,
  divider: lazy(() => import("./chat-divider.tsx"), { export: "ChatDivider" }),
  notice: ChatNotice,
  realtime: RealtimeTalkConversation,
  typing: lazy(() => import("./chat-typing-indicator.tsx"), { export: "ChatTypingIndicator" }),
};

export type NativeTranscriptView = {
  [Kind in keyof typeof nativeRows]: { kind: Kind } & Parameters<(typeof nativeRows)[Kind]>[0];
}[keyof typeof nativeRows];
