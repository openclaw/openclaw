---
summary: "Delegate work to sub-agents, watch their progress, and find the right reference page"
read_when:
  - You want background or parallel work via the agent
  - You are changing sessions_spawn or sub-agent tool policy
  - You are implementing or troubleshooting thread-bound subagent sessions
  - You are looking for the sub-agent page that matches your task
title: "Sub-agents"
sidebarTitle: "Sub-agents"
---

Your agent can ask other agents to work on separate parts of a task and bring their answers back to your chat. These helpers are called **sub-agents**.

## Delegate a task

Give your agent the material it needs and ask for a specific result. For example, paste two proposals into a chat and ask:

> Ask one sub-agent to compare prices and another to check deadlines. Wait for both, then recommend one proposal and explain the tradeoff.

If your agent has permission to start sub-agents, it can split the work. Each helper needs access to the relevant information and uses additional model tokens. If your agent can’t delegate, ask it to do the comparison itself.

In the original chat, open **Panels** → **Subagents** in the OpenClaw App UI. Select a working or finished helper to read its progress. In chat, you can also use `/subagents list` where commands are available.

A finished helper has stopped working. Your agent may still be waiting for another result or preparing the recommendation. Look for the combined answer in the original chat. If it’s missing, ask your agent which results it received before starting over.

## How sub-agents run

Each sub-agent runs in its own session. By default it starts without your chat history, cannot send messages to your channels, and reports its result back to your agent for review.

Use sub-agents for work that can run in parallel or would keep your agent busy for a long time. For a separate session that you want to return to and steer yourself, ask for one explicitly. Your agent then creates a visible session (`visible: true`), which behaves like any other session in the sidebar.

<Note>
Each sub-agent uses its own context and tokens. To lower cost, set a cheaper
model with `agents.defaults.subagents.model` or a per-agent override, and keep
your main agent on a stronger one.
</Note>

### Watch progress

**Panels** → **Subagents** in the parent chat lists working and finished helpers. Select one to read its transcript beside the parent chat. The transcript is view-only, with **Stop** when you may stop the run. **Back to Subagents** returns to the list. The list first shows up to 100 working and ten finished helpers; use **Show more working agents** or **Show more finished agents** for the rest.

## Shared working directory advisory

If two live children are working in the same directory, check what each is
editing before you write. Move one to a separate checkout if their edits
could overlap. The advisory never blocks a spawn.

`subagents` with `action: "list"` reports the number of shared directories
in `sharedCwdGroupTotal`. Each entry in `sharedCwdGroups` has an `id`, a
`path`, the exact `runCount`, and a sample of up to three `runIds`. Only
sampled runs carry a `sharedCwdGroupId`. The text view and `/subagents list`
show each reported path once, with a group number on sampled rows.

The list shows up to eight groups, ordered by descending run count and then
by directory. Run IDs within a sample are sorted. Paths longer than 72
characters show only the end, prefixed by `...`. Grouping uses the full
canonical path, so symlinks to the same directory match. If a directory
is no longer accessible, aliases may appear separate.

Only live runs in the list with a recorded working directory count.
An inherited workspace alone does not trigger the advisory. For an explicit
[`cwd`](/tools/subagents/tool-reference#param-cwd), the advisory uses the
effective directory reported by the runtime when available, including
for ACP records. Helpers confined to the sender's root count as writers,
but a group of only those helpers is omitted.

## Pages

| Page                                                                         | Read it when                                                                            |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Sub-agent slash command](/tools/subagents/slash-command)                    | You want to inspect a run from chat, or need the completion-delivery rules.             |
| [Sub-agent tool reference](/tools/subagents/tool-reference)                  | You are calling `sessions_spawn`, `sessions_yield`, or `subagents` and need parameters. |
| [Thread-bound sub-agent sessions](/tools/subagents/thread-bound-sessions)    | You are binding a sub-agent to a channel thread, or need allowlist and archive rules.   |
| [Nested sub-agents and authentication](/tools/subagents/nesting)             | You are building an orchestrator and need depth caps, the announce chain, or auth.      |
| [Sub-agent announce](/tools/subagents/announce)                              | You are debugging how a child result reaches the requester.                             |
| [Sub-agent tool policy](/tools/subagents/tool-policy)                        | You need the tools a sub-agent always loses, or want to narrow them further.            |
| [Sub-agent concurrency, recovery, and stopping](/tools/subagents/operations) | You are tuning concurrency, recovering after a restart, or stopping a child tree.       |

## Section links

Links to the earlier single-page version land here.

- <a id="slash-command" />[Slash command](/tools/subagents/slash-command#slash-command), <a id="thread-binding-controls" />[Thread binding controls](/tools/subagents/slash-command#thread-binding-controls), <a id="spawn-behavior" />[Spawn behavior](/tools/subagents/slash-command#spawn-behavior), <a id="non-blocking-push-based-completion" />[Non-blocking, push-based completion](/tools/subagents/slash-command#non-blocking-push-based-completion), <a id="completion-delivery" />[Completion delivery](/tools/subagents/slash-command#completion-delivery), <a id="completion-handoff-metadata" />[Completion handoff metadata](/tools/subagents/slash-command#completion-handoff-metadata), <a id="modes-and-acp-runtime" />[Modes and ACP runtime](/tools/subagents/slash-command#modes-and-acp-runtime)
- <a id="context-modes" />[Context modes](/tools/subagents/tool-reference#context-modes), <a id="tool%3A-sessions_spawn" /><a id="tool-sessions_spawn" />[Tool: `sessions_spawn`](/tools/subagents/tool-reference#tool-sessions_spawn), <a id="delegation-prompt-mode" />[Delegation prompt mode](/tools/subagents/tool-reference#delegation-prompt-mode), <a id="tool-parameters" />[Tool parameters](/tools/subagents/tool-reference#tool-parameters), <a id="task-names-and-targeting" />[Task names and targeting](/tools/subagents/tool-reference#task-names-and-targeting), <a id="tool%3A-sessions_yield" /><a id="tool-sessions_yield" />[Tool: `sessions_yield`](/tools/subagents/tool-reference#tool-sessions_yield), <a id="tool%3A-subagents" /><a id="tool-subagents" />[Tool: `subagents`](/tools/subagents/tool-reference#tool-subagents)
- <a id="param-task" /><a id="param-task-name" /><a id="param-label" /><a id="param-agent-id" /><a id="param-cwd" /><a id="param-runtime" /><a id="param-resume-session-id" /><a id="param-stream-to" /><a id="param-model" /><a id="param-run-timeout-seconds" /><a id="param-thinking" /><a id="param-thread" /><a id="param-mode" /><a id="param-cleanup" /><a id="param-expects-completion-message" /><a id="param-sandbox" /><a id="param-context" /><a id="param-project-id" /><a id="param-project-git-url" /><a id="param-visible" /><a id="param-group" /><a id="param-worktree" /><a id="param-worktree-name" /><a id="param-worktree-base-ref" />[`sessions_spawn` parameters](/tools/subagents/tool-reference#tool-parameters)
- <a id="thread-bound-sessions" />[Thread-bound sessions](/tools/subagents/thread-bound-sessions#thread-bound-sessions), <a id="thread-supporting-channels" />[Thread supporting channels](/tools/subagents/thread-bound-sessions#thread-supporting-channels), <a id="quick-flow" />[Quick flow](/tools/subagents/thread-bound-sessions#quick-flow), <a id="spawn" />[Spawn](/tools/subagents/thread-bound-sessions#spawn), <a id="bind" />[Bind](/tools/subagents/thread-bound-sessions#bind), <a id="route-follow-ups" />[Route follow-ups](/tools/subagents/thread-bound-sessions#route-follow-ups), <a id="inspect-timeouts" />[Inspect timeouts](/tools/subagents/thread-bound-sessions#inspect-timeouts), <a id="detach" />[Detach](/tools/subagents/thread-bound-sessions#detach), <a id="manual-controls" />[Manual controls](/tools/subagents/thread-bound-sessions#manual-controls), <a id="config-switches" />[Config switches](/tools/subagents/thread-bound-sessions#config-switches), <a id="allowlist" />[Allowlist](/tools/subagents/thread-bound-sessions#allowlist), <a id="discovery" />[Discovery](/tools/subagents/thread-bound-sessions#discovery), <a id="auto-archive" />[Auto-archive](/tools/subagents/thread-bound-sessions#auto-archive)
- <a id="param-agents-entries-subagents-allow-agents" /><a id="param-agents-defaults-subagents-allow-agents" /><a id="param-agents-defaults-subagents-require-agent-id" /><a id="param-agents-defaults-subagents-announce-timeout-ms" />[`subagents.*` allowlist and timeout keys](/tools/subagents/thread-bound-sessions#allowlist)
- <a id="nested-sub-agents" />[Nested sub-agents](/tools/subagents/nesting#nested-sub-agents), <a id="depth-levels" />[Depth levels](/tools/subagents/nesting#depth-levels), <a id="announce-chain" />[Announce chain](/tools/subagents/nesting#announce-chain), <a id="tool-policy-by-depth" />[Tool policy by depth](/tools/subagents/nesting#tool-policy-by-depth), <a id="per-agent-spawn-limit" />[Per-agent spawn limit](/tools/subagents/nesting#per-agent-spawn-limit), <a id="reset-a-conversation" />[Reset a conversation](/tools/subagents/nesting#reset-a-conversation), <a id="cascade-stop" />[Cascade stop](/tools/subagents/nesting#cascade-stop), <a id="authentication" />[Authentication](/tools/subagents/nesting#authentication)
- <a id="announce" />[Announce](/tools/subagents/announce#announce), <a id="announce-context" />[Announce context](/tools/subagents/announce#announce-context), <a id="stats-line" />[Stats line](/tools/subagents/announce#stats-line), <a id="why-prefer-sessions_history" />[Why prefer `sessions_history`](/tools/subagents/announce#why-prefer-sessions_history)
- <a id="tool-policy" />[Tool policy](/tools/subagents/tool-policy#tool-policy), <a id="override-via-config" />[Override via config](/tools/subagents/tool-policy#override-via-config)
- <a id="concurrency" />[Concurrency](/tools/subagents/operations#concurrency), <a id="liveness-and-recovery" />[Liveness and recovery](/tools/subagents/operations#liveness-and-recovery), <a id="stopping" />[Stopping](/tools/subagents/operations#stopping), <a id="limitations" />[Limitations](/tools/subagents/operations#limitations)

## Related

- [Session tools and state changes](/concepts/session-tool)
- [ACP agents](/tools/acp-agents)
- [Agent send](/tools/agent-send)
- [Multi-agent sandbox tools](/tools/multi-agent-sandbox-tools)
- [Parallel specialist lanes](/concepts/parallel-specialist-lanes) — role-scoped lanes for a single job
- [Steer](/tools/steer) — redirect a running agent mid-task
