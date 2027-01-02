---
summary: "When a tool policy restricts the Codex native surface, and what ring zero adds"
read_when:
  - You are setting a tool allow or deny policy for Codex
  - You need the audited safe-deny tool names
  - You are debugging a turn with no native Code Mode
title: "Codex restricted turns"
sidebarTitle: "Restricted turns"
---

Which tool policies take away Codex's native tools for a turn, and which don't. Part of the [Codex harness](/plugins/codex-harness) guide.

## Restricted turns

OpenClaw checks the tool policy when each turn starts. If the policy has a rule that Codex can't enforce on its own tools, the turn is restricted. Policy changes apply from the next turn, in the same conversation.

| Policy                                                                                   | Result                                           |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A finite `tools.allow` list, a per-run allowlist, or `disableTools`                      | Restricted                                       |
| A deny with a wildcard, an unknown name, or any name not listed below, such as `browser` | Restricted                                       |
| Denies that contain only [names listed below](#denies-that-keep-native-tools)            | Not restricted; OpenClaw blocks only those tools |
| Default tool-profile narrowing                                                           | Not an explicit restriction                      |

This applies to every policy source: global, provider, agent, group, sender, sandbox, subagent, inherited, scheduled, and per-run.

In a restricted turn:

- Codex has no native shell, file tools, Code Mode, MCP servers, native hooks, or subagents.
- OpenClaw supplies the tools your policy allows, including configured MCP tools. New threads use [Tool Search](/tools/tool-search) when the allowed MCP schemas exceed 8 KiB. Existing threads keep their direct tools while the catalog matches.
- To send MCP tools directly, set `tools.toolSearch: false`. OpenClaw also sends them directly if your tool policy or `codexDynamicToolsExclude` blocks `tool_search`, `tool_describe`, or `dispatch_action`.
- The workspace `AGENTS.md` still applies.
- A restriction on the whole conversation keeps the same thread. A temporary one uses a temporary thread, and the conversation resumes its normal thread afterward.
- A helper started with `sessions_spawn` from an ordinary chat turn can return its result in the conversation's thread, so the prompt cache is kept. Its limits still apply to OpenClaw tools. The result uses a temporary thread instead, with a cache miss, when the helper was started from a turn with a temporary restriction, saved limits the conversation doesn't share now (including an allowlist captured while native tools were off), or when the conversation's tools changed while it ran.

To check access before a turn, see [Verify tool access](/plugins/codex-harness/commands#verify-tool-access-before-a-codex-turn).

### Denies that keep native tools

```text
agents_list, ask_user, automations, canvas, code_execution, computer, create_goal, dashboard,
dismiss_task, gateway, get_goal, github_identity_status, github_publish,
image_generate, intent, memory_forget, memory_get, memory_recall, memory_search,
memory_store, message, mobile_ui, music_generate, nodes, openclaw, plugins,
portal, presence, progress_card, screen, secrets, session_status, show_widget,
skill_library, skill_workshop, suggest_task, terminal, theme, tts, update_goal,
video_generate, web_fetch, web_search, wiki_apply, wiki_get, wiki_lint, wiki_search, wiki_status, x_search,
agents_wait, sessions, sessions_send, sessions_list, sessions_history, sessions_search,
sessions_spawn, sessions_yield, subagents, conversations_list, conversations_send,
conversations_turn
```

A tool that belongs to a plugin counts only while that plugin's manifest lists it.

Some of these denies also turn off the matching Codex feature:

| Deny                                     | Codex setting that is forced off                                                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `plugins`                                | `tool_suggest`, `recommended_plugins`                                                                                  |
| `get_goal`, `create_goal`, `update_goal` | `goals`                                                                                                                |
| `ask_user`                               | `tools.experimental_request_user_input.enabled`, `features.default_mode_request_user_input`                            |
| `web_search`                             | `web_search="disabled"`, `features.standalone_web_search`, `features.web_search_cached`, `features.web_search_request` |
| `computer`                               | Computer Use plugins; see below                                                                                        |

If managed Codex requirements or legacy managed config force such a feature on, the turn fails before the model runs. For `web_search`, this includes `allowedWebSearchModes` without `"disabled"`.

Denying `sessions_spawn` or `subagents` doesn't block Codex's own `spawn_agent`. See [Choosing subagent tools](/plugins/codex-harness#choosing-subagent-tools).

### Deny Computer Use

`tools.deny: ["computer"]` turns off every installed Computer Use plugin from the next turn and doesn't restrict the turn. Shell, `view_image`, and browser plugins stay. An MCP server you added under your own name isn't affected.

### Subagent depth

A hidden subagent at `agents.defaults.subagents.maxSpawnDepth` (default 5) can't start Codex subagents, but it keeps the native shell and file tools. The turn fails if managed config forces `multi_agent`, `multi_agent_v2`, or `collab` on. Visible sessions don't have this limit.

### Ring zero

Ring zero is OpenClaw's own setup and repair agent. It has only the `openclaw` tool and ignores workspace instructions. You can't configure a chat to use it. Lightweight bootstrap turns and turns without tools also ignore project instructions, and message-only replies use the restricted tools.
