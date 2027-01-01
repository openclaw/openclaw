---
summary: "Bind a conversation or thread to an ACP session, and configure persistent bindings[] entries"
title: "ACP agents bindings"
read_when:
  - Binding a message-channel conversation to a persistent ACP session
  - Setting up conversation-bound ACP sessions on messaging channels
  - You are configuring top-level bindings[] entries with type acp
---

## Bound sessions

<a id="mental-model" />

You can bind a chat (a Discord channel, Telegram topic, or iMessage chat) to an ACP
session. Messages in that chat then go to the harness, which works in its own directory
(`cwd`).

### Current-conversation binds

`/acp spawn <harness> --bind here` binds the current conversation to the
new ACP session, without a child thread. Later messages go to the same session; `/new` and `/reset` reset the session
in place; `/acp close` removes the binding.

Examples:

```text
/codex bind                                              # native Codex bind, route future messages here
/codex model gpt-5.4                                     # tune the bound native Codex thread
/codex stop                                              # control the active native Codex turn
/acp spawn codex --bind here                             # explicit ACP fallback for Codex
/acp spawn codex --thread auto                           # may create a child thread/topic and bind there
/acp spawn codex --bind here --cwd /workspace/repo       # same chat binding, Codex runs in /workspace/repo
```

<AccordionGroup>
  <Accordion title="Binding rules and exclusivity">
    - `--bind here` and `--thread ...` are mutually exclusive.
    - `--bind here` only works on channels that support it. Bindings persist across gateway restarts.
    - On Discord, `spawnSessions` gates child thread creation for `--thread auto|here` - not `--bind here`.
    - If you spawn to a different ACP agent without `--cwd`, OpenClaw inherits the **target agent's** workspace by default. Missing inherited paths (`ENOENT`/`ENOTDIR`) fall back to the backend default; other access errors (e.g. `EACCES`) surface as spawn errors.
    - `/acp ...`, `/status`, and `/session` are handled by OpenClaw, not sent to the harness. `/compact` does nothing here, because the harness manages its own context.

  </Accordion>
  <Accordion title="Thread-bound sessions">
    Messages in a bound thread go to its ACP session, and output returns to the same
    thread. The binding ends with `/session unbind`, close, archive, idle timeout, or
    maximum age. `/session unbind` leaves the ACP session running.

    Required settings:

    - `acp.enabled=true`
    - `acp.dispatch.enabled` is on by default (set `false` to pause automatic ACP thread dispatch; explicit `sessions_spawn({ runtime: "acp" })` calls still work).
    - Channel-adapter thread session spawns enabled (default: `true`):
      - Discord/Telegram: `session.threadBindings.spawnSessions=true`

  </Accordion>
  <Accordion title="Thread-supporting channels">
    **Discord** threads and channels, and **Telegram** topics (forum topics in groups and DM topics). Channel plugins can add support.

  </Accordion>
</AccordionGroup>

## Persistent channel bindings

For permanent bindings, add top-level `bindings[]` entries.

### Binding model

<ParamField path="bindings[].type" type='"acp"'>
  Marks a persistent ACP conversation binding.
</ParamField>
<ParamField path="bindings[].match" type="object">
  Identifies the target conversation. Per-channel shapes:

- **Discord channel/thread:** `match.channel="discord"` + `match.peer.id="<channelOrThreadId>"`
- **Slack channel/DM:** `match.channel="slack"` + `match.peer.id="<channelId|channel:<channelId>|#<channelId>|userId|user:<userId>|slack:<userId>|<@userId>>"`. Prefer stable Slack ids; channel bindings also match replies inside that channel's threads.
- **Telegram forum topic:** `match.channel="telegram"` + `match.peer.id="<chatId>:topic:<topicId>"`
- **WhatsApp DM/group:** `match.channel="whatsapp"` + `match.peer.id="<E.164|group JID>"`. Use E.164 numbers such as `+15555550123` for direct chats and WhatsApp group JIDs such as `120363424282127706@g.us` for groups.
- **iMessage DM/group:** `match.channel="imessage"` + `match.peer.id="<handle|chat_id:*|chat_guid:*|chat_identifier:*>"`. Prefer `chat_id:*` for stable group bindings.

</ParamField>
<ParamField path="bindings[].agentId" type="string">
  The owning OpenClaw agent id.
</ParamField>
<ParamField path="bindings[].acp.mode" type='"persistent" | "oneshot"'>
  Optional ACP override.
</ParamField>
<ParamField path="bindings[].acp.label" type="string">
  Optional operator-facing label.
</ParamField>
<ParamField path="bindings[].acp.cwd" type="string">
  Optional runtime working directory.
</ParamField>
<ParamField path="bindings[].acp.backend" type="string">
  Optional backend override.
</ParamField>

### Runtime defaults per agent

Use `agents.entries.*.runtime` to define ACP defaults once per agent:

- `agents.entries.*.runtime.type="acp"`
- `agents.entries.*.runtime.acp.agent` (harness id, e.g. `codex` or `claude`)
- `agents.entries.*.runtime.acp.backend`
- `agents.entries.*.runtime.acp.mode`
- `agents.entries.*.runtime.acp.cwd`

The same defaults apply when `openclaw agent --agent <id>` or the Gateway
`agent` method targets the agent without a binding: the agent's session runs
through ACP, and those turns do not need `agents.defaults.model`.

**Override precedence for ACP bound sessions:**

1. `bindings[].acp.*`
2. `agents.entries.*.runtime.acp.*`
3. Global ACP defaults (e.g. `acp.backend`)

**Model.** For an agent with `runtime.type: "acp"`, `agents.entries.*.model.primary` selects
the harness model. OpenClaw's own calls, such as `/btw`, use `agents.defaults.model` and
need their own provider credentials; the harness login does not cover them. Run
`openclaw doctor` to see both models for each ACP agent.

Fallbacks for those OpenClaw calls come from the agent's `model.fallbacks`, else
`agents.defaults.model.fallbacks`. `fallbacks: []` turns them off. Use OpenClaw model
references, not harness IDs. `/btw` has no fallback.

**Thinking.** OpenClaw uses the first of these that is set. Otherwise the harness keeps
its own default:

1. The agent's `thinkingDefault`
2. `agents.defaults.models["provider/model"].params.thinking`
3. `agents.defaults.thinkingDefault`

A changed model or thinking value applies to the existing session before its next turn. If
the harness rejects a value, the previous one stays. Removing a default does not reset the
session. To change thinking directly, use `/acp set thinking <level>`. An existing Codex
ACP session cannot switch to `off`.

### Example

```json5
{
  agents: {
    ownership: "explicit",
    entries: {
      codex: {
        runtime: {
          type: "acp",
          acp: {
            agent: "codex",
            backend: "acpx",
            mode: "persistent",
            cwd: "/workspace/openclaw",
          },
        },
      },
      claude: {
        runtime: {
          type: "acp",
          acp: { agent: "claude", backend: "acpx", mode: "persistent" },
        },
      },
    },
  },
  bindings: [
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "discord",
        accountId: "default",
        peer: { kind: "channel", id: "222222222222222222" },
      },
      acp: { label: "codex-main" },
    },
    {
      type: "acp",
      agentId: "claude",
      match: {
        channel: "telegram",
        accountId: "default",
        peer: { kind: "group", id: "-1001234567890:topic:42" },
      },
      acp: { cwd: "/workspace/repo-b" },
    },
    {
      type: "route",
      agentId: "main",
      match: { channel: "discord", accountId: "default" },
    },
    {
      type: "route",
      agentId: "main",
      match: { channel: "telegram", accountId: "default" },
    },
  ],
  channels: {
    discord: {
      guilds: {
        "111111111111111111": {
          channels: {
            "222222222222222222": { requireMention: false },
          },
        },
      },
    },
    telegram: {
      groups: {
        "-1001234567890": {
          topics: { "42": { requireMention: false } },
        },
      },
    },
  },
}
```

### Behavior

- OpenClaw creates the configured session when the first allowed message arrives.
- All messages in that channel, topic, or chat go to it. Channel broadcasts do not replace it.
- `/new` and `/reset` reset the same session.
- Without a `cwd`, the session uses the target agent's workspace. If that directory is missing, it uses the backend default. Other access errors stop the spawn.

## Related

- [ACP agents](/tools/acp-agents)
- [ACP agents sessions](/tools/acp-agents/sessions)
- [Agent bindings](/concepts/agent-bindings)
