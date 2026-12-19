---
title: "Slash commands"
sidebarTitle: "Slash commands"
summary: "All available slash commands, directives, and inline shortcuts — configuration, routing, and per-surface behavior."
read_when:
  - Using or configuring chat commands
  - Debugging command routing or permissions
  - Understanding how skill commands are registered
---

The Gateway recognizes text slash commands, directives, and inline shortcuts only
when the sender text starts with `/` (leading whitespace and channel-owned bot
addressing are allowed). Ordinary prose and quotations such as
`Send /model to choose another model.` stay unchanged.
A leading directive can be followed by a task or chained with other directives,
for example `/think high /verbose on explain this code`.
Bash commands use `! <cmd>` (with `/bash <cmd>` as an alias). They run on the
Gateway host, or in the session's sandbox when the session requires one.
The bang must start the command text, after any required group mention. Bang
commands still require command authorization and elevated access; text such as
`hello ! poll` and Markdown images such as `![diagram](image.png)` remain ordinary chat.

When a conversation is bound to an ACP session, normal text routes to the ACP
harness. Gateway management commands remain local: `/acp ...` always reaches
the OpenClaw command handler, and `/status` plus `/session` stay local whenever
command handling is enabled for the surface.

## Three command types

<CardGroup cols={3}>
  <Card title="Commands" icon="terminal">
    Standalone `/...` messages handled by the Gateway. Must be sent as the
    only content in the message.
  </Card>
  <Card title="Directives" icon="sliders">
    `/think`, `/fast`, `/verbose`, `/trace`, `/reasoning`, `/elevated`,
    `/exec`, `/model`, `/queue` — interpreted before the model processes a
    message. Most persist session settings when sent alone. The command and
    delivered acknowledgement remain in conversation history. `/exec` security
    and approval options apply only to their message.
  </Card>
  <Card title="Inline shortcuts" icon="bolt">
    `/help`, `/commands`, `/status`, `/whoami` — run immediately and are
    stripped before the model sees the remaining text. Authorized senders only.
  </Card>
</CardGroup>

<AccordionGroup>
  <Accordion title="Directive behavior details">
    - Inline directives are stripped from the task text before the model processes it.
      The remaining text keeps its spacing, line endings, and code indentation.
    - Integrations that wrap sender text in envelopes or sender labels must supply
      clean command text as `CommandBody` or `BodyForCommands`; a plain
      slash-leading `Body` also works.
    - Ordinary prose such as `How does /queue work?` or `Use /model openai/gpt-5.4`
      stays unchanged, and a slash on a later line does not make a message a
      command. A mistyped mode such as `/queue backlog` produces an error.
    - In **directive-only** messages (the message is only directives), they
      persist to the session and reply with an acknowledgement.
      `/exec security=... ask=...` is the exception: these options apply only
      to the current message and never change later turns. Include them with
      the task. Use [session permission modes](/gateway/permission-modes) for
      session-wide policy. `/exec host=... node=...` still persists placement.
    - In **messages starting with a slash** that include task text, directives act as inline hints and
      do **not** persist session settings.
      Model selection is the exception: an authorized inline `/model` or
      configured `/<alias>` persists the session selection. Owner/admin `-a`
      and `-g` scopes also request an update for the selected default.
    - Directives only apply for **authorized senders**. If `commands.allowFrom`
      is set, it is the only allowlist used. Otherwise authorization comes from
      channel allowlists, pairing, and always-on access-group enforcement. Unauthorized
      senders see directives treated as plain text.
  </Accordion>
</AccordionGroup>

Command replies, native command menus, and button selections are recorded in
session history and later model context. Read-only `/status` replies and
`/approve` exchanges stay visible in history without entering the agent's
context. Login codes, pairing codes, login URLs, and sensitive `/config set` or
`/debug set` values are redacted in the recorded copy. `/new` and `/reset`
record their command and confirmation in the new session. `/btw` and `/side`
are not recorded.

## Fork a conversation

Use /fork [title] in a Telegram forum topic to create a sibling topic in the
same supergroup. Thread bindings must be enabled and the bot needs **Manage
Topics**. DMs, channel-direct topics, and unthreaded groups are not supported.
The original topic keeps its session; future replies in the new topic use the
copied session. The new topic has the same supergroup audience.

The new topic starts with a recap of the last three visible text messages; the
forked session keeps the full conversation. Hidden reasoning and tool output are
not posted, and copied mentions do not notify anyone. A busy source forks
through its last completed turn. A fork does not clone the workspace or undo
file and external effects. A fork of a group or channel session records that
room; scheduled runs the fork owns use the room's tool policy.

In the Control UI, typed `/fork [title]` works like **Fork conversation** and
selects the new session. **Fork from here** is the separate message-level action
that cuts before the selected user message.

The command reports whether the copied session, native thread, and recap were
each confirmed. Check that outcome and the thread list before retrying; a failed
acknowledgment does not mean nothing was created.

<a id="config" />

## Configuration

```json5
{
  commands: {
    native: "auto",
    nativeSkills: "auto",
    text: true,
    bash: false,
    bashForegroundMs: 2000,
    config: false,
    mcp: false,
    plugins: false,
    debug: false,
    restart: true, // enables /restart and /update
    ownerAllowFrom: ["discord:user:123456789012345678"],
    allowFrom: {
      "*": ["user1"],
      discord: ["user:123"],
    },
  },
}
```

<ParamField path="commands.text" type="boolean" default="true">
  Enables parsing `/...` in chat messages. On surfaces without native commands
  (WhatsApp, WebChat, Signal, iMessage, Google Chat, Microsoft Teams), text
  commands work even when set to `false`.
</ParamField>

<ParamField path="commands.native" type='boolean | "auto"' default='"auto"'>
  Registers native commands. Auto: on for Discord/Telegram. Off for Slack.
  Ignored for providers without native support. Override per-channel with
  `channels.<provider>.commands.native`. On Discord, `false` skips slash-command
  registration. Previously registered commands may stay visible until removed.
</ParamField>

<ParamField path="commands.nativeSkills" type='boolean | "auto"' default='"auto"'>
  Registers skill commands natively when supported. Auto: on for
  Discord/Telegram. Off for Slack. Override with
  `channels.<provider>.commands.nativeSkills`.
</ParamField>

<ParamField path="commands.bash" type="boolean" default="false">
  Enables `! <cmd>` to run shell commands (`/bash <cmd>` alias). Requires
  `tools.elevated` allowlists. Commands run on the Gateway host; in a session
  that requires a sandbox they run in that session's sandbox, and `!poll` and
  `!stop` reach only that session's jobs.
</ParamField>

<ParamField path="commands.bashForegroundMs" type="number" default="2000">
  How long bash waits before switching to background mode (`0` backgrounds
  immediately).
</ParamField>

<ParamField path="commands.config" type="boolean" default="false">
  Enables `/config` (reads/writes `openclaw.json`). Owner-only.
</ParamField>

<ParamField path="commands.mcp" type="boolean" default="false">
  Enables `/mcp` (reads/writes OpenClaw-managed MCP config under `mcp.servers`). Owner-only.
</ParamField>

<ParamField path="commands.plugins" type="boolean" default="false">
  Enables `/plugins` (plugin discovery/status plus install + enable/disable). Owner-only for writes.
</ParamField>

<ParamField path="commands.debug" type="boolean" default="false">
  Enables `/debug` (runtime-only config overrides). Owner-only.
</ParamField>

<ParamField path="commands.restart" type="boolean" default="true">
  Enables `/restart`, `/update`, external-chat `gateway` tool restart/update actions, and external `SIGUSR2` restart requests. `gateway` cleanup does not restart and is independent of this setting.
</ParamField>

<ParamField path="commands.ownerAllowFrom" type="string[]">
  Explicit owner allowlist for owner-only command surfaces, separate from
  `commands.allowFrom` and DM pairing access. Use the channel's direct-user
  target, for example `discord:user:123456789012345678` or `telegram:123456789`;
  the same entry also serves heartbeat delivery. Bare and channel-prefixed
  entries apply across accounts. To grant ownership through one channel account,
  use `account:<channelId>:<accountId>:<senderId>`, for example
  `account:nextcloud-talk:personal:users/alice`. Doctor warns about global grants
  on multi-account server-local channels. A matching listed owner keeps owner
  authority even when linked to a narrower user profile.
  CLI pairing approval records an owner only with `--owner` and only when no
  owner is configured; Control UI pairing has an owner checkbox. A refusal from
  an owner-only command such as `/restart` or `/update` shows the exact
  configuration command for the sender's ID. Do not reuse the consumed pairing code.
</ParamField>

Channel plugins can enforce owner-only command access through their
`enforceOwnerForCommands` policy. This is plugin behavior, not an
`openclaw.json` setting. A wildcard command allowlist does not bypass it.

<ParamField path="commands.allowFrom" type="object">
  Per-provider allowlist for command authorization. When configured, it is the
  **only** authorization source for commands and directives, except for Gateway
  clients admitted with `operator.admin`. Use `"*"` for a global default.
  Provider-specific keys override it. Discord sender entries accept bare user
  IDs or `user:<id>` and `discord:<id>` aliases.
</ParamField>

When `commands.allowFrom` is not configured, command authorization follows
the channel's allowlists and pairing state. Access-group entries referenced by
channel allowlists are resolved automatically. There is no command-level
access-group toggle.

For Gateway users with verified login identity, both command allowlists can
match the user's profile ID. A shared owner profile used only for attribution
never matches. Non-UI Gateway clients can also match an
application ID such as `cli`. Control UI and WebChat turns admitted with
`operator.admin` pass `commands.allowFrom` without a matching entry.

Other Gateway clients that sign in with the shared token or password have no
user identity, so no sender entry under the `"*"` key matches them. To keep
their commands available, grant `operator.admin`, or list your channel senders
under per-channel keys (for example `commands.allowFrom.telegram`) and omit the
`"*"` key: Gateway clients then use their operator scopes. A denied Gateway
client gets a refusal that names this policy, a denied native command gets a
refusal, and a denied text command from a channel sender gets no reply.

`/new` and `/reset` (including `/reset soft`) are available to
channel-authorized senders on channels that do not enforce owner-only commands,
even when they are not in `commands.ownerAllowFrom`. A configured
`commands.allowFrom` still decides; a denied sender or an explicitly empty list
does not fall back to channel admission. Internal Gateway callers with explicit scopes
need `operator.admin` to reset. A denied reset does nothing and does not run its
follow-up text; in WebChat it shows a permission denial. Ask your Gateway
administrator to reset the session, or send your message without the command.
A standalone `/new` or `/reset` does not start a model turn.

## Command list

Commands come from core, from plugins (`registerCommand()`), and from installed
skills. Availability depends on config flags, channel surface, enabled plugins,
and installed skills.

### Core commands

<AccordionGroup>
  <Accordion title="Sessions and runs">
    | Command | Description |
    | --- | --- |
    | `/new [model\|default]` | Archive the current session and start a fresh one; `default` clears a pinned model |
    | `/reset [soft [message]]` | Reset the current session in place. `soft` keeps the transcript, drops reused CLI backend session ids, and reruns startup |
    | `/name <title>` | Name or rename the current session. Omit the title to see the current name and a suggestion |
    | `/fork [title]` | Copy the current conversation into an independent session; supported channel threads create a sibling thread |
    | `/compact [instructions]` | Compact the session context. See [Compaction](/concepts/compaction) |
    | `/stop` | Abort the current run |
    | `/session idle <duration\|off>` | Manage thread-binding idle expiry |
    | `/session max-age <duration\|off>` | Manage thread-binding max-age expiry |
    | `/export-session [path]` | Owner-only. Export the current session to HTML inside the workspace. Alias: `/export` |
    | `/export-trajectory [path]` | Export a JSONL trajectory bundle for the current session. Alias: `/trajectory` |

    `/session idle` and `/session max-age` confirm success only after the
    channel's binding update succeeds.

    Explicit `/export-session` paths replace existing files inside the
    workspace. Omit the path to generate a collision-safe filename. Exports
    still contain messages marked hidden (shown under the sidebar's **All**
    filter); hiding a message does not redact the export.

    <Note>
      Control UI intercepts typed `/new` to create and switch to a fresh
      dashboard session, except when `session.dmScope: "main"` is configured
      and the current parent is the agent's main session — in that case `/new`
      resets the main session in place. Typed `/reset` still runs the Gateway's
      in-place reset. Use `/model default` when you want to clear a pinned
      session model selection.
    </Note>

  </Accordion>

  <Accordion title="Model and run controls">
    | Command | Description |
    | --- | --- |
    | `/think <level\|default>` | Set the thinking level or clear the session override. Aliases: `/thinking`, `/t` |
    | `/verbose on\|off\|full` | Toggle verbose output. Alias: `/v` |
    | `/trace on\|off` | Toggle plugin trace output for the current session |
    | `/fast [status\|auto\|on\|off\|ultrafast\|default]` | Show, set, or clear fast mode |
    | `/reasoning [on\|off\|stream]` | Toggle reasoning visibility. Alias: `/reason` |
    | `/elevated [on\|off\|ask\|full]` | Toggle elevated mode. Alias: `/elev` |
    | `/exec host=<auto\|sandbox\|gateway\|node> security=<deny\|allowlist\|full> ask=<off\|on-miss\|always> node=<id>` | Show resolved exec defaults; persist host/node placement, apply security/ask to this message only. See [Session permission modes](/gateway/permission-modes) |
    | `/login [provider]` | Show sign-in providers, then choose a connection method when several are available. Owner/admin only |
    | `/login refresh` | Refresh saved sign-in status without signing in again. Owner/admin only |
    | `/model [name\|default\|list\|status] [-s\|--session\|-a\|--agent\|-g\|--global]` | Show or select a model. `-s` changes only this session; owner/admin `-a` and `-g` also update configured defaults |
    | `/models [provider] [page] [limit=<n>\|all]` | List configured/auth-available providers or models |
    | `/queue <mode>` | Manage active-run queue behavior. See [Queue](/concepts/queue) and [Queue steering](/concepts/queue-steering) |
    | `/followup <message>` | Run this message as a new turn, waiting behind current and already-queued work. Leaves the stored queue mode unchanged. See [Queue](/concepts/queue) |
    | `/steer <message>` | Inject guidance into the active run. Alias: `/tell`. See [Steer](/tools/steer) |

    <AccordionGroup>
      <Accordion title="verbose / trace / fast / reasoning safety">
        - `/verbose` is for debugging — keep it **off** in normal use.
        - `/trace` reveals only plugin-owned trace/debug lines. Normal verbose chatter stays off.
        - `/fast auto|on|off|ultrafast` persists a session override. `/fast ultra` is shorthand for `/fast ultrafast` and stores the same value. Use `/fast default` or the Sessions UI `inherit` option to clear it.
        - `/fast` is provider-specific: Fast maps to priority on OpenAI/Codex. Codex requests Ultrafast only for an explicit `"ultrafast"` selection when the app-server catalog advertises it for the model; set `appServer.enableUltrafast: false` to send ordinary Fast instead. Direct Anthropic Fast requests map to `service_tier=auto` or `standard_only`.
        - `/reasoning`, `/verbose`, and `/trace` are risky in group settings — they may reveal internal reasoning or plugin diagnostics. Keep them off in group chats.

      </Accordion>
    </AccordionGroup>

  </Accordion>

  <Accordion title="Discovery and status">
    | Command | Description |
    | --- | --- |
    | `/help` | Show the short help summary |
    | `/commands` | Show the generated command catalog |
    | `/tools [compact\|verbose]` | Show what the current agent can use right now |
    | `/status` | Show execution/runtime status, Gateway and system uptime, plugin health, plus provider usage/quota |
    | `/status plugins` | Show detailed plugin health: load errors, quarantines, channel plugin failures, dependency issues, compatibility notices, and informational diagnostics in a separate bounded section. Requires `commands.plugins: true` |
    | `/goal [status\|start\|edit\|pause\|resume\|complete\|block\|clear] ...` | Manage the current session's durable [goal](/tools/goal) |
    | `/dashboard [request]` | Create or update the current session's dashboard using the Control UI dashboard workflow |
    | `/diagnostics [note]` | Owner-only support-report flow. Asks for exec approval every time |
    | `/openclaw <request>` | Run the OpenClaw setup and repair helper from an owner DM |
    | `/context [list\|detail\|map\|json\|help]` | Prompt budget card (bare), or explain how context is assembled |
    | `/whoami` | Show your sender id. Alias: `/id` |
    | `/usage off\|tokens\|full\|reset\|cost` | Control the per-response usage footer (`reset`/`inherit`/`clear`/`default` clears the session override to re-inherit the configured default) or print a local cost summary |
  </Accordion>

`/dashboard` is a built-in command. A user skill named `dashboard` gets the slash
alias `/dashboard_2`; `$dashboard` and `/skill dashboard` still select it.

  <Accordion title="Skills, allowlists, approvals">
    | Command | Description |
    | --- | --- |
    | `/skill <name> [input]` | Run a skill by name |
    | `/learn [request]` | Learn from the current conversation or named sources: procedures become [Skill Workshop](/tools/skill-workshop) skills, and facts and preferences go to the selected memory plugin when it supports learning |
    | `/learn undo <id>` | Owner-only. Revert every skill change one background review made, as the notice's **Undo** button does |
    | `/loop [interval] <prompt>` | Owner-only. Repeat a prompt in this conversation; omit the interval for self-paced checks |
    | `/loop status` | Owner-only. List loops bound to this conversation |
    | `/loop stop [name]` | Owner-only. Stop matching loops bound to this conversation |
    | `/allowlist [list\|add\|remove] ...` | Manage allowlist entries. Text-only |
    | `/approve <id> <decision>` | Resolve exec, plugin, or OpenClaw change approval prompts |
    | `/btw <question>` | Ask a side question without changing session context. Alias: `/side`. See [BTW](/tools/btw) |
  </Accordion>

  <Accordion title="Subagents and ACP">
    | Command | Description |
    | --- | --- |
    | `/subagents list\|log\|info` | Inspect sub-agent runs for the current session |
    | `/continuations [list]` | List the session's queued continuation work (`continue_work` wakes and delegates not yet spawned) with ids, and the bracket elections held for this session to reconcile. Text-only |
    | `/continuations cancel <id> [id...]` | Owner-only. Cancel exactly the named continuation records and reply with a receipt per id. `/new` and `/reset` keep queued continuation work; this is how you stop it. Text-only |
    | `/continuations reconcile <id> [id...]` | Owner-only. End a held bracket election that a sub-agent's run could not prove: it is cancelled without dispatch and a receipt follows. Only the requesting session and agent can reconcile it. Text-only |
    | `/acp spawn\|cancel\|steer\|close\|sessions\|status\|set-mode\|set\|cwd\|permissions\|timeout\|model\|reset-options\|doctor\|install\|help` | Manage ACP sessions and runtime options. Runtime controls require external owner or internal Gateway admin identity |
    | `/session unbind` | Detach the current conversation without closing its agent session |
    | `/agents` | List thread-bound agents for the current session |
  </Accordion>

  <Accordion title="Owner-only writes and admin">
    | Command | Requires | Description |
    | --- | --- | --- |
    | `/config show\|get\|set\|unset` | `commands.config: true` | Read or write `openclaw.json`. Owner-only |
    | `/mcp show\|get\|set\|unset` | `commands.mcp: true` | Read or write OpenClaw-managed MCP server config. Owner-only |
    | `/plugins list\|inspect\|show\|get\|install\|enable\|disable` | `commands.plugins: true` | Inspect or mutate plugin state. Owner-only for writes. Alias: `/plugin` |
    | `/debug show\|set\|unset\|reset` | `commands.debug: true` | Runtime-only config overrides. Owner-only |
    | `/restart` | `commands.restart: true` (default) | Restart OpenClaw |
    | `/update` | `commands.restart: true` (default), owner | Update OpenClaw using its configured update channel; works with default tool profiles. See notice delivery rules below |
    | `/send on\|off\|inherit` | owner | Set send policy |

    `/update` runs the same update as the `gateway` tool's `update.run` action
    and the Control UI, without needing a working model. Chat access alone does
    not grant permission to update.

    External update notices go only to destinations listed in
    `commands.ownerAllowFrom` or a linked administrator's direct conversation,
    and require the destination account's `actions.sendMessage` policy to allow
    sends. A skipped notice stays in the update run record and Control UI. See
    [Updating from chat](/install/updating#from-chat).

  </Accordion>

  <Accordion title="Voice, TTS, channel control">
    | Command | Description |
    | --- | --- |
    | `/tts on\|off\|status\|chat\|latest\|provider\|limit\|summary\|audio\|help` | Control TTS. See [TTS](/tools/tts) |
    | `/activation mention\|always` | Set group activation mode |
    | `/bash <command>` | Run a shell command on the host, or in the session's sandbox when the session requires one. Alias: `! <command>`. Requires `commands.bash: true` |
    | `!poll [sessionId]` | Check a background bash job |
    | `!stop [sessionId]` | Stop a background bash job |
  </Accordion>
</AccordionGroup>

### Bundled plugin commands

| Command                                                                             | Description                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/pair [qr\|status\|pending\|approve\|cleanup\|notify]`                             | Manage device pairing. See [Pairing](/channels/pairing)                                                                                                                                        |
| [`/voice`](/nodes/talk#choose-a-talk-voice-from-chat) `status\|list\|set <voiceId>` | Manage Talk voice config. Discord native name: `/talkvoice`                                                                                                                                    |
| `/codex <action> ...`                                                               | Bind, steer, and inspect the Codex app-server harness (status, threads, resume, model, fast, permissions, compact, review, mcp, skills, and more). See [Codex harness](/plugins/codex-harness) |

LINE-only: `/card ...` (rich card presets, see [LINE](/channels/line))

QQBot-only: `/bot-ping`, `/bot-version`, `/bot-help`, `/bot-upgrade`, `/bot-logs`

### Skill commands

User-invocable skills are exposed as slash commands:

- `/skill <name> [input]` always works as the generic entrypoint.
- A [Skill Library](/tools/skills#personal-skills-on-a-shared-gateway) import slug also works with `/skill` when it matches one visible skill. Exact command and skill names take precedence.
- Skills may register as direct commands using their declared skill name.
- Native skill-command registration is controlled by `commands.nativeSkills` and
  `channels.<provider>.commands.nativeSkills`.
- Names are sanitized to `a-z0-9_` (max 32 chars). Collisions within an agent’s menu get numeric suffixes.
- A shared menu omits a shortcut that selects different skills for different agents.

<AccordionGroup>
  <Accordion title="Skill command dispatch">
    By default, skill commands route to the model as a normal request.

    Skills can declare `command-dispatch: tool` to route directly to a tool
    (fixed rules, no model involvement).

  </Accordion>
  <Accordion title="Native command arguments">
    Discord uses autocomplete for dynamic options and button menus when required
    args are omitted. Telegram and Slack show a button menu for commands with
    choices. Dynamic choices resolve against the target session model, so model-
    specific options like `/think` levels follow the session's `/model` override.
  </Accordion>
</AccordionGroup>

## `/tools`: what the agent can use now

`/tools` answers a runtime question: **what this agent can use right now in this
conversation** — not a static config catalog.

```text
/tools         # compact view
/tools verbose # with short descriptions
```

Results are session-scoped. Changing agent, channel, thread, sender
authorization, or model can change the output. For profile and override editing,
use the Control UI Tools panel or config surfaces.

Managed sessions on supported runtimes include brokered GitHub tools when tool
policy allows them. Listing a tool does not grant permission to run its actions.

## `/loop`: recurring conversation work

`/loop` is owner-only because it uses the cron control-plane tool. `/loop 5m check deploy status` asks the agent to create a fixed-cadence cron job in the current conversation. Without an interval, `/loop watch for new issues` creates a self-paced loop that checks more often while active and backs off toward 1 hour while quiet. `/loop status` lists the conversation's loop jobs. `/loop stop [name]` removes them.

## `/model`: model selection

Use `-s` to change only the current session, `-a` to also update the agent default, or `-g` to also update the shared global default. The long forms are `--session`, `--agent`, and `--global`. An explicit scope overrides `agents.defaults.modelSelectionScope`.

Without a flag or that optional setting, `/model <model>` changes only the current session, including for owners/admins. Set `agents.defaults.modelSelectionScope` to `"agent"` or `"global"` only when you want unqualified selections to update that default. The setting does not grant permission to write configured defaults. See [Model selection scope](/gateway/config-agents/models#agentsdefaultsmodelselectionscope).

Prefer choosing the model when creating a session; changing it mid-session can change context limits, tool behavior, and prompt caching. See [Choose a model for a session](/concepts/models#choose-a-model-for-a-session). If a run is active, the switch applies at the next clean retry point.

Configured `/<alias>` shorthands come from `agents.defaults.models` and the current agent's `agents.entries.<id>.models`, and accept the same scope and `--runtime` options as `/model <alias>`; another agent's aliases do not apply. `/default` is a built-in shorthand for `/model default` and works without configured aliases.

In text commands, select a model by `provider/model` or a configured alias.
Numeric selections such as `/model 3` are not supported.

```text
/model             # show current model and usage guidance
/model list        # browse providers (same as /models)
/models openai     # list models from a provider
/model openai/gpt-5.4    # configured scope, or session-only when unset
/model openai/gpt-5.4 -s # explicit session scope
/model openai/gpt-5.4 -a # session + agent default update request
/model openai/gpt-5.4 -g # session + global default update request
/model default -s        # clear this session's model selection; use configured default
/model opus@anthropic:default -s # pin this profile for the current session
/model "openai/gpt-5.4"@"openai:owner+work@example.com" -s # quote account names with special characters
/model default     # use configured default, following the selected scope
/model status      # detailed view with endpoint and API mode
```

For plain-text model browsing, `/models openai limit=5` selects a custom page size
(`size=5` is an alias). Emitted **More** and out-of-range **Try** commands retain
that size; omit it for the default 20 models per page, or use `all` to disable pagination.

On Discord, the bare native `/model` and `/models` commands open an interactive
picker. Choose a provider and model from the dropdowns, then select **Submit**.
Discord follows the direct command behavior, including `modelSelectionScope`.
Telegram model browsing uses callback buttons. Selections always remain session-only.
The picker respects `agents.defaults.modelPolicy.allow`,
including `provider/*` entries. Without an explicit allowlist, model entries and
aliases do not restrict selection.

`-a` updates only the current agent's configured primary, even when it previously
inherited the global default. `-g` updates the shared fallback, not every agent's
explicit primary. Unpinned sessions and cron jobs that inherit the changed
default use it on their next run. Selecting the effective configured default
clears the session pin, but `-a` or `-g` still writes that default.
`/model default -s` clears the session pin
without writing defaults; compatible auth pins remain. Without owner/admin
authority, explicit `-a` or `-g` requests are rejected. Default updates finish
after the command reply; a failed write does not revert the session selection.

## `/config`: on-disk config writes

<Note>
  Owner-only. Disabled by default — enable with `commands.config: true`.
</Note>

```text
/config show
/config show channels.whatsapp.responsePrefix
/config get channels.whatsapp.responsePrefix
/config set channels.whatsapp.responsePrefix="[openclaw]"
/config unset channels.whatsapp.responsePrefix
```

Config is validated before write. Invalid changes are rejected. `/config`
updates persist across restarts.

## `/mcp`: MCP server config

<Note>
  Owner-only. Disabled by default — enable with `commands.mcp: true`.
</Note>

```text
/mcp show
/mcp show context7
/mcp set context7={"command":"uvx","args":["context7-mcp"]}
/mcp unset context7
```

`/mcp` stores config in OpenClaw config, not embedded-agent project settings.
`/mcp show` redacts credentials and secret-shaped arguments. From a group, the
configuration is sent privately to the owner; without a private owner route, the
command asks the owner to retry from a direct chat.

## `/debug`: runtime-only overrides

<Note>
  Owner-only. Disabled by default — enable with `commands.debug: true`.
  Overrides apply immediately to new config reads but do **not** write to disk.
</Note>

```text
/debug show
/debug set channels.whatsapp.responsePrefix="[openclaw]"
/debug set channels.whatsapp.allowFrom=["+1555","+4477"]
/debug unset channels.whatsapp.responsePrefix
/debug reset
```

## `/plugins`: plugin management

<Note>
  Owner-only for writes. Disabled by default — enable with `commands.plugins: true`.
</Note>

```text
/plugins
/plugins list
/plugin show context7
/plugins enable context7
/plugins disable context7
/plugins install <package>
/plugins install npm:@openclaw/<official-package>
/plugins install npm:<package> --force
/plugins install git:<repository>@<ref> --force
```

`/plugins enable|disable` and `/plugins install` apply to the running Gateway
without a restart; new agent turns use the updated plugins. See
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

Package specs default to ClawHub; bare plugin ids also match bundled and
official catalog shortcuts. Use `npm:<package>` to select npm explicitly.
Arbitrary npm, git, archive, `npm-pack:`, and local path sources show a
provenance warning and require a trailing `--force` after you review the source.
`--force` also permits replacing an existing install. It does not bypass
`security.installPolicy` or installer security checks, and blocked ClawHub
releases stay non-installable. Marketplace, linked, and pinned installs are
shell-only.

`/plugins inspect <child>` (also `show` or `get`) and `/plugins inspect all`
include shared package install metadata for multi-entry plugins, or
`install: null` when package ownership is missing or ambiguous.

When `/plugins install` or `/plugins enable` requires capability consent, it
returns the plugin's declared capabilities and an exact retry command. Review
that reply, then rerun with `--accept-capabilities`:

```text
/plugins install <package> --accept-capabilities
/plugins enable <plugin-id> --accept-capabilities
```

Bundled plugins and verified plugins from OpenClaw's official catalog are exempt
from capability consent. Third-party capability consent is separate from the
source acknowledgement provided by `--force`.

## `/trace`: plugin trace output

```text
/trace          # show current trace state
/trace on
/trace off
```

`/trace` reveals session-scoped plugin trace/debug lines without full verbose
mode. It does not replace `/debug` (runtime overrides) or `/verbose` (normal
tool output).

## `/btw`: side questions

`/btw` is a quick side question about the current session context. Alias: `/side`.

Questions can span multiple lines or start on the line after `/btw` or `/side`. Pasted errors, blank lines, and indentation are preserved in the question.

```text
/btw what are we doing right now?
/side what changed while the main run continued?
```

It runs as a fork of the current session (same model and history) with
read-only tools; in Codex harness sessions it runs as an ephemeral Codex side
thread with the parent thread's native tools. It does not change future session
context and is not written to transcript history. In the Control UI, `/btw` and `/side` open
Side chat. See [BTW side questions](/tools/btw) for the full behavior.

## Surface notes

<AccordionGroup>
  <Accordion title="Session scoping per surface">
    - **Text commands:** run in the normal chat session (DMs share `main`, groups have their own session).
    - **Native Discord commands:** `agent:<agentId>:discord:slash:<userId>`
    - **Native Slack commands:** `agent:<agentId>:slack:slash:<userId>` (prefix configurable via `channels.slack.slashCommand.sessionPrefix`)
    - **Native Telegram commands:** run in the chat session like text commands.
    - Native commands restore an archived command-source session in place before running.
    - **`/login`** requires a private chat or Control UI session. It shows provider buttons without starting sign-in. API keys and local setup use the Control UI handoff. `/login codex` selects OpenAI device pairing.
    - **`/login openrouter`** sends a browser sign-in action through the Gateway's managed HTTPS address. Approve access in your browser, then return to chat for the saved result. See [OpenRouter](/providers/openrouter#getting-started) for address requirements. Use `/login cancel` to cancel a pending sign-in.
    - After login, if model restrictions hide every model of the provider, OpenClaw adds `<provider>/*` to them and says so in the completion message. Restrictions that already name some of the provider's models stay unchanged.
    - Chat login applies saved credentials directly to the running Gateway. If sign-in status cannot be confirmed, use `/login refresh`, then `/models`; you do not need to repeat authentication.
    - **`/stop`** aborts the active run and stops its ordinary Gateway or sandbox commands, and reports an error if cleanup cannot be confirmed. Services started with `background: true` keep running; stop those separately with their process handle.

  </Accordion>
  <Accordion title="Slack specifics">
    `channels.slack.slashCommand` supports a single `/openclaw`-style command.
    With `commands.native: true`, create one Slack slash command per built-in
    command. Register `/agentstatus` (not `/status`) because Slack reserves
    `/status`. Text `/status` still works in Slack messages.
  </Accordion>
  <Accordion title="Fast path and inline shortcuts">
    - Command-only messages from allowlisted senders are handled immediately (bypass queue + model).
    - Inline shortcuts (`/help`, `/commands`, `/status`, `/whoami`) can accompany task text in messages starting with `/`, and are stripped before the model sees the remaining text. Mid-sentence mentions such as `Please explain /status` do not run a shortcut.
    - In the Control UI, a non-skill slash command selected from the menu in the middle of a draft runs on its own and leaves the rest of the draft unsent. Tab completes without sending. Without menu selection, Enter sends slash-like prose as one message.
    - A slash command at the start of the draft takes the following text as arguments; selecting `/goal` opens Goal mode with that text as the objective.
    - Selecting a skill from slash completion inserts a `$skill-name` reference (for example, `Please use $weather to check Sydney`).
    - On external channels, unauthorized text command-only messages are silently ignored. Inline `/...` tokens are treated as plain text. Native `/compact` returns an authorization refusal when a channel-admitted sender cannot use the command. Reset denials show a permission reply only when the request and reply stay in WebChat.

  </Accordion>
  <Accordion title="Argument notes">
    - Commands accept an optional `:` between the command and args (`/think: high`, `/send: on`).
    - `/new <model>` accepts a model alias, `provider/model`, or a provider name (fuzzy match). If no match, the text is treated as the message body. `/new default` clears a pinned session model and starts on the configured default, like `/model default`.
    - `/allowlist add|remove` requires `commands.config: true` and honors channel `configWrites`.

  </Accordion>
</AccordionGroup>

## Provider usage and status

- **Provider usage/quota** (e.g., "Claude 80% left") shows in `/status` for the current model provider when usage tracking is enabled.
- **Execution vs runtime:** `/status` reports `Execution` for the effective sandbox path and `Runtime` for who is running the session: `OpenClaw Default`, `OpenAI Codex`, a CLI backend, or an ACP backend.
- **Per-response tokens/cost:** controlled by `/usage off|tokens|full`.
- `/model status` is about models/auth/endpoints, not usage.

## Related

<CardGroup cols={2}>
  <Card title="Skills" href="/tools/skills" icon="puzzle-piece">
    How skill slash commands are registered and gated.
  </Card>
  <Card title="Creating skills" href="/tools/skills#create-a-skill" icon="hammer">
    Build a skill that registers its own slash command.
  </Card>
  <Card title="BTW" href="/tools/btw" icon="comments">
    Side questions without changing session context.
  </Card>
  <Card title="Steer" href="/tools/steer" icon="compass">
    Guide the agent mid-run with `/steer`.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="sliders">
    Settings that change how slash commands are resolved and gated.
  </Card>
  <Card title="OpenProse migration" href="/prose" icon="pen-nib">
    Where the removed `/prose` command went.
  </Card>
</CardGroup>
