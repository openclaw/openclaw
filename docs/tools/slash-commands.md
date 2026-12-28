---
title: "Slash commands"
sidebarTitle: "Slash commands"
summary: "All slash commands, directives, and inline shortcuts, with their configuration and permissions."
read_when:
  - Using or configuring chat commands
  - Debugging command routing or permissions
  - Understanding how skill commands are registered
---

OpenClaw recognizes a command only when your message starts with `/`. Text such as
`Send /model to choose another model.` is not a command.

`! <cmd>` (or `/bash <cmd>`) runs a shell command on the Gateway host, or in the session's sandbox when the
session requires one. It needs command authorization and elevated access. A single `!` requests help.
Punctuation such as `!?? Really?` or `!!!` and Markdown images such as `![diagram](image.png)` stay in chat.

In a conversation bound to an ACP session, normal text goes to the ACP harness, but `/acp ...`, `/status`, and
`/session` still go to OpenClaw.

## Three command types

<CardGroup cols={3}>
  <Card title="Commands" icon="terminal">
    Messages with only a command, such as `/new`. The Gateway handles them.
  </Card>
  <Card title="Directives" icon="sliders">
    `/think`, `/fast`, `/verbose`, `/trace`, `/reasoning`, `/elevated`,
    `/exec`, `/model`, `/queue`. Send one alone to change the session, or put it
    before a task to change only that message.
  </Card>
  <Card title="Inline shortcuts" icon="bolt">
    `/help`, `/commands`, `/status`, `/whoami`. They run immediately, and the
    model sees only the remaining text. Text after a leading `/commands` is a
    search instead and does not reach the model. Authorized senders only.
  </Card>
</CardGroup>

You can chain directives before a task: `/think high /verbose on explain this code`. There are two exceptions to
the session rule:

- `/exec security=... ask=...` always applies only to its own message. For the whole session, use
  [session permission modes](/gateway/permission-modes). `/exec host=... node=...` sent alone does persist.
- `/model` and `/<alias>` change the session even when they come before a task.

Directives from unauthorized senders are treated as plain text. A mistyped mode such as `/queue backlog` returns
an error.

Command replies stay in the session history, and the model can see most of them. Login codes, pairing codes, and
sensitive `/config set` and `/debug set` values are redacted. `/btw` and `/side` are not recorded.

## Fork a conversation

`/fork [title]` copies the current conversation into a new session. In the Control UI, it opens the new session.
**Fork from here** on a message copies only the conversation before that message.

In a Telegram forum topic, `/fork` creates a new topic in the same supergroup, so the same people can read it.
Thread bindings must be enabled and the bot needs **Manage Topics**. DMs, channel-direct topics, and groups without
topics are not supported.

A fork does not copy the workspace or undo changes to files. If a run is active, the fork ends at the last completed
turn. If `/fork` reports a problem, check the thread list before you retry, because the new topic may exist.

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
  Reads `/...` commands in chat messages. Channels without native commands
  (WhatsApp, WebChat, Signal, iMessage, Google Chat, Microsoft Teams) accept
  text commands even when this is `false`.
</ParamField>

<ParamField path="commands.native" type='boolean | "auto"' default='"auto"'>
  Registers native commands. Auto: on for Discord/Telegram. Off for Slack.
  Override per channel with `channels.<provider>.commands.native`. After you set
  `false` on Discord, old commands may stay visible until removed.
</ParamField>

<ParamField path="commands.nativeSkills" type='boolean | "auto"' default='"auto"'>
  Registers skill commands natively when supported. Auto: on for
  Discord/Telegram. Off for Slack. Override with
  `channels.<provider>.commands.nativeSkills`.
</ParamField>

<ParamField path="commands.bash" type="boolean" default="false">
  Enables `! <cmd>` and `/bash <cmd>`. Requires `tools.elevated` allowlists.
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
  Enables `/restart`, `/update`, restart and update through the `gateway` tool in external chats, and external `SIGUSR2` restart requests.
</ParamField>

<ParamField path="commands.ownerAllowFrom" type="string[]">
  Who can use owner-only commands. This is separate from `commands.allowFrom` and
  DM pairing. Use the channel's direct-user target, for example
  `discord:user:123456789012345678` or `telegram:123456789`. An entry applies to
  every account of that channel. To limit it to one account, use
  `account:<channelId>:<accountId>:<senderId>`, for example
  `account:nextcloud-talk:personal:users/alice`.
</ParamField>

If `/restart` or `/update` refuses you, the reply shows the configuration command that adds your ID. CLI pairing
approval makes the sender an owner only with `--owner`, and only when no owner is configured. The Control UI has an
owner checkbox for pairing.

Some channel plugins allow commands from owners only, whatever your allowlists say.

<ParamField path="commands.allowFrom" type="object">
  Who can use commands and directives, per provider. A provider entry overrides
  `"*"`. When either supplies a list for the current provider, that list controls
  command authorization, except for Gateway clients with `operator.admin`. If
  neither supplies a list, the channel's allowlists and pairing apply. Discord
  entries accept bare user IDs, `user:<id>`, or `discord:<id>`.
</ParamField>

Gateway clients are matched like this:

- Users with a verified login match by profile ID.
- Clients other than the Control UI can match by application ID, such as `cli`.
- Clients that use the shared token or password have no identity, so the `"*"` list blocks them. Give them
  `operator.admin`, or list your senders under channel keys such as `commands.allowFrom.telegram` and omit `"*"`.

A denied text command from a channel sender gets no reply. Denied native commands and Gateway clients get a refusal.

`/new` and `/reset` do not need owner access, except on channels that allow only owners to use commands. If
`commands.allowFrom` is set, it applies. Gateway clients need `operator.admin` to reset. If a reset is refused, ask your
Gateway administrator, or send your message without the command.

## Command list

The commands you see depend on your config, channel, plugins, and skills.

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

    `/export-session` with a path replaces an existing file. Omit the path to
    get a new filename. Exports include messages marked hidden.

    <Note>
      In the [Control UI](/web/control-ui/chat), `/new` normally opens a separate
      chat, even from the main session. If you see **Reset conversation?**,
      confirming resets the current conversation and keeps your dashboard.
      In both cases, text after `/new` becomes the first message and doesn't choose a model.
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
    | `/followup <message>` | Run this message as a new turn after current and queued work. See [Queue](/concepts/queue) |
    | `/steer <message>` | Inject guidance into the active run. Alias: `/tell`. See [Steer](/tools/steer) |

    - `/reasoning`, `/verbose`, and `/trace` can reveal internal reasoning or plugin diagnostics. Keep them off in group chats.
    - `/fast` persists for the session. Use `/fast default` to clear it. `/fast ultra` is the same as `/fast ultrafast`.
    - What fast mode does depends on the provider. OpenAI and Codex use priority processing, and Anthropic uses `service_tier`. Codex uses Ultrafast only when the model offers it. Set `appServer.enableUltrafast: false` to turn that off.

  </Accordion>

  <Accordion title="Discovery and status">
    | Command | Description |
    | --- | --- |
    | `/help` | Show the short help summary |
    | `/commands [words]` | Show the generated command catalog, or search it |
    | `/tools [compact\|verbose]` | Show what the current agent can use right now |
    | `/status` | Show execution/runtime status, Gateway and system uptime, plugin health, plus provider usage/quota |
    | `/status plugins` | Show plugin load errors, dependency issues, and compatibility notices. Requires `commands.plugins: true` |
    | `/goal [status\|start\|edit\|pause\|resume\|complete\|block\|clear] ...` | Manage the session's [goal](/tools/goal) |
    | `/dashboard [request]` | Create or update the session's dashboard |
    | `/diagnostics [note]` | Owner-only support-report flow. Asks for exec approval every time |
    | `/openclaw <request>` | Run the OpenClaw setup and repair helper from an owner DM |
    | `/context [list\|detail\|map\|json\|help]` | Prompt budget card (bare), or explain how context is assembled |
    | `/whoami` | Show your sender id. Alias: `/id` |
    | `/usage off\|tokens\|full\|reset\|cost` | Set the per-response usage footer, or print a local cost summary. `reset` (or `inherit`, `clear`, `default`) returns to the configured default |
  </Accordion>

  <Accordion title="Skills, allowlists, approvals">
    | Command | Description |
    | --- | --- |
    | `/skill <name> [input]` | Run a skill by name |
    | `/learn [request]` | Learn from the current conversation or named sources. See [Skill Workshop](/tools/skill-workshop#learn) |
    | `/learn undo <id>` | Owner-only. Undo everything one background review changed |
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
    | `/update` | `commands.restart: true` (default), owner | Update OpenClaw using its configured update channel |
    | `/send on\|off\|inherit` | owner | Set send policy |

    `/update` works without a working model. Update notices go only to
    destinations in `commands.ownerAllowFrom` or a linked administrator's direct
    conversation, on accounts whose `actions.sendMessage` policy allows sends.
    See [Updating from chat](/install/updating#from-chat).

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

- `/skill <name> [input]` always works. It also accepts a
  [Skill Library](/tools/skills#personal-skills-on-a-shared-gateway) slug that matches one skill.
- Many skills also have their own command. Names use `a-z0-9_` (max 32 characters), and duplicates get a number. For
  example, a skill named `dashboard` gets `/dashboard_2`.
- A skill that declares `command-dispatch: tool` runs a tool directly, without the model.
- `commands.nativeSkills` and `channels.<provider>.commands.nativeSkills` control native registration.

If you omit an argument, Discord, Telegram, and Slack can show buttons for the choices.

## `/tools`: what the agent can use now

`/tools` lists what the agent can use in this conversation. The list can change with the agent, channel, thread,
sender, or model.

```text
/tools         # compact view
/tools verbose # with short descriptions
```

To change profiles and overrides, use the Control UI Tools panel or config.

## `/loop`: recurring conversation work

`/loop` is owner-only.

```text
/loop 5m check deploy status    # every 5 minutes
/loop watch for new issues      # self-paced, up to 1 hour apart while quiet
/loop status                    # list this conversation's loops
/loop stop [name]               # remove them
```

## `/model`: model selection

| Flag              | Changes                                                                |
| ----------------- | ---------------------------------------------------------------------- |
| none              | This session only, unless `agents.defaults.modelSelectionScope` is set |
| `-s`, `--session` | This session only                                                      |
| `-a`, `--agent`   | This session and the agent's default. Owner/admin only                 |
| `-g`, `--global`  | This session and the shared global default. Owner/admin only           |

[Model selection scope](/gateway/config-agents/models#agentsdefaultsmodelselectionscope) can default to
`"agent"` or `"global"`. Compact `/model model@profile` picks in the Control UI and TUI stay in this chat.
Add `-a` or `-g` to change a default.

[Choose the model when starting a session](/concepts/models#choose-a-model-for-a-session)
to avoid mid-chat changes to context limits, tool behavior, and prompt caching.

Use `provider/model` or a configured alias. `/<alias>` accepts the same options for aliases in
`agents.defaults.models` and `agents.entries.<id>.models`. `/default` means `/model default`.
During automatic fallback, name the model when switching accounts.

To also switch the session's agent runtime, add `--runtime <runtime>`. `--runtime default` follows your config.

```text
/model             # show current model and usage guidance
/model list        # browse providers (same as /models)
/models openai     # list models from a provider
/model openai/gpt-5.4    # configured scope, or session-only when unset
/model openai/gpt-5.4 -s # explicit session scope
/model openai/gpt-5.4 -a # session + agent default update request
/model openai/gpt-5.4 -g # session + global default update request
/model default -s        # clear this session's model selection; use configured default
/model @google:work # switch saved accounts on this model for this session
/model opus@anthropic:default -s # select model and account
/model "openai/gpt-5.4"@"openai:owner+work@example.com" -s # quote account names with special characters
/model default     # use configured default, following the selected scope
/model status      # detailed view with endpoint and API mode
```

In text, `/models openai limit=5` sets the page size (default 20), and `all` shows every model.

On Discord, `/model` and `/models` open a picker. On Telegram, you choose with buttons, and the choice applies to the
session only. The pickers show only models that `agents.defaults.modelPolicy.allow` permits.

`-g` does not change agents that have their own primary model. Sessions and cron jobs that inherit a changed default
use it on their next run. If writing the default fails, the session still uses the model you chose.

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

OpenClaw validates the config before writing and rejects invalid changes.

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

`/mcp show` redacts credentials. In a group, OpenClaw sends the configuration to the owner privately, or asks the owner
to retry in a direct chat.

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

Changes apply to the running Gateway without a restart. New agent turns use the updated plugins.

Package names install from ClawHub by default. Sources outside ClawHub and the official catalog show a warning and need
`--force` after you review them. `--force` can also replace an existing install. It does not bypass
`security.installPolicy` or blocked ClawHub releases. Marketplace, linked, and pinned installs work only from the shell.

If a third-party plugin needs your consent, the reply lists the capabilities it declares. Review them, then run the
command again with `--accept-capabilities`:

```text
/plugins install <package> --accept-capabilities
/plugins enable <plugin-id> --accept-capabilities
```

## `/trace`: plugin trace output

```text
/trace          # show current trace state
/trace on
/trace off
```

`/trace` shows a plugin's trace and debug lines without full verbose mode.

## `/btw`: side questions

`/btw` asks a quick side question about the current session. Alias: `/side`. A question can span several lines.

```text
/btw what are we doing right now?
/side what changed while the main run continued?
```

The answer uses the session's history and model with read-only tools (Codex sessions use Codex's own tools). It does not
affect later turns. In the Control UI, it opens Side chat. See [BTW side questions](/tools/btw).

## Surface notes

<AccordionGroup>
  <Accordion title="Session scoping per surface">
    - **Text commands and native Telegram commands** run in the normal chat session.
    - **Native Discord commands** use `agent:<agentId>:discord:slash:<userId>`.
    - **Native Slack commands** use `agent:<agentId>:slack:slash:<userId>`. Change the prefix with `channels.slack.slashCommand.sessionPrefix`.

  </Accordion>
  <Accordion title="Signing in with /login">
    - `/login` needs a private chat or a Control UI session. It shows provider buttons. API keys and local setup continue in the Control UI.
    - `/login codex` uses OpenAI device pairing. `/login openrouter` opens a browser sign-in; see [OpenRouter](/providers/openrouter#getting-started) for address requirements. `/login cancel` cancels a pending sign-in.
    - New credentials apply to the running Gateway. If the status is unclear, use `/login refresh`, then `/models`. You do not need to sign in again.
    - If your model restrictions hide every model of the provider, OpenClaw adds `<provider>/*` to them and tells you.

  </Accordion>
  <Accordion title="Stopping work with /stop">
    `/stop` ends the active run and its commands, and reports an error if it cannot confirm that. Services started with `background: true` keep running, so stop those separately.

  </Accordion>
  <Accordion title="Slack specifics">
    `channels.slack.slashCommand` supports a single `/openclaw`-style command.
    With `commands.native: true`, create one Slack slash command per built-in
    command. Register `/agentstatus` (not `/status`) because Slack reserves
    `/status`. Text `/status` still works in Slack messages.
  </Accordion>
  <Accordion title="Commands inside a message">
    - Inline shortcuts work only in messages that start with `/`. `Please explain /status` does not run a command.
    - In the Control UI, a command you select from the menu in the middle of a draft runs on its own and leaves the draft unsent. Selecting a skill inserts a `$skill-name` reference instead.
    - On external channels, text commands from unauthorized senders are ignored.

  </Accordion>
  <Accordion title="Argument notes">
    - Commands accept an optional `:` between the command and args (`/think: high`, `/send: on`).
    - `/new <model>` accepts an alias, `provider/model`, or a provider name. If nothing matches, the text becomes your message. `/new default` starts with the configured default model.
    - `/allowlist add|remove` requires `commands.config: true` and honors channel `configWrites`.

  </Accordion>
</AccordionGroup>

## Provider usage and status

- `/status` shows the provider's usage or quota when usage tracking is enabled. It also shows `Execution` (host or sandbox)
  and `Runtime` (OpenClaw, Codex, a CLI backend, or an ACP backend).
- `/usage off|tokens|full` controls tokens and cost on each response.
- `/model status` shows models, auth, and endpoints, not usage.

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
