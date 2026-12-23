import { ANTHROPIC_HOSTED_FETCH_GUIDANCE } from "../../packages/ai/src/providers/anthropic-hosted-fetch.js";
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

const TOOLING_FOOTER =
  "A Tools section in AGENTS.md guides usage. It never makes a tool available.";
const LOCAL_FETCH_GUIDANCE =
  "Provider-hosted web tools cannot reach internal URLs. Use OpenClaw's `web_fetch` for localhost, private networks, and tailnet hosts (*.ts.net, 100.64.0.0/10) when fetch policy permits; report a policy denial.";
const HOSTED_FETCH_FOOTER = TOOLING_FOOTER + "\n" + ANTHROPIC_HOSTED_FETCH_GUIDANCE;

export function localFetchToolingPrompt(
  prompt: string | undefined,
  local: boolean,
): string | undefined {
  if (!prompt) {
    return prompt;
  }
  const section = prompt.indexOf(
    "## Tooling\nTools allowed by policy. Call each by its exact name.",
  );
  if (section < 0) {
    return prompt;
  }
  const footer = prompt.indexOf(HOSTED_FETCH_FOOTER, section);
  const end = prompt.indexOf("\n## ", section);
  if (footer < 0 || (end >= 0 && footer >= end)) {
    return prompt;
  }
  const replacement = local ? TOOLING_FOOTER + "\n" + LOCAL_FETCH_GUIDANCE : TOOLING_FOOTER;
  return prompt.slice(0, footer) + replacement + prompt.slice(footer + HOSTED_FETCH_FOOTER.length);
}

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
  hostedWebFetch?: boolean;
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
          TOOLING_FOOTER,
          ...(params.hostedWebFetch
            ? [ANTHROPIC_HOSTED_FETCH_GUIDANCE]
            : availableTools.has("web_fetch")
              ? [LOCAL_FETCH_GUIDANCE]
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
          "`web_search` is unavailable until web search is configured: `openclaw configure --section web` or Settings → Ask OpenClaw.",
        ]
      : []),
  ];
}
