---
summary: "What the OpenClaw system prompt contains and how it is assembled"
read_when:
  - Editing system prompt text, tools list, or temporal sections
  - Changing workspace bootstrap or skills injection behavior
title: "System prompt"
---

OpenClaw owns the system prompt for every agent run; there is no runtime default prompt. Runtime adapters can reuse session preparation while applying current turn context and explicit refreshes.

Assembly has three layers:

- `buildAgentSystemPrompt` renders the prompt from explicit inputs. It stays a pure renderer and does not read global config directly.
- `buildConfiguredAgentSystemPrompt` applies config-backed prompt knobs (owner display, TTS hints, model aliases, memory citation mode, sub-agent delegation mode) for a specific agent before rendering.
- Runtime adapters (embedded, CLI, command/export previews, compaction) gather live facts (tools, sandbox state, channel capabilities, context files, provider prompt contributions) and call the configured prompt facade.

This keeps exported/debug prompt surfaces aligned with live runs without turning every runtime detail into one monolithic builder.

Node-hosted OpenClaw sessions use the same prompt and bootstrap preparation as
Gateway-local sessions. The Gateway selects agent instructions, persona files,
skills, memory guidance, and conversation context under the session's existing
privacy and tool policies. The node supplies its own workspace path, host, OS,
shell, and active process facts. Moving execution to a node does not switch the
agent to a generic coding prompt or make unselected node-local bootstrap files
part of its context.

Context-engine selection, history preparation, and turn settlement remain
Gateway-owned. Direct post-turn hooks run after the node's workspace results
are accepted and before its placement claim is released.

Provider plugins can contribute cache-aware guidance without replacing the OpenClaw-owned prompt. A provider runtime can:

- replace one of three named core sections: `interaction_style`, `tool_call_style`, `execution_bias`
- inject a **stable prefix** above the prompt cache boundary
- inject a **dynamic suffix** below the prompt cache boundary

Use provider-owned contributions for model-family-specific tuning; they have been the recommended path since v2026.4.5. Reserve the `before_prompt_build` hook, which is still supported, for compatibility or truly global prompt changes.

The built-in GPT-5-family prompt contribution (`resolveGpt5SystemPromptContribution`) uses this mechanism: a `stablePrefix` behavior contract (execution policy, tool discipline, output contract, completion contract) plus an optional `interaction_style` override for a friendlier tone. For OpenAI-family routes, `plugins.entries.openai.config.personality` controls that style layer: `"friendly"` is the default, `"on"` aliases `"friendly"`, and `"off"` removes only the friendly override; the stable behavior contract remains.

## Structure

The prompt is compact, with fixed sections:

- **Communication guidance**: full OpenClaw and harness prompts prefer language suited to the user, direct links or on-screen actions, and terminal commands when requested or needed. This is separate from provider `interaction_style` guidance.
- **Tool Call Style**: before each batch of tool calls, the agent tells the user what it will do next in one short sentence.
- **Tooling**: structured-tool source-of-truth reminder plus runtime tool-use guidance. When `progress_card` is enabled (`tools.updatePlan`, on by default), its own description explains how to maintain one durable plan and status note, mark every running step `in_progress`, and skip routine updates that do not change the picture.
- **Execution Bias**: do exactly what was asked without pre-refusing, since policy and approvals gate risk, and reuse prior authorization within its scope. No invented requirements or restrictions: extra hardening is suggested rather than applied. Reads and reviews stay read-only, and unrequested external or destructive steps are left out. Before finishing, the agent checks each deliverable against the request (paths, names, formats, ports), stops editing once checks pass, never alters tests or verifiers to make them pass unless asked, and separates what it tested from what it inferred. This is the default for every model in full prompts; minimal prompts omit it, and a provider `execution_bias` override replaces the whole section. User instructions, skill gates, safety rules, and tool policy still win.
- **Care**: When the agent misses the user’s intent, it examines its instructions, context and assumptions before suggesting new restrictions. Inspect and merge before editing existing config or scheduler files, reuse existing repo checkouts, use or store credentials the user shares as asked, deliver short-lived login codes privately in groups, and a terminal setup route when no control tools are available. For a permission block, the agent says what was blocked and why, gives the smallest verified fix with the exact UI path or configuration key and who can apply it, and continues with work that is not blocked. It does not invent settings or bypass the restriction. This shared guidance stays outside provider section overrides and is also used by native Codex, Copilot, and Agents API prompts. It does not change permissions or guarantee model behavior.
- **Runtime Context**: common guidance for all providers above the cache boundary; tool-specific instructions stay below it with the current tool capabilities. OpenClaw attaches a separate, typed runtime-context message for the current request. This includes the local date and time zone, compact facts about active exec sessions, active subagents, and media-generation progress, plus advisory approved-executable hints on Windows when `exec` is available. [Runtime context and provider roles](/concepts/context#runtime-context-and-provider-roles) explains the native operator channel, user-role compatibility carriers, and quoted-data boundary. Each current snapshot supersedes older snapshots of the same fact family and scope. An empty snapshot reports no items for its scope and time; it does not prove unqueried work is absent, establish global inactivity, or show whether earlier work ran. Use it without replying to or describing it, keep its internal details private, and continue without waiting for another message.
- **Skills** (when available): tells the model how to load skill instructions on demand.
- **OpenClaw Control**: config writes, channels, plugins, agents, and models/providers go through `openclaw`, whose own description lists the exact config commands; `gateway` reads config (`config.get` / `config.schema.lookup`) and runs `update.run`, `restart`, and `update.cleanup` (only on explicit request; `dryRun` previews rollback deletion). For updates the prompt points at the serving installation's own procedure in [Updating from chat](/install/updating#from-chat) instead of restating it, and tells the agent to keep the install method. A refused runtime admission is reported, never bypassed through exec. Other changes use `openclaw` delegation under [effective permissions](/gateway/permission-modes#delegated-setup-and-repair). See [Automation and SSH](/cli/update#automation-and-ssh).
- **Messaging**: use OpenClaw routing for connected channel replies and actions, not shell or HTTP workarounds. This does not prohibit user-authorized CLI or API actions for other services, such as sending email; normal tool permissions and approvals still apply.
- **Workspace**: working directory (`agents.defaults.workspace`).
- **Documentation**: local docs/source path and when to read them.
- **Project Context**: the user-editable workspace files OpenClaw loads, each under its path.
- **Sandbox** (when enabled): sandboxed runtime, sandbox paths, elevated-exec availability.
- **Exec Approvals** (when `exec` is available): let policy decide, and ask for approval only after a result reports it pending.
- **Assistant Output Directives**: compact attachment, voice-note, and reply-tag syntax. Reply rules sit together: **Messaging**, then these directives, **Silent Replies**, **Collapsible Details**, Control UI embeds, and **Reactions**.
- **UI Presentation** (when presentation tools are available): compact widget, dashboard, and portal routing; verify the actual delivered surface.
- **Collapsible Details** (when supported): teaches the model to keep optional depth in `<details>` disclosures while leaving the primary answer and required actions visible.
- **Runtime**: host, OS, node, model, repo root (when detected), and session identity (one line). Git co-author trailers appear here only when a shared session has someone to credit. Active exec sessions travel in the Runtime Context carrier. Reasoning effort travels through provider controls; its Ultra orchestration guidance stays below the cache boundary. Use `/status` to inspect the selected effort.
- **Reasoning**: current visibility level plus the `/reasoning` toggle hint.

Large stable content (**Project Context**, workspace instructions, fixed execution and provider policy, and common **Runtime Context** instructions) stays above the internal prompt cache boundary. Current tool capabilities and catalogs (**Tooling**, **Skills**, **Memory Recall**, **Model Aliases**, tool-specific runtime guidance, **Care**, **Documentation**, and **Sandbox**) are rendered below it, alongside channel and per-turn guidance. Refreshing a catalog or changing granted tools therefore leaves the cached workspace prefix byte-identical while preserving the complete current instructions. **Model Aliases** follows config only: it lists each allowed configured alias unless config or a provider manifest suppresses its model, and it does not change when a live catalog refresh adds or drops that model, so discovery does not rebuild the session prompt.

Other volatile sections include **UI Presentation**, Control UI embed guidance, **Messaging**, **Collapsible Details**, **Voice**, **Group Chat Context**, **Reactions**, **Runtime**, **Project Memory** facts, channel-specific ACP hints, delegation/orchestration mode, and the current elevated level. Date, time zone, exec, subagent, and media facts use the later Runtime Context carrier to preserve the conversation-history prefix too. In embedded and worker sessions, the per-turn sections (**Messaging**, **Assistant Output Directives**, **Silent Replies**, **Collapsible Details**, Control UI guidance, **Voice**, **Reactions**, the approval-card hint, channel-specific ACP hints, the reasoning line, and the turn's channel and active node) leave the system prompt and travel as a `Turn Environment` runtime-context snapshot, sent only when it changes. A channel switch or `/reasoning` toggle therefore keeps the system prompt and its cache. Workspace files, skills, tools, and permissions also keep the pinned system prompt; changes arrive as [in-history updates](/reference/prompt-caching). The boundary is internal transport metadata: for CLI backends every section remains system-prompt guidance. Tool descriptions should avoid embedding current channel names when the accepted schema already carries that runtime detail.

Tool finalization prepares immutable provider-specific schema descriptors when an attempt settles. Warm turns reuse those descriptors while the enabled tools, plugin inventory, provider/model, configuration, and source schemas remain unchanged. Schema owners publish changes by replacing the schema object. Execution callbacks, cancellation, hooks, and permission bindings are created for each attempt; a retained descriptor never grants authority.

Dynamic tool schemas reuse bounded, immutable variants keyed by their resolved capability and policy inputs. A changed action set, spawn policy, automation mode, or channel property selects a new variant. Published nested schemas cannot be edited in place; custom hooks that need different descriptors must replace them with their own copies.

On supported direct Anthropic API-key routes and native OpenAI Responses routes, the embedded session pins both sides of this boundary. Refreshed sections are appended as instruction messages after the current user turn, preserving earlier prompt and history bytes. Route or selected personal-profile changes, reset, and compaction start a new series; skill and memory refresh contracts continue to deliver updated guidance. Prompt-cache diagnostics identify changed sections using a bounded set of names without logging their contents.

Media task facts include only enabled media tools and tasks belonging to the current requester. Restored tasks without a recorded requester use the configured session owner; completed tasks are omitted.

Tooling also carries long-running-work guidance:

- use cron for future follow-up (`check back later`, reminders, recurring work) instead of `exec` sleep loops, `yieldMs` delay tricks, or repeated `process` polling
- use `exec` / `process` only for commands that start now and continue in the background
- when automatic completion wake is enabled, start the command once and rely on the push-based wake path
- use `process` for logs, status, input, or intervention on a running command
- delegate with `sessions_spawn` only when asked, for independent parallel work, or when the agent lacks the tool, and follow its accepted completion mode: announcing children return completion events; collectors require explicit result collection
- treat a child completion as the end of that run, not proof that the delegated user goal is complete; continue persistent sessions when in-scope work remains
- do not poll `subagents list` / `sessions_list` in a loop just to wait for completion

`agents.defaults.subagents.delegationMode` can strengthen this. With no explicit setting, OpenClaw uses `"prefer"` in each agent's main session and `"suggest"` elsewhere; an explicit default or per-agent override always wins. `"prefer"` adds a dedicated **Delegation** section telling the agent to stay responsive, delegate only when asked, for independent parallel work, or when it lacks the tool, otherwise run its own builds and tests (collecting long ones in the parent), and use visible sidebar sessions for work the user will follow or return to. This is prompt-only; tool policy still controls whether `sessions_spawn` is available.

At the `ultra` thinking level, a **Proactive Sub-Agent Orchestration** section is also added when `sessions_spawn` is available: it tells the model to parallelize independent investigation, implementation, and verification through sub-agents, keep simple or tightly coupled work local, give each sub-agent a bounded objective, and synthesize results before replying.

The `secrets` tool description teaches metadata-first discovery, task-needed
masked requests, and returned store SecretRefs for supported config fields.
Setup tool descriptions route credential collection through masked flows.
The **Care** section tells the agent to use or store credentials the user shares
as asked, complete the task, and briefly acknowledge how the supplied credential
was used or stored in the final reply without repeating its value. The
acknowledgment stays factual and non-alarming. It also directs user-requested login
or pairing codes and verification URLs from group conversations to the requesting
user in private, followed by a group
acknowledgment without the code or URL. When neither `openclaw` nor `gateway` is
available, it directs channel, provider, and credential setup to
`openclaw channels add <channel>` or `openclaw configure` in a terminal, where
prompts mask secrets. This credential guidance also appears in Codex and Copilot
prompts, based on their callable control tools.
See [Secrets](/tools/secrets).

Native Codex threads use this prompt's thread-stable policy sections as their base
instructions in place of Codex's model prompt. See
[Workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files).

UI presentation guidance is shared with native Codex developer instructions.
It includes only current callable tools, including deferred and Code Mode tools;
minimal prompts omit it. Tool eligibility follows client and channel-presenter
capabilities, not a hardcoded channel list. A [widget](/tools/show-widget) may
render inline or use a channel presenter; its returned presentation is authoritative.

The compact guide distinguishes widgets from [dashboard](/web/dashboards) layout,
[portals](/gateway/portals), and browser tabs. Missing authoring is a session
limitation, not a platform limitation. Portals open through **Control UI → Portals**,
not a bare `publicUrl`; token-bearing URLs stay private. The agent must verify the
delivered interaction or say it is unverified. Tool descriptions and linked docs
own the detailed sandbox, permission, and server-setup instructions.

Risk is enforced at runtime, not in prompt prose. Tool policy, exec approvals, sandboxing, and channel allowlists decide what runs or needs confirmation; the prompt tells the agent to act on requested work and let those gates decide.

Gateway-owned prompt assembly carries context provenance separately from message text.
Context producers distinguish runtime instructions from conversation data and
heartbeat outcomes. In new sessions, model projection escapes internal-context
delimiter mentions in inbound text and quotes context data without changing the
stored user transcript. Matching text never promotes a message into runtime
context. This is prompt hardening, not an authorization boundary or a guarantee
against prompt injection.

The transcript header selects this projection: new sessions use version 4;
existing version 3 sessions retain their previous projection across restarts.
Branches and restored history keep the source version, as do reset boundaries
and compaction within an existing transcript. Adoption leaves retained history
untouched; Doctor repairs legacy headerless history with version 3. Unknown projection versions are
rejected before model submission. Provider message roles remain unchanged to
preserve retained-thinking prefix compatibility. Cloud-worker turns use the same
Gateway-owned prompt projection before launch and carry trusted runtime context
separately to the worker, which adds its execution-host facts.

Resumed room CLI turns retain new thread notes, system events, and MCP App context.

On channels with native approval cards/buttons, the prompt tells the agent to rely on that UI first, and to include a manual `/approve` command only when the tool result says chat approvals are unavailable or manual approval is the only path.

## Prompt modes

OpenClaw renders smaller system prompts for sub-agents. The runtime sets a `promptMode` per run (not user-facing config):

- `full` (default): all sections above.
- `minimal` is used for sub-agents. It omits **Memory Recall**, **Model Aliases**, **User Identity**, **Assistant Output Directives**, **Messaging**, **Collapsible Details**, and **Silent Replies**. The selected memory plugin can supply brief instructions for the available tools. Memory Core keeps its privacy guidance and explains where to save information when the agent can write files. Tooling, **Care** (including permission-block guidance), **Skills** (when supplied), Workspace, Sandbox, Runtime, and injected context stay available. The current date and time zone still arrive through turn context.
- `none`: returns only the base identity line.

Under `promptMode=minimal`, extra injected prompts are labeled **Subagent Context** instead of **Group Chat Context**.

Sub-agents on embedded and CLI runtimes rebuild their **Subagent Context** rules from the session's spawn depth and config on every turn, so spawns, background-command wakes and parent messages share the same standing rules. Extras given only at launch (attachment details, structured-output instructions or a profile prompt) apply to the spawn turn alone, so the prompt prefix may still change once on the first later turn. Whether the session ends after its task or stays open for follow-ups is stated in the spawn's task message, not in the system prompt.

The **Silent Replies** section applies to external message channels, including message-tool-only replies; direct-message prompts omit it. A token-only `NO_REPLY` still ends an external turn silently even when an answer was required. The guidance explains that `NO_REPLY` discards unsent text, so send confirmations first. Subagents, private completions, the Control UI, and other internal sessions receive no silent-token guidance: they must return a result or continue unfinished work. See [Silent replies](/concepts/messages#silent-replies).

## Prompt snapshots

OpenClaw keeps committed prompt snapshots for the Codex runtime happy path under `test/fixtures/agents/prompt-snapshots/codex-runtime-happy-path/`. They render selected app-server thread/turn params plus a reconstructed model-bound prompt layer stack for Telegram direct, Discord group, and heartbeat turns: OpenClaw base instructions, the Codex happy-path permission developer text, parent-local request instructions, OpenClaw developer instructions, native collaboration-mode instructions, user turn input, and references to dynamic tool specs.

These snapshots are not a byte-for-byte raw OpenAI request capture. Codex can add runtime-owned workspace context (`AGENTS.md`, environment context, memories, app/plugin instructions, built-in Default collaboration-mode instructions) after OpenClaw sends thread and turn params.

Regenerate with `pnpm prompt:snapshots:gen`; verify drift with `pnpm prompt:snapshots:check`. CI runs the drift check alongside the additional-boundary shards, so prompt changes and snapshot updates land in the same PR.

## Workspace bootstrap injection

Agent identity, instructions, and memory come from the configured agent workspace. When a session runs in another folder, such as a managed worktree of a project repository or a `workspaceOnly` execution workspace, that folder contributes only its `AGENTS.md` as project context after the agent's files; it does not supply `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, or `BOOTSTRAP.md`. A cwd override alone does not select bootstrap files.

When the session's recorded root (or `workspaceOnly` execution workspace) is a checkout of the agent workspace's own Git repository, such as a managed worktree created from a Git-backed agent workspace, bootstrap files come from that checkout instead, except the selected [personal `USER.md`](/concepts/user-model#personal-user-files-on-a-shared-gateway): it is always loaded and provenance-checked in the configured agent workspace where the Profile editor saves it. OpenClaw's guarded reads stay inside that root; rejected symlink paths and escapes are treated as missing and logged. Other read failures retain their unreadable diagnostics. Missing files never fall back to the shared checkout or a packaged template. Skill discovery remains anchored to the configured agent workspace. Native Codex project-document discovery follows its own documented cwd and permission rules; this bootstrap selection does not change native discovery or configuration.

Turn startup seeds missing bootstrap templates only in the configured agent workspace, never in a separate execution folder. This also applies to spawned child sessions and session-bound cron turns.

- `AGENTS.md`
- `SOUL.md`
- `IDENTITY.md`
- `USER.md`
- `BOOTSTRAP.md` (only on brand-new workspaces)
- `MEMORY.md` when present

On the native Codex harness, OpenClaw avoids repeating stable workspace files in every user turn. Codex loads the execution folder's `AGENTS.md`, including its `## Tools` section, through native project-doc discovery, so OpenClaw does not inject that file again. When execution uses another folder, OpenClaw adds the configured agent workspace's bounded `AGENTS.md` snapshot to the thread-level developer instructions so native Codex sub-agents inherit it. Shared persona (`SOUL.md`, `IDENTITY.md`, workspace-root `USER.md`) is delivered through refreshable thread developer instructions on every connection, so it stays in the cached prompt prefix and native children can inherit it. A selected personal `users/<profile-id>/USER.md` overlay is parent-only: the managed bundled stdio app-server appends it to the parent's model request instructions, and connections without that managed inference relay, including external and Desktop connections, omit it and log a warning. Older history is preserved. `MEMORY.md` content is not pasted into every native Codex turn either: when memory tools are available for the agent workspace, Codex turns get a small workspace-memory note directing the model to `memory_search` or `memory_get`. If tools are disabled or memory search is unavailable, `MEMORY.md` falls back to the normal bounded turn-context path. `BOOTSTRAP.md` keeps the normal turn-context role.

Automation scratch is not a bootstrap file. The ordinary automation owner includes the job's scratch with its scheduled input; unrelated turns do not receive it, and the system prompt contains no heartbeat-specific section.

On non-Codex harnesses, the remaining bootstrap files compose into the OpenClaw prompt per their existing gates. Keep injected files concise, especially non-Codex `MEMORY.md`: it should stay a curated long-term summary, with detailed daily notes in `memory/*.md` retrievable on demand via `memory_search` / `memory_get`. Oversized non-Codex `MEMORY.md` files increase prompt usage and can be partially injected under the bootstrap file limits below.

<Note>
`memory/*.md` daily files are **not** part of the normal bootstrap Project Context. On ordinary turns they are accessed on demand via `memory_search` / `memory_get`, so they do not count against the context window unless the model explicitly reads them. Bare `/new` and `/reset` turns are the exception: the runtime can prepend recent daily memory as a one-shot startup-context block for that first turn.
</Note>

Large files are truncated with a marker:

| Limit                   | Config key                               | Default |
| ----------------------- | ---------------------------------------- | ------- |
| Per-file max characters | `agents.defaults.bootstrapMaxChars`      | 20000   |
| Total across all files  | `agents.defaults.bootstrapTotalMaxChars` | 60000   |

When truncation happens, OpenClaw always injects a concise notice into the system prompt saying some bootstrap files were truncated and to read the affected files directly; this notice is built in and not configurable, and it deliberately omits per-file details. Missing files inject a short missing-file marker. File names and raw/injected counts stay in diagnostics such as `/context`, `/status`, doctor, and logs.

For memory files, truncation is not data loss: the file stays intact on disk. On native Codex, `MEMORY.md` is read on demand through memory tools when available, with bounded prompt fallback otherwise. On other harnesses, the model only sees the shortened injected copy until it reads or searches memory directly. If `MEMORY.md` is repeatedly truncated, distill it into a shorter durable summary, move detailed history into `memory/*.md`, or intentionally raise the bootstrap limits.

Sub-agent sessions only inject `AGENTS.md` (other bootstrap files are filtered out to keep sub-agent context small).

Internal hooks can intercept this step via the `agent:bootstrap` event to mutate or replace the injected bootstrap files (for example swapping `SOUL.md` for an alternate persona).

To sound less generic, start with [SOUL.md Personality Guide](/concepts/soul).

To inspect how much each injected file contributes (raw vs injected, truncation, tool schema overhead), use `/context list` or `/context detail`. See [Context](/concepts/context).

## Time handling

The **Temporal Context** section carries the user-local calendar date and time zone in the current-turn runtime context, outside the system prompt. It refreshes each turn without rewriting earlier messages. Day rollover therefore leaves the complete system prompt and prior conversation bytes unchanged, preserving prefix-cache reuse on local and hosted providers. Raw model probes omit OpenClaw runtime context.

Chat Completions and native Ollama retain these hidden per-turn messages by default, so the next request extends the previous request's prefix. Provider replay policies can explicitly opt out. Retained runtime facts include empty snapshots to clear earlier active state and count toward normal history and compaction budgets; transient routes still omit empty producer snapshots.

Use `session_status` when the agent needs the exact current time and the tool is available; its status card includes a timestamp line. The same tool can optionally set a per-session model override (`model=default` clears it).

Configure with:

- `agents.defaults.userTimezone`

See [Timezones](/concepts/timezone) and [Date & Time](/date-time) for full behavior details.

## Skills

When eligible skills exist, OpenClaw injects a compact `<available_skills>` list. With both `skills_read` and `skills_search`, the list shows names only. The agent can read a clear match directly or search by task and read the matching name. With `skills_read` alone, the list retains available descriptions. Without `skills_read`, the list keeps each skill's description and **file path**, and the prompt instructs the model to `read` the SKILL.md at the listed location (workspace, managed, or bundled). If no skills are eligible, the Skills section is omitted.

In Code Mode, when installed skill search and reading are both available, the
prompt keeps discovery instructions and omits the static catalog. The agent uses
`skills.search(query)` for an unfamiliar workflow or `skills.read(name)` for a
known skill. This preserves the eligible catalog and complete instruction reads
while avoiding repeated catalog text. Without search, Code Mode retains the
listing. Specialized or unfamiliar tasks and reusable workflows require discovery;
known names can be read directly. Fully specified simple local file work and
self-contained answers need no search unless another instruction requires it.
Repository, safety, and task-specific skill requirements still apply.
Existing pinned conversation prefixes remain intact; the full size reduction
appears when a new session or compaction starts a fresh prompt series.

Native Codex turns receive this list through thread developer instructions instead of per-turn user input, so it stays in the cached prompt prefix and model-owned collaboration instructions cannot replace it. Lightweight cron turns preserve the exact scheduled prompt. Other harnesses keep the normal prompt section.

The location can point at a nested skill, such as `skills/personal/foo/SKILL.md`. Nesting is only organizational; the prompt uses the flat skill name from `SKILL.md` frontmatter.

Eligibility includes skill metadata gates, runtime environment/config checks, and the effective agent skill allowlist when `agents.defaults.skills` or `agents.entries.*.skills` is configured. Plugin-bundled skills are eligible only when their owning plugin is enabled, letting tool plugins expose deeper operating guides without embedding all of that guidance in every tool description.

```xml
<available_skills>
  <skill>
    <name>...</name>
    <description>...</description>
    <location>...</location>
  </skill>
</available_skills>
```

This keeps the base prompt small while still enabling targeted skill usage. Sizing is owned by the skills subsystem, separate from generic runtime read/injection sizing:

| Scope     | Skills prompt budget                                 | Runtime excerpt budget             |
| --------- | ---------------------------------------------------- | ---------------------------------- |
| Global    | `skills.limits.maxSkillsPromptChars`                 | `agents.defaults.contextLimits.*`  |
| Per-agent | `agents.entries.*.skillsLimits.maxSkillsPromptChars` | `agents.entries.*.contextLimits.*` |

The runtime excerpt budget covers `memory_get`, live tool results, and post-compaction `AGENTS.md` refreshes.

## Documentation

The **Documentation** section points to readable local docs (`docs/` in a checkout or installed package), otherwise [docs.openclaw.ai](https://docs.openclaw.ai). It lists readable checkout source or the GitHub source URL. When a tool is missing, the prompt asks the agent to check [`session_status`](/concepts/session-tool#status-and-orchestration-helpers) with `capabilities: true` and the docs index (`https://docs.openclaw.ai/llms.txt`) before concluding OpenClaw lacks the capability. Checks appear only when the session can use them.

Built-in Docker and Podman sandboxes receive a read-only copy of public docs selected by the installed package manifest, without network or source-checkout access. Private `docs/internal/`, hidden files, authoring instructions and symlinks are excluded; published instruction templates remain. Checkout installations use manifest selection, not nested npm ignore rules; keep private docs in `docs/internal/`.

Copies populate only at container creation/recreation. Same-build source edits require recreation; upgrades preserve existing hot/persistent-container recreation safeguards. Each release's copy remains until the sandbox workspace is removed; pruning a container alone does not delete its docs copies.

Paths are sandbox-visible, including docs/source already mounted. SSH, OpenShell and Crabbox do not get automatic copies. Without readable local docs or a web tool, the prompt marks recalled behavior as unverified.

The same public-URL fallback applies to unsandboxed `tools.fs.workspaceOnly` runs without `exec`: local references outside the effective read root (the session or participation root when bound, otherwise the working directory) fall back instead of naming paths the `read` tool would refuse, and filesystem access is not widened for documentation.

The prompt frames docs as the authority for OpenClaw self-knowledge before the model understands how OpenClaw works (memory/daily notes, sessions, tools, Gateway, config, commands, project context), and tells the model to treat `AGENTS.md`, project context, workspace/profile/memory notes, and `memory_search` as instruction context or user memory rather than OpenClaw design/implementation knowledge. If docs are silent or stale, the model should say so and inspect source. It also tells the model to run `openclaw status` itself when possible, asking the user only when it lacks access.

For configuration specifically, it points agents to the `gateway` tool action `config.schema.lookup` for exact field-level docs and constraints, then to `docs/gateway/configuration.md` and `docs/gateway/configuration-reference.md` for broader guidance.

## Related

- [Agent loop](/concepts/agent-loop)
- [Agent runtime](/concepts/agent)
- [Agent workspace](/concepts/agent-workspace)
- [Context engine](/concepts/context-engine)
