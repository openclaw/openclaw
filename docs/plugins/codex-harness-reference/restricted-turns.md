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

The current audited safe-deny names are:

```text
agents_list, ask_user, automations, canvas, code_execution, create_goal, dashboard,
dismiss_task, gateway, get_goal, github_identity_status, github_publish,
image_generate, intent, memory_forget, memory_get, memory_recall, memory_search,
memory_store, message, music_generate, openclaw, plugins, portal,
progress_card, screen, secrets, session_status, show_widget, skill_library,
skill_workshop, suggest_task, terminal, theme, tts, update_goal,
video_generate, web_fetch, web_search, wiki_apply, wiki_get, wiki_lint, wiki_search, wiki_status, x_search,
agents_wait, sessions, sessions_send, sessions_list, sessions_history, sessions_search,
sessions_spawn, sessions_yield, subagents, conversations_list, conversations_send,
conversations_turn
```

A policy containing only those denies stays on the normal Codex native surface;
the harness applies the named OpenClaw denial directly. Any other deny uses
the restricted surface. For example, `tools.deny: ["nodes"]`
restricts the native surface because `nodes` is not in the audited set.

Plugin-owned names must also be present in the current plugin manifest metadata.
For example, denying Memory Core `intent` blocks that tool without disabling
hosted apps such as GitHub. The same applies to the audited LanceDB and Memory
Wiki tools above; they operate on OpenClaw-owned memory stores, not Codex native
memory. Plugin ownership alone does not make a denial safe: unknown names and
unaudited plugin tools still use the restricted surface.

OpenClaw admin, credential, UI, and status denies alone do not remove native
Codex tools. `screen` controls the OpenClaw operator UI layout; desktop
(`computer`), browser (`browser`), and node (`nodes`, `mobile_ui`) tools remain
outside the audited set. Denying `plugins` denies OpenClaw's plugin-management
tool and enforces that Codex's plugin-discovery features (`tool_suggest`,
`recommended_plugins`) stay disabled without disabling unrelated hosted apps or
MCP servers. Denying goal tools (`get_goal`, `create_goal`, `update_goal`)
enforces that Codex native `goals` stays disabled. Denying `ask_user` disables
Codex native user-input questions (`tools.experimental_request_user_input.enabled=false`
and `features.default_mode_request_user_input=false`) and suppresses native
question guidance. Denying `web_search` sets `web_search="disabled"` and turns
off `features.standalone_web_search`, `features.web_search_cached`, and
`features.web_search_request`, rotating an existing search-enabled thread onto a
disabled configuration.
OpenClaw sets `agents.enabled=false` and turns off `features.multi_agent` and
`features.multi_agent_v2` on every thread it starts or resumes, so
`spawn_agent`, `send_input`, `resume_agent` and the v2 cross-thread tools are
not available; delegation uses `sessions_spawn`. When a session, conversation,
delegation, goal, plugin-management, `ask_user`, or `web_search` deny applies,
managed Codex requirements (including `allowedWebSearchModes` excluding
`"disabled"`) or legacy managed config that pin the corresponding Codex feature
or setting on make the turn fail before inference instead of re-enabling it.
Without such a deny, a managed pin wins and Codex keeps its native tools.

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
