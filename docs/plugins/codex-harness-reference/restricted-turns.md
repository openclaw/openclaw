---
summary: "When a tool policy restricts the Codex native surface, and what ring zero adds"
read_when:
  - You are setting a tool allow or deny policy for Codex
  - You need the audited safe-deny tool names
  - You are debugging a turn with no native Code Mode
title: "Codex restricted turns"
sidebarTitle: "Restricted turns"
---

Which tool policies push a Codex turn onto the restricted native surface. Part of the [Codex harness reference](/plugins/codex-harness-reference); [Where each section moved](/plugins/codex-harness-reference#where-each-section-moved) lists every section.

## Restricted turns

The Codex harness evaluates the effective tool policy when each turn starts. It
marks the turn policy-restricted when any explicit policy would otherwise leave
a Codex-native capability outside the OpenClaw policy boundary. Changes apply
when the next turn starts, including in an existing conversation; they do not
revoke the policy of a turn already in progress.

Restriction sources include global, provider, agent, group, sender, sandbox,
subagent, inherited, scheduled/runtime, and per-run tool policies. A finite
allowlist always restricts the native surface. A deny list restricts it when an
expanded entry is unknown or absent from the audited safe-deny set; this includes
wildcards and tool groups containing any unsafe entry. `disableTools` becomes an
empty per-run allowlist and therefore also restricts the native surface. Default
tool-profile narrowing is not an explicit restriction and does not activate this
mode.

An unrestricted CLI parent's finite MCP transport catalog is not a child tool
policy. Its Codex children keep their native MCP servers and apps. Explicit
runtime grants and inherited tool restrictions still restrict the native surface.

The current audited safe-deny names are:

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

A policy containing only those denies stays on the normal Codex native surface;
the harness applies the named OpenClaw denial directly. Any other deny uses
the restricted surface. For example, `tools.deny: ["browser"]`
restricts the native surface because `browser` is not in the audited set.

Denying `computer` removes Codex Computer Use and keeps the turn unrestricted.
OpenClaw does not set up Computer Use for that turn and disables every installed
Computer Use plugin (the configured plugin and the legacy and unified plugins,
including installs from the remote plugin catalog) for the thread. Shell,
`view_image`, and browser plugins such as chrome-internal, which shares the
`node_repl` MCP server name, stay available. A change to the deny applies from
the next turn: the harness resumes the existing thread with the new plugin
settings. When legacy managed config pins one of those plugins on, the turn fails
before inference instead of re-enabling it. An MCP server that you add under your
own name is yours and is not affected.

Plugin-owned names must also be present in the current plugin manifest metadata.
For example, denying Memory Core `intent` blocks that tool without disabling
hosted apps such as GitHub. The same applies to the audited LanceDB and Memory
Wiki tools above; they operate on OpenClaw-owned memory stores, not Codex native
memory. Plugin ownership alone does not make a denial safe: unknown names and
unaudited plugin tools still use the restricted surface.

OpenClaw admin, credential, UI, status, session, conversation, and delegation-tool
denies alone do not remove native Codex tools. `screen` controls the OpenClaw
operator UI layout. `nodes` and `mobile_ui` reach OpenClaw paired devices, and
`presence` reads Gateway presence; Codex has no native counterpart for them.
Browser (`browser`) tools remain outside the audited
set. Denying `plugins` denies OpenClaw's plugin-management tool and enforces
that Codex's plugin-discovery features (`tool_suggest`, `recommended_plugins`)
stay disabled without disabling unrelated hosted apps or MCP servers. Denying
goal tools (`get_goal`, `create_goal`, `update_goal`) enforces that Codex native
`goals` stays disabled. Denying `ask_user` disables Codex native user-input
questions (`tools.experimental_request_user_input.enabled=false` and
`features.default_mode_request_user_input=false`) and suppresses native
question guidance. Denying `web_search` sets `web_search="disabled"` and turns
off `features.standalone_web_search`, `features.web_search_cached`, and
`features.web_search_request`, rotating an existing search-enabled thread onto a
disabled configuration. When a goal, plugin-management, `ask_user`, or
`web_search` deny applies, managed Codex requirements (including
`allowedWebSearchModes` excluding `"disabled"`) or legacy managed config that
pin the corresponding Codex feature or setting on make the turn fail before
inference instead of re-enabling it.

Denying `sessions_spawn` or `subagents` blocks those OpenClaw tools, not Codex's
native `spawn_agent` or cross-thread tools.

A hidden spawned subagent loses native delegation when its depth reaches
`agents.defaults.subagents.maxSpawnDepth` (default: 5). The harness resolves its
stored spawn depth against the current configuration, not its role at creation.
At that boundary, OpenClaw sets `agents.enabled=false`, `features.multi_agent=false`,
and `features.multi_agent_v2=false`. Native shell and file tools remain available.
Managed requirements or legacy managed config that pin `multi_agent`,
`multi_agent_v2`, or the `collab` alias on make a leaf turn fail before inference.

This depth restriction persists across turns without making them transient.
Leaf children keep and reuse their Codex thread binding. Hidden children below
the cap keep native delegation. Visible spawned sessions do not get this depth
restriction or the built-in hidden-subagent denies, though other policies can
still restrict their native tools.

Turns with an explicit native-tool deny, finite allowlist, or other unsafe
restriction also lose native collaboration. Unrestricted turns keep Codex's own
multi-agent default. See [Choosing subagent tools](/plugins/codex-harness#choosing-subagent-tools)
to select native delegation, OpenClaw delegation, or both.

Policy-restricted turns have no Codex environment selection or native Code Mode.
OpenClaw disables inherited and configured MCP servers, attests that they remain
disabled, disables native hook relays, and applies the effective policy to its
dynamic tools. Compatible conversation-wide restrictions keep one native Codex
thread. A temporary restriction uses a transient thread and preserves any
existing conversation binding for later resume. Run-owned additive plugin grants
also use a transient thread even when native tools remain enabled. Scheduled
requests without an effective policy change keep the ordinary conversation. See
[Restricted turns and ring zero](/plugins/codex-harness/configuration#restricted-turns-and-ring-zero)
for policy changes and replacement behavior.

Ring zero is not a configurable policy profile. It is the host-scoped system
agent path used by OpenClaw setup and repair flows. The host must activate the
system-agent authority and provide the exact single-tool allowlist
`["openclaw"]`. Ring zero applies the restricted tool surface plus host-authored
base instructions and zero project-document budget. It also suppresses
OpenClaw's `AGENTS.md` developer-instruction carrier, so ambient workspace
instructions cannot enter the setup/repair turn.

Message-only source replies also use the restricted tool surface. Lightweight
bootstrap turns and tool-disabled internal turns additionally set the project-
document budget to zero. These modes are separate inputs even when their final
thread configuration overlaps.

For supported checks before inference, see
[Codex pre-turn verification](/plugins/codex-harness/commands#verify-tool-access-before-a-codex-turn).
