---
summary: "Multi-agent routing: agent boundaries, channel accounts, and bindings"
title: "Multi-agent routing"
sidebarTitle: "Multi-agent routing"
read_when: "You want multiple agents with separate workspaces, auth, and sessions in one Gateway process."
status: active
---

Run several separate agents in one Gateway. Each **agent** has its own files, accounts, and chat history. A **binding** sends the messages of a channel account or conversation to one agent.

A second agent can be another person or persona, or a separate job, such as reviewing pull requests. See [Agents and Templates](/concepts/agents-and-templates) for when to make one, and [Agent bindings](/concepts/agent-bindings) for a focused routing guide.

## What is one agent

Each agent has its own:

- **Workspace**: files, `AGENTS.md`/`SOUL.md`/`USER.md`, and local notes.
- **State directory** (`agentDir`): accounts (auth profiles) and models.
- **Sessions**: chat history in `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. A custom `agentDir` does not move it.

<Warning>
- Never share an `agentDir` between agents. Their accounts and sessions collide.
- The workspace is the default working directory, not a hard sandbox. Absolute paths can reach other files on the host unless you turn on [sandboxing](/gateway/sandboxing).
</Warning>

**Accounts.** When an agent's own OAuth credential is missing or fails, it can use the shared one for the same profile. For a separate account, sign in from that agent, or [save an API key for it](/cli/models#replace-an-api-key). If saving the key says the agent can still use another account, run the command it prints to put the new key first; the other account stays as a backup and can still be billed when the new key isn't available. If you copy credentials by hand, copy only `api_key` or `token` profiles, not OAuth ones.

**Skills.** Agents load skills from their workspace and from shared folders such as `~/.openclaw/skills`. `agents.defaults.skills` sets the shared list, and `agents.entries.*.skills` replaces it for one agent. See [Skills: per-agent vs shared](/tools/skills#per-agent-vs-shared-skills).

**Plugins.** Some plugins use one store for all agents. See [Memory Wiki per-agent vaults](#per-agent-memory-wiki-vaults).

## Paths

| What                             | Default                                                                                | Override                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Config                           | `~/.openclaw/openclaw.json`                                                            | `OPENCLAW_CONFIG_PATH`                                                                      |
| State dir                        | `~/.openclaw`                                                                          | `OPENCLAW_STATE_DIR`                                                                        |
| Default agent's workspace        | `<stateDir>/workspace` (`~/.openclaw-<profile>/workspace` for a named profile)         | `agents.entries.*.workspace`, then `agents.defaults.workspace`, or `OPENCLAW_WORKSPACE_DIR` |
| Other agents' workspace          | `<stateDir>/workspace-<agentId>` (or `<agents.defaults.workspace>/<agentId>` when set) | `agents.entries.*.workspace`                                                                |
| Agent dir                        | `~/.openclaw/agents/<agentId>/agent`                                                   | `agents.entries.*.agentDir`                                                                 |
| Sessions and transcripts         | `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`                             | `session.store`                                                                             |
| Legacy/archive session artifacts | `~/.openclaw/agents/<agentId>/sessions`                                                | —                                                                                           |

### Single-agent mode (default)

If you configure nothing, OpenClaw runs one agent named `main`, with the main session key `agent:main:main`.

## Agent helper

Add a new isolated agent:

```bash
openclaw agents add work
```

Flags: `--role <role>`, `--workspace <dir>`, `--model <id>`, `--agent-dir <dir>`, `--bind <channel[:accountId]>` (repeatable), `--non-interactive` (requires `--workspace` unless a role is supplied).

Add `bindings` to route inbound messages (the wizard offers to do this for you), then verify:

```bash
openclaw agents list --bindings
```

In the Control UI, **Agents** at `/agents` shows each agent's status and recent chats. **Manage agents** opens its settings at `/settings/agents`.

<a id="agent-provenance" />

An agent can also ask OpenClaw to create another agent with its `openclaw` tool. You must approve this first. To see who created each agent, run `openclaw agents list --tree`.

## Team preset

Create a small team with written role contracts and directed delegation:

```bash
openclaw agents team create --non-interactive
openclaw agent --agent coordinator --message "Research the options and draft a recommendation."
```

The preset creates a chief of staff (`coordinator`), researcher, writer, and reviewer, each with its own workspace. You talk to the chief of staff. It gives work to the others, checks the results, and reports back. The others do not delegate further. Their instructions are in `AGENTS.md`.

In the Control UI, choose **New agent**, then a role or the small team. To add one role from the CLI, use `openclaw agents add --role <role>`. The roles come from [Template sources](/cli/templates).

The preset writes these delegation settings:

```json5 validate=false
{
  agents: {
    entries: {
      coordinator: {
        subagents: {
          allowAgents: ["researcher", "writer", "reviewer"],
          delegationMode: "prefer",
        },
      },
      researcher: { subagents: { allowAgents: [] } },
      writer: { subagents: { allowAgents: [] } },
      reviewer: { subagents: { allowAgents: [] } },
    },
  },
}
```

`allowAgents` limits which agents each one can start. `delegationMode: "prefer"` only encourages the coordinator to delegate. Tool access does not change. The role instructions ask for your approval before external sends, publication, purchases, deletion, or production changes.

The coordinator becomes `agents.defaults.systemAgent.agentId` only when you have not set one. [Bindings](/concepts/agent-bindings) still take precedence.

| Flag                     | Use                                   |
| ------------------------ | ------------------------------------- |
| `--prefix <p>`           | Adds a prefix to every team ID        |
| `--coordinator <id>`     | Renames the coordinator               |
| `--workspace-root <dir>` | Parent folder for the team workspaces |

See [`agents team create`](/cli/agents#agents-team-create), or choose the team during [onboarding](/start/onboarding#choose-one-agent-or-a-team).

## Quick start

<Steps>
  <Step title="Create each agent workspace">
    ```bash
    openclaw agents add coding
    openclaw agents add social
    ```

    Each agent gets its own workspace with `SOUL.md`, `AGENTS.md`, and optional `USER.md`.

  </Step>
  <Step title="Create channel accounts">
    Create one account per agent on your preferred channels:

    - Discord: one bot per agent, enable Message Content Intent, copy each token.
    - Telegram: one bot per agent via BotFather, copy each token.
    - WhatsApp: link each phone number per account.

    ```bash
    openclaw channels login --channel whatsapp --account work
    ```

    See channel guides: [Discord](/channels/discord), [Telegram](/channels/telegram), [WhatsApp](/channels/whatsapp).

  </Step>
  <Step title="Add agents, accounts, and bindings">
    Add agents under `agents.entries`, channel accounts under `channels.<channel>.accounts`, and connect them with `bindings` (examples below).
  </Step>
  <Step title="Restart and verify">
    ```bash
    openclaw gateway restart
    openclaw agents list --bindings
    openclaw channels status --probe
    ```
  </Step>
</Steps>

<a id="multiple-agents-multiple-personas" />

## Access between agents

Agents can read each other's sessions by default. To change this:

| Setting                             | Effect                                        |
| ----------------------------------- | --------------------------------------------- |
| `tools.sessions.visibility`         | Narrows which sessions an agent can see       |
| `tools.agentToAgent.allow`          | Limits which agent pairs can reach each other |
| `tools.agentToAgent.enabled: false` | Blocks ordinary access between agents         |

With `tree` or `all` visibility, an agent can still reach the sub-agent and ACP sessions that it started. `sessions_history` does not hide secrets: text from another session is returned as it was saved. For strict separation, use separate Gateways.

## Mentioning agents in chat

In a Control UI chat, type `@` and pick an agent from the **Agents** group to address it in your message, for example `@designer make the icon more purple`. A message can address up to four agents, anywhere in the text.

The chat's own agent still runs the turn. OpenClaw tells it which agents you addressed, and it delegates the matching part of your request with a visible `sessions_send` tool call, then relays the reply. Delegation follows the normal rules:

- Only agents your operator role can use (the same list `agents.list` returns) can be mentioned. The Gateway rejects a crafted request that names any other agent, a system agent, or the chat's own agent.
- `tools.agentToAgent` must allow the pair, and `sessions_send` must be in the agent's tool set. When it is not, the agent is told the addressed agent is unreachable and says so instead of delegating, and the `chat.send` acknowledgment reports `agentMentionsDelivery: "unavailable"` so the client can flag the mention.
- Agent mentions are unavailable in incognito sessions, and for slash commands or system input.

Agent mentions are stored on the message as `__openclaw.agentMentions`, separate from person mentions. They never notify anyone, never add an item to a mention inbox, and never stop the agent's own turn the way a message addressed only to people does. Typing `@name` without selecting an agent sends ordinary text.

A leading `@pluginId ` still opens that plugin's prompt instead; when a plugin and an agent share an id, the plugin wins at the start of the message.

## Per-agent Memory Wiki vaults

Memory Wiki uses one shared vault by default. To give each agent its own, set `plugins.entries.memory-wiki.config.vault.scope` to `agent`:

```json5
{
  plugins: {
    entries: {
      "memory-wiki": {
        enabled: true,
        config: {
          vault: {
            scope: "agent",
            path: "~/.openclaw/wiki",
          },
        },
      },
    },
  },
}
```

OpenClaw adds the agent ID to the path, for example `~/.openclaw/wiki/support`. With several agents, CLI and Gateway commands need an explicit agent. See [Memory Wiki per-agent vaults](/plugins/memory-wiki#per-agent-vaults).

## Cross-agent memory search

Each agent searches only its own memory and sessions. To share reference notes, put them in a folder and add it to `memory.search.extraPaths` for each agent. If you used the older QMD search, see [Migrating from QMD](/concepts/memory-builtin#migrating-from-qmd).

## One WhatsApp number, multiple people (DM split)

You can send different people's DMs on **one** WhatsApp account to different agents. Match the sender's number with `peer.kind: "direct"`. Every reply comes from the same WhatsApp number.

Direct chats with one agent share its main session by default, so use one agent per person to keep them apart.

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      authInheritance: { agentId: "alex" },
      systemAgent: { agentId: "alex" },
    },
    entries: {
      alex: { workspace: "~/.openclaw/workspace-alex" },
      mia: { workspace: "~/.openclaw/workspace-mia" },
    },
  },
  bindings: [
    {
      agentId: "alex",
      match: { channel: "whatsapp", peer: { kind: "direct", id: "+15551230001" } },
    },
    {
      agentId: "mia",
      match: { channel: "whatsapp", peer: { kind: "direct", id: "+15551230002" } },
    },
    { agentId: "alex", match: { channel: "whatsapp", accountId: "*" } },
  ],
  talk: { agentId: "alex" },
  channels: {
    whatsapp: {
      dmPolicy: "allowlist",
      allowFrom: ["+15551230001", "+15551230002"],
    },
  },
}
```

DM access control (pairing/allowlist) is global per WhatsApp account, not per agent. For shared groups, bind the group to one agent or use [Broadcast groups](/channels/broadcast-groups).

## Routing rules

The most specific binding wins. See [Channel routing](/channels/channel-routing#routing-rules-how-an-agent-is-chosen) for the full order. Also:

- If several bindings match at the same level, the first one in the config wins.
- If a binding sets several match fields, such as `peer` and `guildId`, all must match.
- A binding without `accountId` matches only the default account. Use `accountId: "*"` for every account, or `accountId: "<name>"` for one.
- A message that matches no binding goes to `agents.defaults.systemAgent.agentId`. If you have several agents and no such owner, nobody gets it. Some channels, such as Telegram, keep it for a while and can deliver it after you add a binding.

### Upgrading an older multi-agent config

Run `openclaw doctor --fix` before you start a new version with an older multi-agent config. The normal update does this for you. Doctor:

- Turns the old default-agent behavior into explicit bindings and owners, and adds `agents.ownership: "explicit"`. Your existing bindings and owners stay.
- Keeps each agent's workspace. It never merges two workspaces. If an earlier upgrade left two edited ones, choose one and combine the files from your backups.
- Reports an account whose owner it cannot find. That account stays blocked until you add the binding it names. Others keep working.

## Multiple accounts / phone numbers

Use `accountId` to name each login of a channel, such as `personal` and `biz` for two WhatsApp numbers. Bind each account to an agent.

`channels.<channel>.defaultAccount` sets the account used when `accountId` is omitted. Without it, OpenClaw uses `default` if it exists, otherwise the first account ID in sorted order.

Channels that support several accounts: `discord`, `feishu`, `googlechat`, `imessage`, `irc`, `line`, `mattermost`, `matrix`, `msteams`, `nextcloud-talk`, `nostr`, `signal`, `slack`, `telegram`, `whatsapp`, `zalo`, `zalouser`.

<a id="concepts" />

## Platform examples

Bindings route channel messages. `systemAgent`, `talk.agentId`, and each automation choose their own agent. `authInheritance.agentId` sets whose accounts the other agents share.

<AccordionGroup>
  <Accordion title="Discord bots per agent">
    Bind each Discord bot account to an agent, and keep an allowlist per bot.

    ```json5
    {
      agents: {
        ownership: "explicit",
        defaults: {
          systemAgent: { agentId: "main" },
        },
        entries: {
          main: { workspace: "~/.openclaw/workspace-main" },
          coding: { workspace: "~/.openclaw/workspace-coding" },
        },
      },
      bindings: [
        { agentId: "main", match: { channel: "discord", accountId: "default" } },
        { agentId: "coding", match: { channel: "discord", accountId: "coding" } },
        { agentId: "main", match: { channel: "discord", accountId: "*" } },
      ],
      talk: { agentId: "main" },
      channels: {
        discord: {
          groupPolicy: "allowlist",
          accounts: {
            default: {
              token: "DISCORD_BOT_TOKEN_MAIN",
              guilds: {
                "123456789012345678": {
                  channels: {
                    "222222222222222222": { enabled: true, requireMention: false },
                  },
                },
              },
            },
            coding: {
              token: "DISCORD_BOT_TOKEN_CODING",
              guilds: {
                "123456789012345678": {
                  channels: {
                    "333333333333333333": { enabled: true, requireMention: false },
                  },
                },
              },
            },
          },
        },
      },
    }
    ```

    - Invite each bot to the guild and enable Message Content Intent.
    - Tokens live in `channels.discord.accounts.<id>.token` (default account can use `DISCORD_BOT_TOKEN`).

  </Accordion>
  <Accordion title="Telegram bots per agent">
    ```json5
    {
      agents: {
        ownership: "explicit",
        defaults: {
          systemAgent: { agentId: "main" },
        },
        entries: {
          main: { workspace: "~/.openclaw/workspace-main" },
          alerts: { workspace: "~/.openclaw/workspace-alerts" },
        },
      },
      bindings: [
        { agentId: "main", match: { channel: "telegram", accountId: "default" } },
        { agentId: "alerts", match: { channel: "telegram", accountId: "alerts" } },
        { agentId: "main", match: { channel: "telegram", accountId: "*" } },
      ],
      talk: { agentId: "main" },
      channels: {
        telegram: {
          accounts: {
            default: {
              botToken: "123456:ABC...",
              dmPolicy: "pairing",
            },
            alerts: {
              botToken: "987654:XYZ...",
              dmPolicy: "allowlist",
              allowFrom: ["tg:123456789"],
            },
          },
        },
      },
    }
    ```

    - Create one bot per agent with BotFather and copy each token.
    - Tokens live in `channels.telegram.accounts.<id>.botToken` (default account can use `TELEGRAM_BOT_TOKEN`).
    - For several bots in one Telegram group, invite each bot and mention the one that should answer.
    - Turn off BotFather Privacy Mode for each group bot (`/setprivacy` -> Disable). If messages still do not arrive, remove and re-add the bot.
    - Allow groups with `channels.telegram.groups`. Use `groupPolicy: "open"` only for groups you trust.
    - Put sender user IDs in `groupAllowFrom`. Group and supergroup IDs belong in `channels.telegram.groups`.

  </Accordion>
  <Accordion title="WhatsApp numbers per agent">
    Link each account before starting the gateway:

    ```bash
    openclaw channels login --channel whatsapp --account personal
    openclaw channels login --channel whatsapp --account biz
    ```

    ```json5
    {
      agents: {
        ownership: "explicit",
        defaults: {
          authInheritance: { agentId: "home" },
          systemAgent: { agentId: "home" },
        },
        entries: {
          home: {
            name: "Home",
            workspace: "~/.openclaw/workspace-home",
            agentDir: "~/.openclaw/agents/home/agent",
          },
          work: {
            name: "Work",
            workspace: "~/.openclaw/workspace-work",
            agentDir: "~/.openclaw/agents/work/agent",
          },
        },
      },

      // Fixed routing order: first match wins (most-specific first).
      bindings: [
        { agentId: "home", match: { channel: "whatsapp", accountId: "personal" } },
        { agentId: "work", match: { channel: "whatsapp", accountId: "biz" } },

        // Optional per-peer override (example: send a specific group to work agent).
        {
          agentId: "work",
          match: {
            channel: "whatsapp",
            accountId: "personal",
            peer: { kind: "group", id: "1203630...@g.us" },
          },
        },
        { agentId: "home", match: { channel: "whatsapp", accountId: "*" } },
      ],
      talk: { agentId: "home" },

      // On by default. Omitted/empty `allow` permits every agent pair;
      // list requester and target ids to restrict access, or set enabled: false to turn it off.
      tools: {
        agentToAgent: {
          allow: ["home", "work"],
        },
      },

      channels: {
        whatsapp: {
          accounts: {
            personal: {
              // Optional override. Default: ~/.openclaw/credentials/whatsapp/personal
              // authDir: "~/.openclaw/credentials/whatsapp/personal",
            },
            biz: {
              // Optional override. Default: ~/.openclaw/credentials/whatsapp/biz
              // authDir: "~/.openclaw/credentials/whatsapp/biz",
            },
          },
        },
      },
    }
    ```

  </Accordion>
</AccordionGroup>

## Common patterns

<Tabs>
  <Tab title="WhatsApp daily + Telegram deep work">
    Split by channel: route WhatsApp to a fast everyday agent and Telegram to an Opus agent.

    ```json5
    {
      agents: {
        ownership: "explicit",
        defaults: {
          authInheritance: { agentId: "chat" },
          systemAgent: { agentId: "chat" },
        },
        entries: {
          chat: {
            name: "Everyday",
            workspace: "~/.openclaw/workspace-chat",
            model: "anthropic/claude-sonnet-4-6",
          },
          opus: {
            name: "Deep Work",
            workspace: "~/.openclaw/workspace-opus",
            model: "anthropic/claude-opus-4-6",
          },
        },
      },
      bindings: [
        { agentId: "chat", match: { channel: "whatsapp", accountId: "*" } },
        { agentId: "opus", match: { channel: "telegram", accountId: "*" } },
      ],
      talk: { agentId: "chat" },
    }
    ```

    `accountId: "*"` keeps the bindings working if you add accounts later.

  </Tab>
  <Tab title="Same channel, one peer to Opus">
    Start from the first pattern, and add a binding for that peer above the channel-wide one:

    ```json5 validate=false
    {
      bindings: [
        {
          agentId: "opus",
          match: { channel: "whatsapp", accountId: "*", peer: { kind: "direct", id: "+15551234567" } },
        },
        { agentId: "chat", match: { channel: "whatsapp", accountId: "*" } },
      ],
    }
    ```

  </Tab>
  <Tab title="Family agent bound to a WhatsApp group">
    Bind a family agent to one WhatsApp group, answer only when mentioned, and limit its tools:

    ```json5
    {
      agents: {
        entries: {
          family: {
            name: "Family",
            workspace: "~/.openclaw/workspace-family",
            identity: { name: "Family Bot" },
            groupChat: {
              mentionPatterns: ["@family", "@familybot", "@Family Bot"],
            },
            sandbox: {
              mode: "all",
              scope: "agent",
            },
            tools: {
              allow: [
                "exec",
                "read",
                "sessions_list",
                "sessions_history",
                "sessions_send",
                "sessions_spawn",
                "session_status",
              ],
              deny: ["write", "edit", "apply_patch", "browser", "canvas", "nodes", "cron"],
            },
          },
        },
      },
      bindings: [
        {
          agentId: "family",
          match: {
            channel: "whatsapp",
            peer: { kind: "group", id: "120363999999999999@g.us" },
          },
        },
      ],
    }
    ```

    `allow` and `deny` list **tools**, not skills. If a skill runs a program, allow `exec` and check that the program exists in the sandbox. Keep group allowlists turned on for the channel.

  </Tab>
</Tabs>

## Per-agent sandbox and tool configuration

Each agent can have its own sandbox and tool restrictions:

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      authInheritance: { agentId: "personal" },
      systemAgent: { agentId: "personal" },
    },
    entries: {
      personal: {
        workspace: "~/.openclaw/workspace-personal",
        sandbox: {
          mode: "off", // No sandbox for personal agent
        },
        // No tool restrictions - all tools available
      },
      family: {
        workspace: "~/.openclaw/workspace-family",
        sandbox: {
          mode: "all", // Always sandboxed
          scope: "agent", // One container per agent
          docker: {
            // Optional one-time setup after container creation
            setupCommand: "apt-get update && apt-get install -y git curl",
          },
        },
        tools: {
          allow: ["read"], // Only read tool
          deny: ["exec", "write", "edit", "apply_patch"], // Deny others
        },
      },
    },
  },
  talk: { agentId: "personal" },
}
```

`setupCommand` runs once when the container is created. `sandbox.docker.*` settings for one agent have no effect when the scope is `"shared"`.

`tools.elevated` has a global setting and a per-agent setting (`agents.entries.*.tools.elevated.enabled`/`allowFrom`). Both must allow a sender. The per-agent setting can only restrict further.

See [Multi-agent sandbox and tools](/tools/multi-agent-sandbox-tools) for detailed examples.

## Related

- [ACP agents](/tools/acp-agents) — running external coding harnesses
- [Channel routing](/channels/channel-routing) — how messages route to agents
- [Parallel specialist lanes](/concepts/parallel-specialist-lanes) — splitting one job across role-scoped agents
- [Presence](/concepts/presence) — agent presence and availability
- [Session](/concepts/session) — session isolation and routing
- [Sub-agents](/tools/subagents) — spawning background agent runs
- [`openclaw agents`](/cli/agents) — create and inspect agents from the CLI
