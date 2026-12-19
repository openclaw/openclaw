---
summary: "Multi-agent routing: agent boundaries, channel accounts, and bindings"
title: "Multi-agent routing"
sidebarTitle: "Multi-agent routing"
read_when: "You want multiple agents with separate workspaces, auth, and sessions in one Gateway process."
status: active
---

Run multiple _isolated_ agents in one Gateway process, each with its own workspace, state directory (`agentDir`), and SQLite-backed session history, plus multiple channel accounts (e.g. two WhatsApp numbers). Inbound messages route to the right agent through **bindings**.

An **agent** is the full per-persona scope: workspace files, auth profiles, model registry, and session store. A **binding** maps a channel account (a Slack workspace, a WhatsApp number, etc.) to one of those agents.

For a focused setup guide with account and conversation examples, see [Agent bindings](/concepts/agent-bindings).

A second agent does not have to be a separate person, persona, or channel account. It can also be a separate job, such as reviewing pull requests or watching dependencies, with its own instructions, skills, and schedule. See [Agents and Templates](/concepts/agents-and-templates) for when to make one and how to package it for others.

## What is one agent

Each agent has its own:

- **Workspace**: files, `AGENTS.md`/`SOUL.md`/`USER.md`, local notes, persona rules.
- **State directory** (`agentDir`): auth profiles, model registry, per-agent config.
- **Session store**: chat history and routing state in `<agentDir>/openclaw-agent.sqlite`.

Auth profiles are per-agent, read from `<agentDir>/openclaw-agent.sqlite`. With the default layout, that resolves to:

```text
~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite
```

<Note>
`sessions_history` provides bounded cross-session recall without secret-masking the retained text. It strips thinking-block signatures, tool-result payload details, `<relevant-memories>` markup, tool-call XML tags (`<tool_call>`, `<function_call>`, and their plural/downgraded forms), and MiniMax tool-call XML, then truncates and caps output by byte size.
</Note>

<Warning>
Never reuse `agentDir` across agents — it causes auth/session state collisions. When a secondary agent's local OAuth credential is expired or its refresh fails, OpenClaw reads through to the auth-inheritance owner's credential for the same profile id and adopts whichever token is freshest, without copying the refresh token into the secondary agent's store. If you want a fully independent OAuth account, sign in from that agent. If you copy credentials manually, copy only portable static `api_key` or `token` profiles — OAuth refresh material is not portable by default (`copyToAgents` can opt a profile in explicitly).
</Warning>

Skills load from each agent workspace plus shared roots such as `~/.openclaw/skills`, then filter by the effective agent skill allowlist. Use `agents.defaults.skills` for a shared baseline and `agents.entries.*.skills` for a per-agent replacement (explicit entries replace the default, they do not merge). See [Skills: per-agent vs shared](/tools/skills#per-agent-vs-shared-skills) and [Skills: agent allowlists](/tools/skills#agent-allowlists).

Plugin-owned storage follows that plugin's configuration; adding a second agent
does not automatically split every global plugin store. For example, configure
[Memory Wiki per-agent vaults](/concepts/multi-agent#per-agent-memory-wiki-vaults)
when personas must not share compiled wiki knowledge.

<Note>
**Workspace note:** each agent's workspace is the **default cwd**, not a hard sandbox. Relative paths resolve inside the workspace, but absolute paths can reach other host locations unless sandboxing is enabled. See [Sandboxing](/gateway/sandboxing).
</Note>

## Paths

| What                             | Default                                                                                | Override                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Config                           | `~/.openclaw/openclaw.json`                                                            | `OPENCLAW_CONFIG_PATH`                                                                      |
| State dir                        | `~/.openclaw`                                                                          | `OPENCLAW_STATE_DIR`                                                                        |
| Default agent's workspace        | `<stateDir>/workspace` (`~/.openclaw-<profile>/workspace` for a named profile)         | `agents.entries.*.workspace`, then `agents.defaults.workspace`, or `OPENCLAW_WORKSPACE_DIR` |
| Other agents' workspace          | `<stateDir>/workspace-<agentId>` (or `<agents.defaults.workspace>/<agentId>` when set) | `agents.entries.*.workspace`                                                                |
| Agent dir                        | `~/.openclaw/agents/<agentId>/agent`                                                   | `agents.entries.*.agentDir`                                                                 |
| Sessions and transcripts         | `<agentDir>/openclaw-agent.sqlite`                                                     | `agents.entries.*.agentDir`                                                                 |
| Legacy/archive session artifacts | `~/.openclaw/agents/<agentId>/sessions`                                                | —                                                                                           |

### Single-agent mode (default)

If you configure nothing, OpenClaw runs one agent:

- `agentId` defaults to `main`.
- The main session key is `agent:main:main`.
- Workspace defaults to `<stateDir>/workspace` (`~/.openclaw/workspace` for the default install and `~/.openclaw-<profile>/workspace` for a named profile).
- State defaults to `~/.openclaw/agents/main/agent`.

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

In the Control UI, **Agents** at `/agents` shows the roster, current work status,
and recent chat previews, with **Open chat** opening each agent's main session.
Use **Manage agents** to configure the roster at `/settings/agents`.

**Settings → Agents** updates model choices when the Gateway
publishes a new catalog. Refreshing choices preserves your selected model,
fallbacks, and identity draft. If the read fails, the editor shows an error and
keeps the previous choices until a later update succeeds. Model and fallback
edits keep their normal automatic save behavior.

### Agent provenance

OpenClaw records how each configured agent was created: `operator` for CLI,
onboarding, and Gateway requests; `agent` when the system agent requested it;
and `template` when a Template install added it. Agent-created entries also retain the
requesting agent id. A configured agent can ask OpenClaw to create another
agent through its `openclaw` tool. The system agent files the typed operation,
shows the requesting agent id to the operator, and creates the agent only after
operator approval. Inspect the current creation hierarchy with:

```bash
openclaw agents list --tree
```

Deleted creators remain historical provenance. If the creator is no longer in
the configured roster, its children appear at the root of the tree.

## Team preset

Create a small team with written role contracts and directed delegation:

```bash
openclaw agents team create --non-interactive
openclaw agent --agent coordinator --message "Research the options and draft a recommendation."
```

The preset creates a chief of staff (`coordinator`), researcher, writer, and
reviewer, each with its own workspace and completed identity. The chief of staff remains the
human's point of contact: it discovers matching specialists, assigns bounded
work, checks their artifacts, and reports a coherent result. Specialists return
artifacts and evidence to the coordinator without delegating further. Their
operating programs live in `AGENTS.md`, so they also apply in spawned sessions
that do not load `SOUL.md` or `IDENTITY.md`.

The bundled roles are [Template sources](/cli/templates), sharing the portable
`CLAW.md` format for identity, the `SOUL.md` body, and declared workspace
files. `agents add --role <role>` loads one of these sources. With the
Templates surface enabled, the equivalent source path from a source
checkout is `openclaw templates add docs/reference/templates/roles/<role>`; follow
the [Template preview and consent flow](/cli/templates#inspect-and-preview).

You can also create the chief of staff or the full team from the Control UI:
choose **New agent** in the sidebar or Agents home, then select the role or
small-team recommendation in the custodian chat. Creation uses the same role
templates and waits for your approval.

The relevant per-agent delegation fragment is:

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

`"prefer"` guides the coordinator to delegate suitable work; it is prompt guidance,
not a scheduler. `allowAgents` controls explicit spawn targets. The preset keeps
`agents.defaults.subagents` and `tools.*` unchanged, so existing tool availability
and access policy still apply. Role instructions require human approval before
external sends, publication, purchases, deletion, or production changes.
These delegation settings remain team wiring in config. The role Templates will
carry them once the separate Template profile support lands.

The coordinator is an explicit target. Team creation
sets `agents.defaults.systemAgent.agentId` to the coordinator only when that
owner is unset; an existing owner is preserved and reported. In an explicit fleet,
this also designates the default for operations that support default-agent selection.
Explicit targets and [routing bindings](/concepts/agent-bindings) take precedence.

Use `--prefix <p>` to namespace all team ids, `--coordinator <id>` to rename the
coordinator, and `--workspace-root <dir>` to choose the parent directory for the
separate workspaces. All ids are checked for conflicts before creation. See
[`agents team create`](/cli/agents#agents-team-create) for flags and examples,
or use the team choice during [onboarding](/start/onboarding#choose-one-agent-or-a-team).

## Quick start

<Steps>
  <Step title="Create each agent workspace">
    ```bash
    openclaw agents add coding
    openclaw agents add social
    ```

    Each agent gets its own workspace with `SOUL.md`, `AGENTS.md`, and optional `USER.md`, plus a dedicated `agentDir` and session store. By default, those agent files live under `~/.openclaw/agents/<agentId>`.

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

## Multiple agents, multiple personas

Each configured `agentId` is a distinct persona boundary for core agent state:

- Different accounts per channel (per `accountId`).
- Different personalities (per-agent `AGENTS.md`/`SOUL.md`).
- Separate auth and sessions, with cross-agent session access on by default and governed by `tools.agentToAgent`. Narrow session visibility with `tools.sessions.visibility`, restrict agent pairs with `tools.agentToAgent.allow`, or set `tools.agentToAgent.enabled: false` to block ordinary cross-agent access. Requester-owned native subagent and ACP child sessions stay reachable under `tree` or `all` visibility; use separate gateways for strict separation.

This lets multiple people share one Gateway while keeping core agent state separate.

## Mentioning agents in chat

In a Control UI chat, type `@` and pick an agent from the **Agents** group to address it in your message, for example `@designer make the icon more purple`. A message can address up to four agents, anywhere in the text.

The chat's own agent still runs the turn. OpenClaw tells it which agents you addressed, and it delegates the matching part of your request with a visible `sessions_send` tool call, then relays the reply. Delegation follows the normal rules:

- Only agents your operator role can use (the same list `agents.list` returns) can be mentioned. The Gateway rejects a crafted request that names any other agent, a system agent, or the chat's own agent.
- `tools.agentToAgent` must allow the pair, and `sessions_send` must be in the agent's tool set. When it is not, the agent is told the addressed agent is unreachable and says so instead of delegating, and the `chat.send` acknowledgment reports `agentMentionsDelivery: "unavailable"` so the client can flag the mention.
- Agent mentions are unavailable in incognito sessions, and for slash commands or system input.

Agent mentions are stored on the message as `__openclaw.agentMentions`, separate from person mentions. They never notify anyone, never add an item to a mention inbox, and never stop the agent's own turn the way a message addressed only to people does. Typing `@name` without selecting an agent sends ordinary text.

A leading `@pluginId ` still opens that plugin's prompt instead; when a plugin and an agent share an id, the plugin wins at the start of the message.

## Per-agent Memory Wiki vaults

Memory Wiki uses one global vault by default. To keep a support agent's
compiled knowledge separate from a marketing agent's, set
`plugins.entries.memory-wiki.config.vault.scope` to `agent`:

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

The configured path is the parent directory. OpenClaw appends the normalized
agent id, producing paths such as `~/.openclaw/wiki/support` and
`~/.openclaw/wiki/marketing`. Agent-scoped CLI and Gateway operations require
an explicit agent when multiple agents are configured. See
[Memory Wiki per-agent vaults](/plugins/memory-wiki#per-agent-vaults) for bridge
filtering, migration, and trust-boundary details.

## Cross-agent memory search

The QMD cross-agent search path was removed in v2026.8.1 along with the rest
of the QMD backend. Builtin memory does not search
another agent's transcript corpus; each agent searches only its own configured
memory and eligible same-agent session sources. Put intentionally shared
Markdown in an explicit shared `memory.search.extraPaths` directory when the
same reference material should be indexed by multiple agents. For the full
upgrade path, see [Migrating from QMD](/concepts/memory-builtin#migrating-from-qmd).

## One WhatsApp number, multiple people (DM split)

Route different WhatsApp DMs to different agents on **one** WhatsApp account by matching sender E.164 (`+15551234567`) with `peer.kind: "direct"`. Replies still come from the same WhatsApp number — there is no per-agent sender identity.

<Note>
Direct chats collapse to the agent's main session key by default, so true isolation requires one agent per person.
</Note>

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

Bindings follow a fixed order, and the most-specific match wins. See [Channel routing](/channels/channel-routing#routing-rules-how-an-agent-is-chosen) for the full tier order (exact peer, parent peer, peer wildcard, guild+roles, guild, team, account, channel, fallback owner). A few rules worth calling out here:

- If multiple bindings match within the same tier, the first one in config order wins.
- With more than one configured agent and no explicit owner, a message that matches no binding is not given to an arbitrary first-listed agent. A configured `agents.defaults.systemAgent.agentId`, retained legacy owner, or caller-supplied owner still catches that unbound traffic; only when no binding matches and no such fallback owner remains is the message left undispatched. A channel that keeps inbound messages for retry (Telegram, for example) may then deliver it later once a binding gives that account an owner, but delivery is not guaranteed. A retryable message is dead-lettered once it reaches both the attempt limit and the minimum age (24 hours by default), and a channel like Telegram can reject an ownerless account at startup, so rebinding delivers the message only while it is still queued and the account is running.
- If a binding sets multiple match fields (for example `peer` + `guildId`), all specified fields must match (`AND` semantics).
- A binding that omits `accountId` matches only the default account, not every account. Use `accountId: "*"` for a channel-wide fallback, or `accountId: "<name>"` for one account. Adding the same binding again with an explicit account id upgrades the existing channel-only binding instead of duplicating it.

For existing multi-agent configs, `openclaw doctor --fix` materializes legacy ambient default routing into channel-wide bindings plus explicit Custodian, Talk, and auth-inheritance owners where needed. It resolves legacy heartbeat enrollment before converting each monitor into an ordinary automation. It also removes retired default markers from single-agent configs; the sole agent still resolves implicitly. Runtime admission requires the current roster format, so run Doctor before starting a directly replaced binary with legacy markers. The normal update flow runs the candidate Doctor.

For a multi-agent roster defined directly in the main config file without a
legacy `default: true` marker, Doctor adds `agents.ownership: "explicit"` for
both keyed `agents.entries` and older `agents.list` rosters, including with
`--fix --non-interactive`. Existing bindings and per-surface owners remain
unchanged. Last-known-good recovery applies the same ownership stamp before
validating and restoring a directly authored markerless roster.
Doctor never promotes narrower conversation bindings to account-wide ownership.
It does not borrow ownership from another account or channel, choose between
conflicting owners, or assign other unowned surfaces.

During a legacy `agents.list` migration, unbound accounts keep
their historical first-agent fallback as an explicit account binding, including
when narrower conversation routes name other agents. Doctor
records the binding alongside the ownership stamp. Both update-channel migration
and manual Doctor require the original roster; if it is unavailable, Doctor reports
that reason and leaves the bindings unchanged. An account whose owner remains
unresolved reports the required binding and stays blocked without automatic
restart attempts; other accounts and the Gateway continue serving.

When migrating a legacy `agents.list` roster without a default marker, Doctor
also pins the first agent's inherited workspace to `agents.entries.<id>.workspace`. Its customized instructions
and historical `memory/` notes remain in their original directory. Explicit
workspaces stay authoritative. If an earlier upgrade already left two edited
workspaces, select the intended per-agent workspace and reconcile their contents
from your backups; Doctor does not merge directories.

## Multiple accounts / phone numbers

Channels that support multiple accounts (e.g. WhatsApp) use `accountId` to identify each login. Each `accountId` routes to its own agent, so one server can host multiple phone numbers without mixing sessions.

Set `channels.<channel>.defaultAccount` to choose the account used when `accountId` is omitted. When unset, OpenClaw falls back to `default` if present, otherwise the first configured account id (sorted).

Channels supporting multiple accounts: `discord`, `feishu`, `googlechat`, `imessage`, `irc`, `line`, `mattermost`, `matrix`, `msteams`, `nextcloud-talk`, `nostr`, `signal`, `slack`, `telegram`, `whatsapp`, `zalo`, `zalouser`.

## Concepts

- `agentId`: one "brain" (workspace, per-agent auth, per-agent session store).
- `accountId`: one channel account instance (e.g. WhatsApp account `personal` vs `biz`).
- `binding`: routes inbound messages to an `agentId` by `(channel, accountId, peer)`, and optionally guild/team ids.
- Direct chats collapse to `agent:<agentId>:main` by default (the per-agent [main session](/concepts/main-session)).

## Platform examples

These examples select channel and service owners explicitly. Channel bindings route
messages; `systemAgent`, each automation job, and `talk.agentId` select their own owners.
When the previous owner was not `main`, `authInheritance.agentId` preserves the
shared credential source independently of channel routing.

<AccordionGroup>
  <Accordion title="Discord bots per agent">
    Each Discord bot account maps to a unique `accountId`. Bind each account to an agent and keep allowlists per bot.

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
    - For multiple bots in the same Telegram group, invite each bot and mention the one that should answer.
    - Disable BotFather Privacy Mode for each group bot (`/setprivacy` -> Disable), then remove and re-add the bot so Telegram applies the setting.
    - Allow groups with `channels.telegram.groups`, or use `groupPolicy: "open"` only for trusted group deployments.
    - Put sender user IDs in `groupAllowFrom`. Group and supergroup IDs belong in `channels.telegram.groups`, not `groupAllowFrom`.
    - Bind by `accountId` so each bot routes to its own agent.

  </Accordion>
  <Accordion title="WhatsApp numbers per agent">
    Link each account before starting the gateway:

    ```bash
    openclaw channels login --channel whatsapp --account personal
    openclaw channels login --channel whatsapp --account biz
    ```

    `~/.openclaw/openclaw.json` (JSON5):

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

    These examples use `accountId: "*"` so the bindings keep working if you add accounts later. To route a single DM/group to Opus while keeping the rest on chat, add a `match.peer` binding for that peer — peer matches always win over channel-wide rules.

  </Tab>
  <Tab title="Same channel, one peer to Opus">
    Keep WhatsApp on the fast agent, but route one DM to Opus:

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
        {
          agentId: "opus",
          match: { channel: "whatsapp", accountId: "*", peer: { kind: "direct", id: "+15551234567" } },
        },
        { agentId: "chat", match: { channel: "whatsapp", accountId: "*" } },
      ],
      talk: { agentId: "chat" },
    }
    ```

    Peer bindings always win, so keep them above the channel-wide rule.

  </Tab>
  <Tab title="Family agent bound to a WhatsApp group">
    Bind a dedicated family agent to a single WhatsApp group, with mention gating and a tighter tool policy:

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

    Tool allow/deny lists are **tools**, not skills. If a skill needs to run a binary, check that `exec` is allowed and the binary exists in the sandbox. For stricter gating, set `agents.entries.*.groupChat.mentionPatterns` and keep group allowlists enabled for the channel.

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

<Note>
`setupCommand` lives under `sandbox.docker` and runs once on container creation. Per-agent `sandbox.docker.*` overrides are ignored when the resolved scope is `"shared"`.
</Note>

This gives you:

- **Security isolation**: restrict tools for untrusted agents.
- **Resource control**: sandbox specific agents while keeping others on host.
- **Flexible policies**: different permissions per agent.

<Note>
`tools.elevated` has both a global gate (`tools.elevated.enabled`/`allowFrom`) and a per-agent gate (`agents.entries.*.tools.elevated.enabled`/`allowFrom`). The per-agent gate can only further restrict the global one — both must allow a sender for elevated commands to run. For group targeting, use `agents.entries.*.groupChat.mentionPatterns` so @mentions map cleanly to the intended agent.
</Note>

See [Multi-agent sandbox and tools](/tools/multi-agent-sandbox-tools) for detailed examples.

## Related

- [ACP agents](/tools/acp-agents) — running external coding harnesses
- [Channel routing](/channels/channel-routing) — how messages route to agents
- [Parallel specialist lanes](/concepts/parallel-specialist-lanes) — splitting one job across role-scoped agents
- [Presence](/concepts/presence) — agent presence and availability
- [Session](/concepts/session) — session isolation and routing
- [Sub-agents](/tools/subagents) — spawning background agent runs
- [`openclaw agents`](/cli/agents) — create and inspect agents from the CLI
