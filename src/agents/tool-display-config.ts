import type { ToolDisplaySpec as ToolDisplaySpecBase } from "./tool-display-common.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";

type ToolDisplaySpec = ToolDisplaySpecBase & {
  icon: string;
};

export type ToolDisplayConfig = {
  version: number;
  fallback: ToolDisplaySpec;
  tools: Record<string, ToolDisplaySpec>;
};

function displayTool(icon: string, title: string) {
  return { icon, title };
}

export const TOOL_DISPLAY_BASE = {
  version: 1,
  fallback: { icon: "puzzle" },
  tools: {
    bash: displayTool("squareTerminal", "Bash"),
    computer: displayTool("monitor", "Computer"),
    mobile_ui: displayTool("monitorSmartphone", "Mobile UI"),
    screen: displayTool("monitor", "Screen"),
    theme: displayTool("palette", "Theme"),
    terminal: displayTool("squareTerminal", "Terminal"),
    portal: displayTool("globe", "Portal"),
    process: displayTool("squareTerminal", "Process"),
    gateway_process: displayTool("squareTerminal", "Background Shell"),
    read: displayTool("fileText", "Read"),
    write: displayTool("edit", "Write"),
    edit: displayTool("penLine", "Edit"),
    personal_instructions: displayTool("penLine", "Personal Instructions"),
    presence: displayTool("radio", "Presence"),
    attach: displayTool("paperclip", "Attach"),
    api: displayTool("globe", "API"),
    browser: displayTool("globe", "Browser"),
    canvas: displayTool("image", "Canvas"),
    dashboard: displayTool("layoutDashboard", "Dashboard"),
    nodes: displayTool("monitorSmartphone", "Nodes"),
    cron: displayTool("automations", "Cron"),
    [AUTOMATIONS_TOOL_NAME]: displayTool("automations", "Automations"),
    get_goal: displayTool("target", "Get Goal"),
    create_goal: displayTool("target", "Create Goal"),
    update_goal: displayTool("target", "Update Goal"),
    progress_card: displayTool("listChecks", "Progress Card"),
    ask_user: displayTool("shieldQuestion", "Ask User"),
    secrets: displayTool("key", "Secrets"),
    suggest_task: displayTool("spark", "Suggest Task"),
    dismiss_task: displayTool("trash", "Dismiss Task"),
    skill_workshop: displayTool("wrench", "Skill Workshop"),
    skill_library: displayTool("wrench", "Skill Library"),
    openclaw: displayTool("claw", "OpenClaw"),
    gateway: displayTool("plug", "Gateway"),
    plugins: displayTool("puzzle", "Plugins"),
    exec: displayTool("squareTerminal", "Exec"),
    tool_call: displayTool("wrench", "Tool Call"),
    dispatch_action: displayTool("wrench", "Tool Call"),
    tool_call_update: displayTool("wrench", "Tool Call"),
    session_status: displayTool("barChart", "Session Status"),
    github_publish: displayTool("github", "GitHub Publish"),
    github_identity_status: displayTool("settings", "GitHub Identity Status"),
    session_project: displayTool("layers", "Session Project"),
    sessions: displayTool("layers", "Session Settings"),
    sessions_create: displayTool("layers", "New session"),
    sessions_list: displayTool("layers", "Sessions"),
    conversations_list: displayTool("messageSquare", "Conversations"),
    conversations_send: displayTool("send", "Conversation Send"),
    conversations_turn: displayTool("arrowLeftRight", "Conversation Turn"),
    knowledge_record: displayTool("fileText", "Knowledge Record"),
    knowledge_remember: displayTool("brain", "Knowledge Remember"),
    sessions_send: displayTool("send", "Session Send"),
    sessions_history: displayTool("fileText", "Session History"),
    sessions_search: displayTool("search", "Session Search"),
    transcripts: displayTool("mic", "Transcripts"),
    sessions_spawn: displayTool("bot", "Sub-agent"),
    agents_wait: displayTool("clock", "Wait for Agents"),
    structured_output: displayTool("fileText", "Structured Output"),
    subagents: displayTool("bot", "Subagents"),
    agents_list: displayTool("users", "Agents"),
    memory_search: displayTool("search", "Memory Search"),
    memory_get: displayTool("brain", "Memory Get"),
    skills_search: displayTool("search", "Skill Search"),
    skills_read: displayTool("fileText", "Skill Read"),
    web_search: displayTool("search", "Web Search"),
    web_fetch: displayTool("globe", "Web Fetch"),
    code_execution: displayTool("braces", "Code Execution"),
    decision_evaluate: displayTool("shieldCheck", "Decision Evaluation"),
    message: displayTool("mail", "Message"),
    apply_patch: displayTool("fileDiff", "Apply Patch"),
    image: displayTool("image", "Image"),
    view_image: displayTool("image", "View Image"),
    image_generate: displayTool("image", "Image Generation"),
    music_generate: displayTool("music", "Music Generation"),
    video_generate: displayTool("play", "Video Generation"),
    pdf: displayTool("fileText", "PDF"),
    sessions_yield: displayTool("pause", "Yield"),
    tts: displayTool("audioLines", "TTS"),
  },
} satisfies ToolDisplayConfig;
