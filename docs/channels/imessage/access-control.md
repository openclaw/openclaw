---
summary: "iMessage DM and group policy, mention gating, per-group prompts, ACP bindings, and config writes"
read_when:
  - Deciding who can message the bot
  - Debugging ignored DMs or ignored group messages
  - Binding an iMessage chat to an ACP session
title: "iMessage access control and routing"
sidebarTitle: "Access control"
---

Decide who can message the bot, and how chats map to agent sessions.

## Access control and routing

<Tabs>
  <Tab title="DM policy">
    `channels.imessage.dmPolicy` (default `pairing`) and the DM allowlist `channels.imessage.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). `allowlist` requires at least one `allowFrom` entry.

    Allowlist entries must identify senders: handles or static sender access groups (`accessGroup:<name>`). Use `channels.imessage.groupAllowFrom` for chat targets such as `chat_id:*`, `chat_guid:*`, or `chat_identifier:*`; use `channels.imessage.groups` for numeric `chat_id` registry keys.

  </Tab>

  <Tab title="Group policy + mentions">
    `channels.imessage.groupPolicy` (`allowlist` (default), `open`, or `disabled`) and the group sender allowlist `channels.imessage.groupAllowFrom` follow the shared [group policy](/channels/groups#group-policy). `groupAllowFrom` entries can also reference static sender access groups (`accessGroup:<name>`).

    <Warning>
    Under `groupPolicy: "allowlist"`, a group message must pass **two** checks:

    1. **Sender allowlist** (`channels.imessage.groupAllowFrom`): a handle, `accessGroup:<name>`, `chat_guid`, `chat_identifier`, or `chat_id`. If unset, `allowFrom` is used. An empty list, including an explicit `[]`, blocks every group sender.
    2. **Group list** (`channels.imessage.groups`): once it has entries, the chat must match its `chat_id` or `"*"`. If it is empty or missing, only the sender check applies.

    Each failed check logs a warning once:

    - `imessage: groupPolicy="allowlist" for account "<id>" but no group sender allowlist is configured ...`: set `channels.imessage.groupAllowFrom` or `allowFrom`. Adding `groups` alone does not help.
    - `imessage: dropping group message from chat_id=<id> ...`: add that `chat_id` or `"*"` under `channels.imessage.groups`.

    Recommended config:

    ```json5
    {
      channels: {
        imessage: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+15555550123"],
          groups: { "*": { "requireMention": true } },
        },
      },
    }
    ```

    </Warning>

    Mention gating for groups follows the shared [mention gating](/channels/groups#mention-gating-default) rules. iMessage specifics:

    - iMessage has no native mentions, so only mention patterns count, including those derived from the agent's `identity.name` and `identity.emoji`.
    - With no usable patterns (for example `mentionPatterns: []`), mention gating is not enforced.
    - Control commands from authorized senders do not need a mention.
    - A skipped message logs a warning with the chat ID and the `requireMention: false` fix, once per chat until the channel restarts.

    To process every message from allowed senders in one group, set that chat's `requireMention` to `false`:

    ```json5
    {
      channels: {
        imessage: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+15555550123", "+15555550124"],
          groups: {
            "*": {},
            "123": { requireMention: false },
          },
        },
      },
    }
    ```

    Replace `123` with the numeric chat ID from `imsg chats --limit 20 --json`. The `"*": {}` entry keeps other groups allowed; leave it out if you want only the listed groups.

    <Warning>
    `channels.imessage.accounts.<account-id>.groups` replaces the whole top-level `groups` map. If you add one, copy every entry you still need, including `"*"`.
    </Warning>

    To allow unmentioned follow-ups only in reply threads started by OpenClaw, set `requireMentionInBotThreads: false` with `requireMention: true` in that group entry. `true` requires a mention there; this needs a usable mention pattern. See [Bot-created threads](/channels/groups#bot-created-threads). OpenClaw recognizes its threads for up to six hours, within the 2,000 most recent sent messages.

    Per-group `systemPrompt`:

    Each `channels.imessage.groups` entry accepts a `systemPrompt` for messages in that group. A group without its own `systemPrompt` uses the one from `groups["*"]`. An empty string (`""`) means no prompt for that group.

    ```json5
    {
      channels: {
        imessage: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+15555550123"],
          groups: {
            "*": { systemPrompt: "Use British spelling." },
            "8421": {
              requireMention: true,
              systemPrompt: "This is the on-call rotation chat. Keep replies under 3 sentences.",
            },
            "9907": {
              // the wildcard prompt does not apply here
              systemPrompt: "",
            },
          },
        },
      },
    }
    ```

  </Tab>

  <Tab title="Sessions and reply routing">
    <a id="sessions-and-deterministic-replies" />
    - By default (`session.dmScope=main`), DMs share the agent's main session.
    - Each group has its own session (`agent:<agentId>:imessage:group:<chat_id>`).
    - Replies go back to the chat the message came from.
    - Some multi-participant chats arrive marked as direct chats. Add their `chat_id` under `channels.imessage.groups` to treat them as groups.

  </Tab>
</Tabs>

## ACP conversation bindings

To bind a chat to an ACP session:

- Run `/acp spawn codex --bind here` inside the DM or allowed group chat.
- Future messages in that same iMessage conversation route to the spawned ACP session.
- `/new` and `/reset` reset the same bound ACP session in place.
- `/acp close` closes the ACP session and removes the binding.

For a permanent binding, add a top-level `bindings[]` entry with `type: "acp"` and `match.channel: "imessage"`.

`match.peer.id` can use:

- normalized DM handle such as `+15555550123` or `user@example.com`
- `chat_id:<id>` (recommended for stable group bindings)
- `chat_guid:<guid>`
- `chat_identifier:<identifier>`

Example:

```json5
{
  agents: {
    entries: {
      codex: {
        runtime: {
          type: "acp",
          acp: { agent: "codex", backend: "acpx", mode: "persistent" },
        },
      },
    },
  },
  bindings: [
    {
      type: "acp",
      agentId: "codex",
      match: {
        channel: "imessage",
        accountId: "default",
        peer: { kind: "group", id: "chat_id:123" },
      },
      acp: { label: "codex-group" },
    },
  ],
}
```

See [ACP Agents](/tools/acp-agents) for shared ACP binding behavior.

## Config writes

iMessage allows channel-initiated config writes by default (for `/config set|unset` when `commands.config: true`).

Disable:

```json5
{
  channels: {
    imessage: {
      configWrites: false,
    },
  },
}
```
