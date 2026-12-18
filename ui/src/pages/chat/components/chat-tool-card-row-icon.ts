import type { IconName } from "../../../components/icon-data.ts";
import type { ToolCallView } from "../../../lib/chat/tool-call-view.ts";

const TOOL_ROW_ICONS: Partial<Record<ToolCallView["kind"], string>> = {
  command: "squareTerminal",
  read: "fileText",
  edit: "pencil",
  write: "fileCode",
  search: "search",
  fetch: "globe",
};

const operationIconPrefixes: ReadonlyArray<readonly [string, IconName]> = [
  ["workboard_", "kanban"],
  ["knowledge_", "book"],
  ["feishu_", "fileText"],
  ["codex_", "squareTerminal"],
  ["wiki_", "book"],
  ["memory_", "brain"],
  ["visitor_", "userPlus"],
];

const operationIcons = new Map<string, IconName>([
  ["openclaw", "settings"],
  ["structured_output", "braces"],
  ["dispatch_action", "zap"],
  ["tool_call", "puzzle"],
  ["tool_call_update", "puzzle"],
  ["autoreview", "fileDiff"],
  ["github_read", "github"],
  ["github_search", "github"],
  ["llm-task", "braces"],
  ["lobster", "workflow"],
  ["mcp_events", "activity"],
  ["node_inference", "server"],
  ["onepassword", "key"],
  ["personal_instructions", "fileText"],
  ["intent", "brain"],
  ["local_image", "image"],
  ["discussion", "messageSquare"],
  ["facetime_call", "audioLines"],
  ["google_meet", "users"],
  ["slack_huddles", "users"],
  ["talk_voice", "audioLines"],
  ["teams_meetings", "users"],
  ["voice_call", "audioLines"],
  ["whatsapp_call", "messageCircle"],
  ["whatsapp_login", "messageCircle"],
  ["zalouser", "messageCircle"],
  ["zoom_meetings", "users"],
  ["facetime_end_call", "audioLines"],
  ["openclaw_end_call", "audioLines"],
  ["x_search", "search"],
  ["theme", "pipette"],
  ["portal", "panelsTopLeft"],
  ["canvas", "panelsTopLeft"],
  ["show_widget", "layoutDashboard"],
  ["deep_research", "search"],
  ["firecrawl_search", "globe"],
  ["firecrawl_scrape", "globe"],
  ["tavily_search", "globe"],
  ["tavily_extract", "globe"],
  ["code_execution", "search"],
  ["crabbox", "box"],
  ["diffs", "fileDiff"],
  ["file_fetch", "file"],
  ["dir_list", "file"],
  ["dir_fetch", "file"],
  ["file_write", "file"],
  ["qa_restart_wait", "bug"],
  ["qa_restart_unsafe_probe", "bug"],
  ["decision_evaluate", "scale"],
  ["sessions_create", "messageSquarePlus"],
  ["sessions_list", "messageCircle"],
  ["sessions_history", "messageCircle"],
  ["conversations_list", "messageCircle"],
  ["conversations_turn", "messageCircle"],
  ["github_identity_status", "github"],
  ["session_project", "folder"],
  ["sessions_yield", "clock"],
  ["suggest_task", "listTodo"],
  ["dismiss_task", "listTodo"],
  ["agents_list", "bot"],
  ["skill_workshop", "book"],
]);

export function toolCardRowIcon(kind: ToolCallView["kind"], name: string) {
  const kindIcon = TOOL_ROW_ICONS[kind];
  if (kindIcon) {
    return kindIcon;
  }
  const normalized = name.trim().toLowerCase();
  const exact = operationIcons.get(normalized);
  if (exact) {
    return exact;
  }
  return operationIconPrefixes.find(([prefix]) => normalized.startsWith(prefix))?.[1];
}
