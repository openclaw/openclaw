import type { AgentPromptSurfaceKind } from "../plugins/types.js";
import { buildOpenClawToolFallbackText } from "./prompt-surface.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";

type SystemPromptToolListParams = {
  visibleTools: ReadonlyMap<string, string>;
  availableTools: ReadonlySet<string>;
  codeModeActive?: boolean;
  promptSurface: AgentPromptSurfaceKind;
  acpSpawnRuntimeEnabled: boolean;
};

export type McpServerInstruction = {
  server: string;
  instructions: string;
};

export function buildSystemPromptToolLines(params: SystemPromptToolListParams): string[] {
  const { visibleTools, availableTools, promptSurface, acpSpawnRuntimeEnabled } = params;
  const coreToolSummaries: Record<string, string> = {
    read: "Read files",
    write: "Write files",
    edit: "Exact file edits",
    apply_patch: "Patch files",
    grep: "Search file contents",
    find: "Find files by glob",
    ls: "List directories",
    exec: params.codeModeActive
      ? "Run JavaScript Code Mode; call exact catalog tools from code"
      : promptSurface === "cli_backend"
        ? "Run shell on configured exec target"
        : "Run shell; pty for TTY CLIs",
    process: "Control background exec",
    web_search: "Web search",
    web_fetch: "Fetch/extract URL",
    browser: "Control browser",
    screen: "Drive operator web UI",
    theme: "List, select, and create appearance themes",
    terminal: "Manage operator-opened terminals (never open shells; input follows exec policy)",
    canvas: "Present/hide/navigate Canvas",
    nodes: "Paired node status/control/media",
    [AUTOMATIONS_TOOL_NAME]: "Schedule/wake automations (call it automations, never cron)",
    message: "Message/channel actions",
    conversations_list: "List exact external conversation addresses",
    conversations_send: "Send directly to an external conversation",
    conversations_turn: "Send and wait for one correlated external reply",
    openclaw: "Gateway restart/system setup/config",
    gateway: "Read this Gateway's config/schema; owner-only update/restart",
    agents_list: acpSpawnRuntimeEnabled
      ? "List allowed OpenClaw subagent ids; not ACP ids"
      : "List allowed subagent ids",
    sessions_list: "List visible sessions; filters/last",
    sessions_history: "Read visible session/subagent history",
    sessions_search: availableTools.has("sessions_history")
      ? "Search past sessions; use sessionKey with sessions_history"
      : "Search past sessions",
    sessions_send: "Message other session/subagent",
    sessions_spawn: acpSpawnRuntimeEnabled
      ? `Spawn subagent/ACP (ACP ids from acp.allowedAgents${availableTools.has("agents_list") ? ", not agents_list" : ""})`
      : "Spawn subagent",
    sessions_yield: "End turn; await subagent events",
    continue_work:
      "Ask for a later turn here, even if this reply is quiet. Asking doesn't end this turn.",
    continue_delegate:
      "Hand off a task; choose an announcement, a quiet return, or a quiet return with a turn request.",
    request_compaction: "Summarize older context after this turn.",
    subagents: "Subagent status/cancel",
    session_status: "Session/model/usage/time/status; model override",
    skill_workshop: "Author reusable skills",
    skill_library: "Author personal-library skills",
    view_image: "",
    image_generate: "Generate/edit images",
  };

  const toolOrder = Object.keys(coreToolSummaries);
  const summaries: Record<string, string> = {
    ...coreToolSummaries,
    wait: "Resume a suspended Code Mode exec",
    image: "Analyze images",
  };

  const extraTools = [...visibleTools.keys()].filter((tool) => !toolOrder.includes(tool));
  const enabledTools = toolOrder.filter((tool) => visibleTools.has(tool));
  return [...enabledTools, ...extraTools.toSorted()].map((tool) => {
    const summary = summaries[tool];
    const name = visibleTools.get(tool) ?? tool;
    return summary ? `- ${name}: ${summary}` : `- ${name}`;
  });
}

export function buildSystemPromptToolingSection(params: {
  includeToolGuidance: boolean;
  toolLines: string[];
  toolSchemaDirectoryPrompt?: string;
  promptSurface: AgentPromptSurfaceKind;
  availableTools: ReadonlySet<string>;
  webSearchUnconfigured?: boolean;
  controlUiLinkBase?: string | null;
  mcpServerInstructions?: readonly McpServerInstruction[];
}): string[] {
  const {
    includeToolGuidance,
    toolLines,
    toolSchemaDirectoryPrompt,
    promptSurface,
    availableTools,
    mcpServerInstructions = [],
  } = params;
  return [
    ...(includeToolGuidance
      ? [
          "## Tooling",
          "Tools allowed by policy. Call each by its exact name.",
          toolLines.length > 0
            ? toolLines.join("\n")
            : buildOpenClawToolFallbackText({
                surface: promptSurface,
              }),
          ...(toolSchemaDirectoryPrompt
            ? ["", "### Deferred Tool Schemas", toolSchemaDirectoryPrompt]
            : []),
          "A Tools section in AGENTS.md guides usage. It never makes a tool available.",
          ...(availableTools.has("web_fetch")
            ? [
                "Provider-hosted web tools cannot reach internal URLs. Use OpenClaw's `web_fetch` for localhost, private networks, and tailnet hosts (*.ts.net, 100.64.0.0/10) when fetch policy permits; report a policy denial.",
              ]
            : []),
          ...(mcpServerInstructions.length > 0
            ? [
                "",
                "## MCP Server Instructions",
                "Each MCP server published this guidance for its own tools.",
                ...mcpServerInstructions.flatMap((entry) => [
                  `### ${entry.server}`,
                  entry.instructions,
                ]),
              ]
            : []),
        ]
      : []),
    ...(params.webSearchUnconfigured && !availableTools.has("web_search")
      ? [
          params.controlUiLinkBase === null
            ? "`web_search` is unavailable until web search is configured. If the user needs search, direct them to run `openclaw configure --section web`."
            : `\`web_search\` is unavailable until web search is configured. If the user needs search, direct them to the Control UI Plugins page${params.controlUiLinkBase ? ` (${params.controlUiLinkBase}/plugins?category=web&capabilities=web-search)` : ""} to choose a web search plugin. For this setup suggestion, do not recommend a specific plugin or offer an install card. If the user explicitly asks to install a named plugin, follow the normal install flow. Terminal alternative: \`openclaw configure --section web\`.`,
        ]
      : []),
  ];
}
