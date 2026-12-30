---
doc-schema-version: 1
summary: "Flags for the live channel tests, and how to run the Buzz, Telegram, and Discord tests"
read_when:
  - You are running the Buzz, Telegram, or Discord QA lane
  - You need the flags every real-transport lane accepts
title: "Channel QA reference"
---

## Buzz, Discord, Slack, Telegram, and WhatsApp QA reference

These tests use real channel accounts. Matrix uses a temporary local server instead. See [Matrix live lane](/concepts/qa-e2e-automation/operator-flow#matrix-live-lane), [Slack QA](/concepts/qa-e2e-automation/slack-qa), and [WhatsApp QA](/concepts/qa-e2e-automation/whatsapp-and-credentials#whatsapp-qa).

### Shared CLI flags

| Flag                                  | Default                                            | Description                                                                                                                                                                                                      |
| ------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--scenario <id>`                     | -                                                  | Run only this scenario. Repeatable.                                                                                                                                                                              |
| `--output-dir <path>`                 | `<repo>/.artifacts/qa-e2e/<transport>-<timestamp>` | Where reports, evidence, and logs go. Relative paths start at `--repo-root`.                                                                                                                                     |
| `--repo-root <path>`                  | Current directory                                  | Repository root, when you run from another folder.                                                                                                                                                               |
| `--sut-account <id>`                  | `sut`                                              | Temporary account ID in the QA Gateway config.                                                                                                                                                                   |
| `--provider-mode <mode>`              | `live-frontier` (Buzz: `mock-openai`)              | `mock-openai`, `aimock`, or `live-frontier`.                                                                                                                                                                     |
| `--model <ref>` / `--alt-model <ref>` | Provider default                                   | Primary and alternate models.                                                                                                                                                                                    |
| `--fast`                              | Off                                                | Provider fast mode where supported.                                                                                                                                                                              |
| `--credential-source <source>`        | `OPENCLAW_QA_CREDENTIAL_SOURCE`                    | `env` or `convex`. Telegram accepts only `convex`. Buzz uses `file` when you set `--credential-file`. See [Convex credential pool](/concepts/qa-e2e-automation/whatsapp-and-credentials#convex-credential-pool). |
| `--credential-role <maintainer\|ci>`  | `ci` in CI, `maintainer` otherwise                 | Role for `--credential-source convex`.                                                                                                                                                                           |
| `--credential-file <path>`            | -                                                  | JSON credential file for local Buzz runs.                                                                                                                                                                        |
| `--allow-failures`                    | Off                                                | Do not return a failing exit code when scenarios fail.                                                                                                                                                           |
| `--list-scenarios`                    | Off                                                | Discord, Slack, and Telegram only. Print the selected scenario IDs and exit.                                                                                                                                     |

Every run writes `qa-suite-report.md`, `qa-suite-summary.json`, and `qa-evidence.json`.

### Buzz QA

```bash
pnpm openclaw qa buzz \
  --credential-file /secure/path/buzz-qa-credentials.json
```

This uses one real Buzz room and two Nostr identities: one sends messages, and the other is the agent under test. The default mock model needs no provider key.

The credential file is JSON with `relayUrl`, `roomId`, `driverPrivateKey`, and `sutPrivateKey`. A closed relay can also need `driverAuthTag` and `sutAuthTag`. Hosted relays must use `wss://`. Plain `ws://` works only for local relays.

- Both identities must be members of the room, and the agent's identity must have the **Bot** role. A closed relay can also need both as relay members.
- Use identities made only for QA, never a person's owner or admin key.
- Keep private keys and auth values out of logs, command lines, screenshots, and source control.

The default scenarios are `channel-canary` and `channel-mention-gating`.

### Telegram QA

```bash
pnpm openclaw qa telegram
```

This uses a private group on Telegram's Test Server. The credential pool supplies the bot and the test user, so no production Telegram account is needed. Set:

- `OPENCLAW_QA_CONVEX_SITE_URL`
- `OPENCLAW_QA_CONVEX_SECRET_MAINTAINER`, or `OPENCLAW_QA_CONVEX_SECRET_CI` with `--credential-role ci`

To see the scenarios that would run, use `pnpm openclaw qa telegram --list-scenarios --provider-mode mock-openai`. `telegram-startup-getme-live` is not in that list; run it with `qa suite --scenario telegram-startup-getme-live`.

To test an installed npm package:

```bash
OPENCLAW_QA_CREDENTIAL_SOURCE=convex \
pnpm test:docker:npm-telegram-live
```

This also measures the reply time and adds it to `qa-evidence.json` under `result.timing`:

| Variable                                 | Default              | Meaning                   |
| ---------------------------------------- | -------------------- | ------------------------- |
| `OPENCLAW_NPM_TELEGRAM_RTT_SAMPLES`      | `20`                 | Number of checks          |
| `OPENCLAW_NPM_TELEGRAM_RTT_TIMEOUT_MS`   | 30 s                 | Time limit for each check |
| `OPENCLAW_NPM_TELEGRAM_RTT_MAX_FAILURES` | The number of checks | Failed checks allowed     |

### Discord QA

```bash
pnpm openclaw qa discord
```

This uses a private Discord channel and two bots: one sends messages, and the other is the agent under test.

To let a coding agent run the full test with pooled credentials, use `.agents/skills/discord-e2e/SKILL.md`. It needs a Convex CLI that is already signed in:

```bash
pnpm openclaw qa discord --doctor
pnpm openclaw qa discord \
  --scenario-file qa/scenarios/channels/discord-e2e-lifecycle.yaml
```

These two default to Convex, the CI role, and `mock-openai`. `--scenario-file` is repeatable. Its YAML must set `execution.channel: discord` and `execution.config.agentE2e: true`, and cannot use a positive `retryCount`.

Slash commands, buttons, modals, ephemeral messages, and bot DMs need a manual check in a real Discord client. Test threads are archived, not deleted, when the bot cannot manage threads.

Required env when `--credential-source env`:

- `OPENCLAW_QA_DISCORD_GUILD_ID`
- `OPENCLAW_QA_DISCORD_CHANNEL_ID`
- `OPENCLAW_QA_DISCORD_DRIVER_BOT_TOKEN`
- `OPENCLAW_QA_DISCORD_SUT_BOT_TOKEN`
- `OPENCLAW_QA_DISCORD_SUT_APPLICATION_ID` - must match the user ID of the bot under test.

For voice tests, also set `OPENCLAW_QA_DISCORD_VOICE_CHANNEL_ID`. It is required for `discord-transcripts-voice-authorization` with env credentials. Without it, `discord-voice-autojoin` uses the first voice or stage channel that the bot can see.

Scenarios (`qa/scenarios/channels/discord-*.yaml`):

| Scenario                                   | Checks                                                                                             | Runs by default |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- | --------------- |
| `discord-canary`                           | Basic reply                                                                                        | Yes             |
| `discord-mention-gating`                   | Replies only when mentioned                                                                        | Yes             |
| `discord-native-help-command-registration` | `/help` is registered with Discord                                                                 | Yes             |
| `discord-progress-draft-lifecycle`         | The progress draft is deleted after a good answer and stays after an error                         | Yes             |
| `discord-voice-autojoin`                   | The bot joins the voice or stage channel. Runs by itself                                           | No              |
| `discord-transcripts-voice-authorization`  | Only an allowed sender can start and stop a voice transcript                                       | No              |
| `discord-status-reactions-tool-only`       | Status reactions, with screenshots. Runs by itself                                                 | No              |
| `discord-thread-reply-filepath-attachment` | See [Discord Mantis scenarios](/concepts/qa-e2e-automation/operator-flow#discord-mantis-scenarios) | No              |

To run one that is off by default, name it:

```bash
pnpm openclaw qa discord \
  --scenario discord-voice-autojoin \
  --provider-mode mock-openai
```

The transcript test needs a voice channel that is empty and reserved for QA. The test does not check who else is in it. Put its `voiceChannelId` in the Convex credential:

```bash
pnpm openclaw qa discord \
  --scenario discord-transcripts-voice-authorization \
  --provider-mode live-frontier \
  --credential-source convex \
  --credential-role maintainer
```

To run the status-reaction test:

```bash
pnpm openclaw qa discord \
  --scenario discord-status-reactions-tool-only \
  --provider-mode live-frontier \
  --model openai/gpt-5.6-luna \
  --alt-model openai/gpt-5.6-luna \
  --fast
```

This test also writes `discord-qa-reaction-timelines.json` and `discord-status-reactions-tool-only-timeline.png`.
