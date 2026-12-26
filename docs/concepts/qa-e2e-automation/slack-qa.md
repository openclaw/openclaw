---
doc-schema-version: 1
summary: "The Slack QA lane and the workspace, app, and scope provisioning it needs."
read_when:
  - You are running the Slack QA lane
  - You are provisioning a Slack workspace for QA
title: "Slack QA"
---

## Slack QA

```bash
pnpm openclaw qa slack
```

Runs against one real private Slack channel with two separate bots: a driver bot
controlled by the QA harness, and the bot under test (SUT), run by a child
OpenClaw Gateway through the bundled Slack plugin.

Use a current source checkout. If the command asks you to upgrade, or does not
load on an older host, see the
[older-host import limitation](/concepts/qa-e2e-automation/operator-flow#operator-flow).

### Agent E2E recipes

`.agents/skills/slack-e2e/SKILL.md` in the checkout under test has reusable
fixtures, Gateway replies, and runtime experiments. With an authenticated Convex
CLI that can access the QA broker:

```bash
pnpm openclaw qa slack --doctor
pnpm openclaw qa slack \
  --scenario-file qa/scenarios/channels/slack-e2e-lifecycle.yaml
```

- These two modes default to Convex credentials, the CI role, and `mock-openai`. Flags and credential environment variables override them.
- Repeat `--scenario-file` to run several YAML flows. Each must declare `execution.channel: slack` and `execution.config.agentE2e: true`. Positive `retryCount` values are rejected, because native writes run once.
- `--doctor` checks the bot identities, shared workspace, channel access, Gateway connection, and scopes.
- The full lifecycle needs driver scopes `reactions:read`, `reactions:write`, `files:read`, and `files:write`. If an existing app lacks them, add them to the app and reinstall it. Basic text flows work without them.

Results show stored messages, files, and reactions, and prove that the Gateway
received and replied. They do not prove client rendering, slash commands typed by
a person, button clicks, or Agent View. Use the
[manual client workflow](/concepts/qa-e2e-automation/operator-flow#mantis-slack-desktop-and-visual-task-runners)
for those.

The run removes only the fixtures it created. `<scenario-id>-slack-e2e.json`
records accepted writes, stored state, and incomplete cleanup.

### Direct credential setup

| Variable                                           | Required with `--credential-source env` | Purpose                                                                                                                                       |
| -------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_QA_SLACK_CHANNEL_ID`                     | Yes                                     | Channel both bots belong to.                                                                                                                  |
| `OPENCLAW_QA_SLACK_DRIVER_BOT_TOKEN`               | Yes                                     | Driver bot token.                                                                                                                             |
| `OPENCLAW_QA_SLACK_SUT_BOT_TOKEN`                  | Yes                                     | SUT bot token.                                                                                                                                |
| `OPENCLAW_QA_SLACK_SUT_APP_TOKEN`                  | Yes                                     | SUT app-level token.                                                                                                                          |
| `OPENCLAW_QA_SLACK_APPROVAL_CHECKPOINT_DIR`        | No                                      | Visual approval checkpoints for Mantis: writes `<scenario>.pending.json` and `<scenario>.resolved.json`, then waits for matching `.ack.json`. |
| `OPENCLAW_QA_SLACK_APPROVAL_CHECKPOINT_TIMEOUT_MS` | No (default `120000`)                   | Checkpoint acknowledgement timeout.                                                                                                           |

### Scenarios

Shared scenarios: `thread-follow-up` and `thread-isolation`.

Slack scenarios (`qa/scenarios/channels/slack-*.yaml`):

- `slack-canary`
- `slack-mention-gating`
- `slack-mpim-app-mention-dedupe`: exactly one reply in a real group DM, plus a threaded follow-up.
- `slack-allowlist-block`
- `slack-top-level-reply-shape`
- `slack-restart-resume`

Opt-in Slack scenarios:

- `slack-channel-disabled-warning`: a disabled channel logs a warning and gets no reply.
- `slack-progress-commentary-true`, `slack-progress-commentary-false`, `slack-progress-commentary-omitted`, `slack-progress-commentary-verbose-dedupe`, and `slack-progress-commentary-verbose-full`: commentary and tool-progress settings.
- `slack-reaction-glyph-native`: the agent reacts with `✅` and Slack stores `white_check_mark`.
- `slack-chart-presentation-native` and `slack-table-presentation-native`: native chart and table blocks with accessible text.
- `slack-table-invalid-blocks-fallback`: a table over Slack's limit falls back to complete plain text.
- `slack-approval-exec-native` and `slack-approval-plugin-native`: native approval buttons for exec and plugin approvals.
- `slack-codex-approval-exec-native` and `slack-codex-approval-plugin-native`: Codex Guardian command and file approvals.

The Codex approval scenarios need an `openai/*` or `codex/*` `--model`, live model
credentials, and Codex or API-key auth that the Codex plugin accepts.

Output artifacts are `qa-suite-report.md`, `qa-suite-summary.json`, and
`qa-evidence.json`. Mantis checkpoint runs also write `approval-checkpoints/`.

### Setting up the Slack workspace

The lane needs two distinct Slack apps in one workspace, plus a channel both
bots are members of:

- `channelId` - the `Cxxxxxxxxxx` id of a channel both bots have been
  invited to. Use a dedicated channel; the lane posts on every run.
- `driverBotToken` - bot token (`xoxb-...`) of the **Driver** app.
- `sutBotToken` - bot token (`xoxb-...`) of the **SUT** app, which must be a
  separate Slack app from the driver so its bot user id is distinct.
- `sutAppToken` - app-level token (`xapp-...`) of the SUT app with
  `connections:write`, used by Socket Mode so the SUT app can receive events.

Prefer a Slack workspace dedicated to QA over reusing a production
workspace.

The manifests below are for QA only. To set up Slack for real use, see
[Slack channel quick setup](/channels/slack/setup#quick-setup).

**1. Create the Driver app**

Go to [api.slack.com/apps](https://api.slack.com/apps) → _Create New App_ →
_From a manifest_ → pick the QA workspace, paste the following manifest,
then _Install to Workspace_:

```json
{
  "display_information": {
    "name": "OpenClaw QA Driver",
    "description": "Test driver bot for OpenClaw QA Slack live lane"
  },
  "features": {
    "bot_user": {
      "display_name": "OpenClaw QA Driver",
      "always_online": true
    }
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "channels:history",
        "chat:write",
        "files:read",
        "files:write",
        "groups:history",
        "reactions:read",
        "reactions:write",
        "users:read"
      ]
    }
  },
  "settings": {
    "socket_mode_enabled": false
  }
}
```

Copy the _Bot User OAuth Token_ (`xoxb-...`) - that becomes
`driverBotToken`. The driver needs neither event subscriptions nor Socket Mode.

**2. Create the SUT app**

Repeat _Create New App → From a manifest_ in the same workspace. This manifest
leaves out reaction scopes. To run `slack-reaction-glyph-native`, add
`reactions:read` and `reactions:write` to the bot scopes.

```json
{
  "display_information": {
    "name": "OpenClaw QA SUT",
    "description": "OpenClaw QA SUT app for OpenClaw"
  },
  "features": {
    "bot_user": {
      "display_name": "OpenClaw QA SUT",
      "always_online": true
    },
    "app_home": {
      "home_tab_enabled": true,
      "messages_tab_enabled": true,
      "messages_tab_read_only_enabled": false
    }
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "app_mentions:read",
        "assistant:write",
        "channels:history",
        "channels:read",
        "chat:write",
        "commands",
        "emoji:read",
        "files:read",
        "files:write",
        "groups:history",
        "groups:read",
        "im:history",
        "im:read",
        "im:write",
        "mpim:history",
        "mpim:read",
        "mpim:write",
        "pins:read",
        "pins:write",
        "usergroups:read",
        "users:read"
      ]
    }
  },
  "settings": {
    "socket_mode_enabled": true,
    "event_subscriptions": {
      "bot_events": [
        "app_home_opened",
        "app_mention",
        "channel_rename",
        "member_joined_channel",
        "member_left_channel",
        "message.channels",
        "message.groups",
        "message.im",
        "message.mpim",
        "pin_added",
        "pin_removed"
      ]
    }
  }
}
```

After Slack creates the app, do two things on its settings page:

- _Install to Workspace_ → copy the _Bot User OAuth Token_ → that becomes
  `sutBotToken`.
- _Basic Information → App-Level Tokens → Generate Token and Scopes_ → add
  scope `connections:write` → save → copy the `xapp-...` value → that
  becomes `sutAppToken`.

Call `auth.test` on each token to check that the two bots have different user ids.
One app cannot serve as both; mention gating would fail.

**3. Create the channel**

In the QA workspace, create a channel (e.g. `#openclaw-qa`) and invite both
bots from inside the channel:

```text
/invite @OpenClaw QA Driver
/invite @OpenClaw QA SUT
```

Copy the `Cxxxxxxxxxx` id from _channel info → About → Channel ID_ - that
becomes `channelId`. Public and private channels both work.

**4. Register the credentials**

Two options. Use env vars for single-machine debugging (set the four
`OPENCLAW_QA_SLACK_*` variables and pass `--credential-source env`), or seed
the shared Convex pool so CI and other maintainers can lease them.

For the Convex pool, write the four fields to a JSON file:

```json
{
  "channelId": "Cxxxxxxxxxx",
  "driverBotToken": "xoxb-...",
  "sutBotToken": "xoxb-...",
  "sutAppToken": "xapp-..."
}
```

With `OPENCLAW_QA_CONVEX_SITE_URL` and `OPENCLAW_QA_CONVEX_SECRET_MAINTAINER`
exported in your shell, register and verify:

```bash
pnpm openclaw qa credentials add \
  --kind slack \
  --payload-file slack-creds.json \
  --note "QA Slack pool seed"

pnpm openclaw qa credentials list --kind slack --status all --json
```

Expect `count: 1`, `status: "active"`, no `lease` field.

**5. Verify end to end**

Run the lane locally to confirm both bots can talk to each other through the
broker:

```bash
pnpm openclaw qa slack \
  --credential-source convex \
  --credential-role maintainer \
  --output-dir .artifacts/qa-e2e/slack-local
```

A good run takes under 30 seconds, and `qa-suite-report.md` shows `slack-canary`
and `slack-mention-gating` as `pass`. If the run hangs for about 90 seconds and
exits with `Convex credential pool exhausted for kind "slack"`, the pool is empty
or every row is leased. Run
`qa credentials list --kind slack --status all --json` to see which.
