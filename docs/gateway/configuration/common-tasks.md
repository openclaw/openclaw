---
summary: "Task-oriented configuration recipes: channels, models, access, sessions, sandboxing, cron, hooks, routing, and $include"
title: "Common tasks"
sidebarTitle: "Common tasks"
read_when:
  - Looking for a copy-paste config for a common setup
  - Setting up a channel, model, access rule, or automation
  - Splitting one config file into several with $include
---

## Common tasks

<AccordionGroup>
  <Accordion title="Set up a channel (WhatsApp, Telegram, Discord, etc.)">
    Each channel has its own config section under `channels.<provider>`. See the dedicated channel page for setup steps:

    - [Discord](/channels/discord) - `channels.discord`
    - [Feishu](/channels/feishu) - `channels.feishu`
    - [Google Chat](/channels/googlechat) - `channels.googlechat`
    - [iMessage](/channels/imessage) - `channels.imessage`
    - [Mattermost](/channels/mattermost) - `channels.mattermost`
    - [Microsoft Teams](/channels/msteams) - `channels.msteams`
    - [Signal](/channels/signal) - `channels.signal`
    - [Slack](/channels/slack) - `channels.slack`
    - [Telegram](/channels/telegram) - `channels.telegram`
    - [WhatsApp](/channels/whatsapp) - `channels.whatsapp`

    All channels share the same DM policy pattern:

    ```json5
    {
      channels: {
        telegram: {
          enabled: true,
          botToken: "123:abc",
          dmPolicy: "pairing",   // pairing | allowlist | open | disabled
          allowFrom: ["tg:123"], // only for allowlist/open
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Choose and configure models">
    To change only the default primary model, run this on the Gateway host. Configured fallbacks stay as they are:

    ```bash
    openclaw config set agents.defaults.model.primary "anthropic/claude-sonnet-4-6"
    ```

    To set fallbacks and aliases too, merge this into your config. The array replaces any existing fallback list:

    ```json5
    {
      agents: {
        defaults: {
          model: {
            primary: "anthropic/claude-sonnet-4-6",
            fallbacks: ["openai/gpt-5.4"],
          },
          models: {
            "anthropic/claude-sonnet-4-6": { alias: "Sonnet" },
            "openai/gpt-5.4": { alias: "GPT" },
          },
        },
      },
    }
    ```

    - `agents.defaults.models` stores aliases and per-model settings. Adding an entry does not restrict which models `/model` or `--model` can select.
    - `agents.defaults.modelPolicy.allow` limits which models people can select. It accepts exact refs and `provider/*`. Omit it or use `[]` to allow any model.
    - Model refs use `provider/model` format (e.g. `anthropic/claude-opus-4-6`).
    - `agents.defaults.imageMaxDimensionPx` caps image size (default `1200`). Lower values usually use fewer vision tokens.
    - See [Models CLI](/concepts/models) for switching models in chat and [Model Failover](/concepts/model-failover) for auth rotation and fallback behavior.
    - For custom/self-hosted providers, see [Custom providers](/gateway/config-tools#custom-providers-and-base-urls) in the reference.

  </Accordion>

  <Accordion title="Control who can message the bot">
    DM access is controlled per channel via `dmPolicy` (default `"pairing"`):

    - `"pairing"`: unknown senders get a one-time pairing code to approve
    - `"allowlist"`: only senders in `allowFrom` (or the paired allow store)
    - `"open"`: allow all inbound DMs when `allowFrom` includes `"*"`; otherwise that list decides who can DM
    - `"disabled"`: ignore all DMs

    See [DM policies](/channels/pairing#dm-policies) for the QQBot exception to `"open"`.

    For groups, use `groupPolicy` (`"allowlist" | "open" | "disabled"`) plus `groupAllowFrom` or channel-specific allowlists.

    See the [full reference](/gateway/config-channels#dm-and-group-access) for per-channel details.

  </Accordion>

  <Accordion title="Set up group chat mention gating">
    Group messages default to **require mention**. Set trigger patterns per agent. By default the agent's reply posts to the group. Use `message_tool` in shared rooms where the agent should decide when to speak:

    ```json5
    {
      messages: {
        visibleReplies: "automatic", // set "message_tool" to require message-tool sends everywhere
        groupChat: {
          visibleReplies: "message_tool", // opt-in; visible output requires message(action=send)
          unmentionedInbound: "room_event", // unmentioned always-on group chatter is quiet context
        },
      },
      agents: {
        entries: {
          main: {
            groupChat: {
              mentionPatterns: ["@openclaw", "openclaw"],
            },
          },
        },
      },
      channels: {
        whatsapp: {
          groups: { "*": { requireMention: true } },
        },
      },
    }
    ```

    - Native @-mentions (WhatsApp tap-to-mention, Telegram @bot) always count. `mentionPatterns` adds safe regex patterns.
    - `messages.groupChat.visibleReplies` overrides `messages.visibleReplies` for groups and channels.
    - See [full reference](/gateway/config-channels#group-chat-mention-gating) for visible reply modes, per-channel overrides, and self-chat mode.

  </Accordion>

  <Accordion title="Restrict skills per agent">
    Use `agents.defaults.skills` for a shared baseline, then override specific
    agents with `agents.entries.*.skills`:

    ```json5
    {
      agents: {
        ownership: "explicit",
        defaults: {
          skills: ["github", "weather"],
          systemAgent: { agentId: "writer" },
          authInheritance: { agentId: "writer" },
        },
        entries: {
          writer: { workspace: "~/.openclaw/workspace" }, // inherits github, weather
          docs: { skills: ["docs-search"] }, // replaces defaults
          "locked-down": { skills: [] }, // no skills
        },
      },
      talk: { agentId: "writer" },
    }
    ```

    - Omit `agents.defaults.skills` for unrestricted skills by default.
    - Omit `agents.entries.*.skills` to inherit the defaults.
    - Set `agents.entries.*.skills: []` for no skills.
    - See [Skills](/tools/skills), [Skills config](/tools/skills-config), and
      the [Configuration Reference](/gateway/config-agents/workspace-and-bootstrap#agents-defaults-skills).

  </Accordion>

  <Accordion title="Configure per-channel health monitoring">
    Disable or enable automatic health restarts for a channel or account:

    ```json5
    {
      channels: {
        telegram: {
          healthMonitor: { enabled: false },
          accounts: {
            alerts: {
              healthMonitor: { enabled: true },
            },
          },
        },
      },
    }
    ```

    - The account setting overrides the channel setting.
    - See [Health Checks](/gateway/health) for operational debugging and the [full reference](/gateway/config-gateway#gateway) for all fields.

  </Accordion>

  <Accordion title="Configure sessions and resets">
    Sessions control conversation continuity and isolation:

    ```json5
    {
      session: {
        dmScope: "per-channel-peer",  // recommended for multi-user
        threadBindings: {
          enabled: true,
          idleHours: 24,
          maxAgeHours: 0,
        },
        reset: {
          mode: "daily",
          atHour: 4,
          idleMinutes: 120,
        },
      },
    }
    ```

    - `dmScope`: `main` (shared) | `per-peer` | `per-channel-peer` | `per-account-channel-peer`
    - `threadBindings`: defaults for sessions bound to a thread or topic. Bind one with `/acp spawn --thread auto`. List, tune, and detach with `/agents`, `/session idle`, `/session max-age`, and `/session unbind`.
    - See [Session Management](/concepts/session) for scoping, identity links, and send policy.
    - See [full reference](/gateway/config-agents/sessions#session) for all fields.

  </Accordion>

  <Accordion title="Enable sandboxing">
    Run agent sessions in isolated sandbox runtimes:

    ```json5
    {
      agents: {
        defaults: {
          sandbox: {
            mode: "non-main",  // off | non-main | all
            scope: "agent",    // session | agent | shared
          },
        },
      },
    }
    ```

    Build the image first. See [Images and setup](/gateway/sandboxing#images-and-setup).

    See [Sandboxing](/gateway/sandboxing) for the full guide and [full reference](/gateway/config-agents/sandbox#agentsdefaultssandbox) for all options.

  </Accordion>

  <Accordion title="Enable relay-backed push for official iOS builds">
    The App Store build of the iOS app uses the hosted relay at `https://ios-push-relay.openclaw.ai` and needs no config.

    Set a relay URL only if you build and distribute your own iOS app with a custom relay. The URL must match the one built into the app:

    ```json5
    {
      gateway: {
        push: {
          apns: {
            relay: {
              baseUrl: "https://relay.example.com",
              // Optional. Default: 10000
              timeoutMs: 10000,
            },
          },
        },
      },
    }
    ```

    CLI equivalent:

    ```bash
    openclaw config set gateway.push.apns.relay.baseUrl https://relay.example.com
    ```

    - iOS builds you install locally use direct APNs, not the relay.
    - If you move the app to another Gateway, reconnect it so it registers again. A registration works only with the Gateway the app paired with.
    - `OPENCLAW_APNS_RELAY_BASE_URL` and `OPENCLAW_APNS_RELAY_TIMEOUT_MS` override these settings.
    - `OPENCLAW_APNS_RELAY_ALLOW_HTTP=true` allows an HTTP relay on loopback, for development only.

    See [iOS App](/platforms/ios#relay-backed-push-for-official-builds) for the end-to-end flow and [Authentication and trust flow](/platforms/ios#authentication-and-trust-flow) for the relay security model.

  </Accordion>

  <a id="set-up-heartbeat-periodic-check-ins" />
  <Accordion title="Set up periodic check-ins">
    Periodic check-ins are ordinary jobs in **Automations**. Select the job to
    edit its schedule, scratch checklist, session, active hours, and delivery.
    You can also adjust an existing job from the CLI:

    ```bash
    openclaw cron list --all
    openclaw cron edit <job-id> --every 30m
    openclaw cron disable <job-id>
    ```

    If your config still has `heartbeat` blocks, run `openclaw doctor --fix` first to turn them into jobs.

    See [Cron jobs](/automation/cron-jobs) to create a job and
    [Heartbeat migration](/gateway/heartbeat) for the migration details.

  </Accordion>

  <Accordion title="Configure cron jobs">
    ```json5
    {
      cron: {
        enabled: true,
        sessionRetention: "24h",
      },
    }
    ```

    - `sessionRetention`: how long to keep sessions of completed isolated runs (default `24h`). Use `false` or `"0h"` to keep them.
    - Run history is kept for 7 days (`lost` rows for 24 hours), up to the newest 2000 rows per job and history class.
    - See [Cron jobs](/automation/cron-jobs) for feature overview and CLI examples.

  </Accordion>

  <Accordion title="Set up webhooks (hooks)">
    Enable HTTP webhook endpoints on the Gateway:

    ```json5
    {
      hooks: {
        enabled: true,
        token: "shared-secret",
        path: "/hooks",
        defaultSessionKey: "hook:ingress",
        allowRequestSessionKey: false,
        allowedSessionKeyPrefixes: ["hook:"],
        mappings: [
          {
            match: { path: "gmail" },
            action: "agent",
            agentId: "main",
            sessionKey: "hook:gmail",
            sessionMode: "persistent",
            deliver: true,
          },
        ],
      },
    }
    ```

    Security rules:

    - Treat all hook/webhook payload content as untrusted input.
    - Use a dedicated `hooks.token`; do not reuse active Gateway auth secrets (`gateway.auth.token` / `OPENCLAW_GATEWAY_TOKEN` or `gateway.auth.password` / `OPENCLAW_GATEWAY_PASSWORD`).
    - Send the token in a header (`Authorization: Bearer ...` or `x-openclaw-token`). Tokens in the query string are rejected.
    - `hooks.path` cannot be `/`. Use a subpath such as `/hooks`.
    - Keep `hooks.gmail.allowUnsafeExternalContent` and `hooks.mappings[].allowUnsafeExternalContent` off except for short, contained debugging.
    - If you enable `hooks.allowRequestSessionKey`, also set `hooks.allowedSessionKeyPrefixes` to limit which sessions a caller can choose.
    - Keep hook sessions isolated unless you need durable context.
    - For agents driven by hooks, use a strong modern model, a strict tool policy, and sandboxing where possible.

    See [full reference](/gateway/config-hooks#hooks) for all mapping options and Gmail integration.

  </Accordion>

  <Accordion title="Configure multi-agent routing">
    Run multiple isolated agents with separate workspaces and sessions:

    ```json5
    {
      agents: {
        ownership: "explicit",
        defaults: {
          systemAgent: { agentId: "home" },
          authInheritance: { agentId: "home" },
        },
        entries: {
          home: { workspace: "~/.openclaw/workspace-home" },
          work: { workspace: "~/.openclaw/workspace-work" },
        },
      },
      bindings: [
        { agentId: "home", match: { channel: "whatsapp", accountId: "personal" } },
        { agentId: "work", match: { channel: "whatsapp", accountId: "biz" } },
        { agentId: "home", match: { channel: "whatsapp", accountId: "*" } },
      ],
      talk: { agentId: "home" },
    }
    ```

    See [Multi-Agent](/concepts/multi-agent) and [full reference](/gateway/config-agents/entries-and-multi-agent#multi-agent-routing) for binding rules and per-agent access profiles.

  </Accordion>

  <Accordion title="Split config into multiple files ($include)">
    Use `$include` to organize large configs:

    ```json5
    // ~/.openclaw/openclaw.json
    {
      gateway: { port: 18789 },
      agents: { $include: "./agents.json5" },
      broadcast: {
        $include: ["./clients/a.json5", "./clients/b.json5"],
      },
    }
    ```

    - A single file replaces the object that contains it. A list of files is deep-merged in order, and the later file wins.
    - Keys next to `$include` override the included values.
    - Paths are relative to the including file and must stay inside the config directory. Set `OPENCLAW_INCLUDE_ROOTS` (separated by `:` on POSIX, `;` on Windows) to allow more directories.
    - When you change a setting that lives in a single-file include, the CLI and Control UI update that file. They refuse changes they cannot place in one file, such as with include lists or an `$include` at the root. Edit those files by hand.

    See [Config includes](/gateway/config-secrets-env#config-includes-$include) for limits and write rules.

  </Accordion>
</AccordionGroup>
