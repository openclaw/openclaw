---
summary: "Codex side questions, instructions, context, media generation, and delivery"
read_when:
  - You need to know how instructions and context reach a Codex turn
  - You are debugging Codex media generation or delivery
title: "Codex instructions, context, and media"
sidebarTitle: "Instructions and media"
---

How instructions, context, and media move through a Codex harness turn. Part of the [Codex harness](/plugins/codex-harness) guide; see also [Codex runtime behavior](/plugins/codex-harness/runtime-behavior).

## Instructions and context

Successful `/btw` side questions report aggregate usage to reply usage hooks
and, with diagnostics, `model.usage` events, including cache reads and writes
and every completed model call; replayed response IDs count once. The main
session's usage and context snapshot are unchanged.

Read-only session forks reuse the parent's prepared thread and turn settings.
On managed inference routes they replay the last request's exact instructions,
tool schemas, and input prefix, then the parent response and side question. If
reconstructed history no longer matches, native history wins without
guaranteed cache reuse. Snapshots share a 32 MiB least-recently-used budget;
an evicted or oversized snapshot, or a WebSocket continuation referencing
server-side context, falls back to native reconstruction. Retained OpenClaw
instruction text is capped at 256 KiB per thread and 256 threads per route.
Forks never extend the parent's authority: each uses the side request's
authorization, native tools are denied through the PreToolUse relay, hosted
search is disabled, and replays use `tool_choice: "none"`.

For native connected apps, Codex owns the final per-thread app and tool policy.
OpenClaw caches a runtime-and-workspace-scoped `plugin/installed` snapshot,
admits only explicitly allowed, ownership-proven apps on a deny-by-default
thread, and verifies the thread with one `app/installed` request. Missing,
disabled, or non-callable apps produce one warning. The check finishes before
history injection or binding; on failure, provisional threads are deleted or
unsubscribed, and the connection is retired if cleanup is unconfirmed. An
explicitly disabled workspace plugin stays denied despite account-wide app
access.

Prompt routing follows the selected runtime. Native Codex turns get app-server
developer instructions; an explicit OpenClaw compatibility route keeps the
OpenClaw system prompt. Native threads run with `personality: "none"` so
workspace personality files and agent identity stay authoritative. A
policy-restricted turn without a native filesystem carries the bounded
workspace `AGENTS.md` snapshot as thread developer instructions; lightweight,
ring-zero, message-only, and tool-disabled turns suppress project docs.

Thread developer instructions carry OpenClaw runtime guidance, skill catalogs,
shared persona files, memory-provider instructions, tool-routed `MEMORY.md`
guidance, and, for managed sessions,
[capability-aware collaboration guidance](/plugins/codex-harness/permissions),
so they stay in the cached prefix and native children inherit them. With an
OpenClaw-managed direct stdio app-server, including a Desktop executable for
Computer Use, a private inference relay appends parent-only context to each
request: a selected `users/<profile-id>/USER.md` overlay, cron policy, plugin
system context, and per-turn conversation context, within a 256 KiB limit. It
is not written to native history or inherited by subagents. Plugin
`before_prompt_build` context is prepared per turn without reloading the
thread; `systemPrompt` replacements stay thread policy. Active `BOOTSTRAP.md`
and, without memory tools, bounded `MEMORY.md` travel as turn input references,
resent on a new thread, cold resume, native compaction, content change, or
after prompt fitting dropped them. The memory plugin sees the full tool set,
including deferred plugin tools.

Custom commands, Desktop proxy attachments, external Unix/WebSocket
connections, non-OpenAI providers, custom endpoints, unsupported accounts,
locked upstreams, and `features.respect_system_proxy` profiles use the thread
developer carrier and omit the personal overlay. Relay requests use the
Gateway's HTTP(S) proxy and TLS settings; native network and account settings
are unchanged. Existing history is not scrubbed. See
[workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files).

Trajectory `context.compiled`, `/context`, `llm_input`, and context-engine
history budgets count OpenClaw base and thread instructions, plus a managed
parent turn's registered inference context. Codex additions such as
`model_instructions_file` are not counted, and this projection is never sent to
Codex.

Delivery mode and the message target requirement arrive as compact context
before each user turn and supersede earlier delivery guidance, so switching
reply modes keeps the static prompt unchanged. Without the message tool on a
message-tool-only turn, final text stays private to the workflow. When
`openclaw_direct.sessions_yield` is available, the parent is told to end its
turn when a child's result should arrive later; native `wait_agent` is for an
intentional same-turn wait, not polling.

Background dynamic-tool launches count as potential side effects, so recovery
does not repeat an accepted background task. Tool-schema repairs keep literal
names, including `__proto__`, and the same required fields and constraints.

For a [managed GitHub identity](/gateway/config-tools#tools.github),
`gateway_exec` uses OpenClaw's launch-bound credential binding. Native shell
gets only the non-secret `GH_CONFIG_DIR` and a token-clearing overlay, so a
missing or tokenless profile can fall back to the OS keyring. Use
`gateway_exec` when managed GitHub credentials are required.

## Media and delivery

OpenClaw owns media delivery and provider selection. Image, video, music, PDF,
TTS, and media understanding use settings such as
`agents.defaults.mediaModels.image`, `agents.defaults.mediaModels.video`,
`pdfModel`, and `tts`. Text, media, approvals, and messaging-tool output use
the normal delivery path. A native image-generation item with a `savedPath` is
forwarded through reply media even without assistant text. Sending an
attachment suppresses only the matching generated image on the same
destination, and internal UI replies do not add a second copy.
