---
summary: "CLI reference for `openclaw channels` (accounts, status, dead letters, capabilities, resolve, logs, login/logout)"
read_when:
  - You want to add or remove channel accounts (Discord, Google Chat, iMessage, Matrix, Signal, Slack, Telegram, WhatsApp, and more)
  - You want to check channel status or tail channel logs
  - You need to inspect or resubmit a failed inbound channel event
title: "Channels"
---

# `openclaw channels`

Manage chat channel accounts and check their status. For setup steps per channel, see the [channel guides](/channels).

## Common commands

```bash
openclaw channels list
openclaw channels list --all
openclaw channels status
openclaw channels status --probe
openclaw channels capabilities
openclaw channels capabilities --channel discord --target channel:123
openclaw channels resolve --channel slack "#general" "@jane"
openclaw channels logs --channel all
openclaw channels dead-letters list --channel telegram --account default
```

### Choose the account and agent

| Flag             | Commands                                                      | Description                                                                                                                 |
| ---------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--account <id>` | `add`, `login`, `logout`, `remove`, `capabilities`, `resolve` | Channel account. Leave it out for the default account; `capabilities` then checks all accounts. An empty value is an error. |
| `--agent <id>`   | the same                                                      | Agent whose workspace provides the channel plugin. Needed with several agents and no default.                               |

`--agent` does not route messages to that agent. For routing, use [`openclaw agents bind`](/cli/agents#routing-bindings).

## List

`channels list` shows configured accounts with `installed`, `configured`, and `enabled` tags. `--all` also shows channels you can add. It does not contact the Gateway; use `channels status --probe` for a live check.

`--json` includes `label`, `origin`, accounts, and install state for each channel, and `docsPath` for official channels.

For installed plugins, setting `channels.<id>.enabled` to `false` keeps saved named accounts listed. Other saved settings get a disabled channel row, not an assumed default account. JSON lists saved names with `enabled: false`. Environment variables and old logins add no accounts; the plugin and its tools stay off. Disabled settings for missing plugins remain omitted.

## Status and logs

| Command           | Flags                                                                            |
| ----------------- | -------------------------------------------------------------------------------- |
| `channels status` | `--channel <name>`, `--probe`, `--timeout <ms>` (default `60000`), `--json`      |
| `channels logs`   | `--channel <name\|all>` (default `all`), `--lines <n>` (default `200`), `--json` |

- `channels status` shows what the Gateway last recorded. Add `--probe` to test each account now.
- If the Gateway is unreachable, it shows only what is configured.
- During startup, `--json` returns `{ "status": "starting", "startupPhase": "…" }`. Run it again later.
- `lifecycle: "blocked"` means the channel plugin failed to load. Run `openclaw doctor`, repair or update the plugin, and restart the Gateway.
- If a credential comes from a SecretRef that this command cannot read, the account shows as configured with a note.

A quiet account can be healthy even if `openclaw sessions` shows no conversation for it. Use `channels status` to check connections.

## Inbound dead letters

A dead letter is an incoming message that OpenClaw could not process after several tries. `openclaw health` and `openclaw doctor` report them. Run these commands on the Gateway host:

```bash
openclaw channels dead-letters list --channel telegram --account default
openclaw channels dead-letters list --channel telegram --account default --limit 250 --json
```

The list shows event IDs, failure reasons, attempts, and ages. `--json` also prints the message content. Without `--account`, the `default` account is used.

`list` returns at most 100 events by default. If `openclaw health` reports more failures for that account, an event you are looking for may be missing; raise `--limit` to include it. The limit applies to text and JSON output.

Fix the cause, then queue the event again:

```bash
openclaw channels dead-letters resubmit <event-id> --channel telegram --account default
```

A running channel picks it up within about five minutes. A stopped channel does so when it starts. The command refuses events that are already waiting or completed, and old events saved without their content.

## Add / remove accounts

```bash
openclaw channels add --channel telegram
openclaw channels add --channel telegram --token <bot-token>
openclaw channels add --channel nostr --private-key "$NOSTR_PRIVATE_KEY"
openclaw channels remove --channel telegram
openclaw channels remove --channel telegram --delete
```

`remove` turns the account off and keeps its settings. `--delete` removes the settings without asking. A running Gateway stops the account first.

### Guided setup

Without credential flags, `channels add` starts guided setup. It needs an interactive terminal. It asks for account IDs, optional names, and whether to route the accounts to agents. You can [change routing](/cli/agents#routing-bindings) later.

Some channels check credentials as you enter them. Telegram, for example, asks for a new bot token when Telegram rejects it, but still saves the token when the check can't run. When setup finishes, it prints an `openclaw channels status --probe` command. If the Gateway this CLI reaches reads these settings, run it to check each saved account. That Gateway can be on another host through an SSH tunnel; if it reads separate settings, set up the channel where it runs. In remote mode (`gateway.mode: "remote"`), the settings are saved on this computer, but the Gateway reads its own settings, so set up the channel and run the check where that Gateway runs, with the same `--profile` or `--container` as that Gateway. With `OPENCLAW_GATEWAY_URL` set, run the printed check here if that Gateway reads these settings, and set up the channel on that Gateway's host if it reads separate ones.

### Setup with flags

You can pass the channel ID after the option terminator, as in `openclaw channels add --token <bot-token> -- telegram`. Put all setup flags before `--`.

Each channel has its own flags. List them with:

```bash
openclaw channels add --channel telegram --help
```

All channels accept `--agent`, `--channel`, `--account`, and `--name`. Examples of channel flags:

| Channel     | Flags                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| Google Chat | `--webhook-path`, `--webhook-url`, `--audience-type`, `--audience`                                   |
| iMessage    | `--cli-path`, `--db-path`, `--service`, `--region`                                                   |
| Matrix      | `--homeserver`, `--user-id`, `--access-token`, `--password`, `--device-name`, `--initial-sync-limit` |
| Nostr       | `--private-key`, `--relay-urls`                                                                      |
| Signal      | `--signal-number`, `--signal-transport`, `--cli-path`, `--http-url`, `--http-host`, `--http-port`    |
| Tlon        | `--ship`, `--url`, `--code`, `--group-channels`, `--dm-allowlist`, `--auto-discover-channels`        |
| WhatsApp    | `--auth-dir`                                                                                         |

A missing channel plugin is installed for you. If that fails, the command exits nonzero and your config does not change.

### Headless hosts

Onboard first, then add each channel from environment variables:

```bash
export OPENAI_API_KEY="<provider-key>"
export TELEGRAM_BOT_TOKEN="<bot-token>"

openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice openai-api-key \
  --secret-input-mode ref \
  --skip-channels \
  --no-install-daemon
openclaw channels add --channel telegram --use-env
```

`--use-env` fails and names the variable if one is missing. The Gateway service needs the same variables. A running Gateway with config reload enabled restarts the channel by itself.

See [CLI automation](/start/wizard-cli-automation) and, for containers, [Docker headless bootstrap](/install/docker#headless-bootstrap).

### Where credentials are saved

New credentials go to the [secret store](/gateway/secrets/secret-store-and-egress), and `openclaw.json` keeps only a reference. Existing references, environment variables, and token files stay as they are. When you move or restore the config, move the state directory with it.

If the CLI cannot save to the store while the Gateway runs, use an existing secret reference or stop the Gateway first. Existing plaintext credentials are not moved; use Doctor or the secrets migration.

### Second accounts

When you add a second account, OpenClaw moves the channel's existing settings into `channels.<channel>.accounts`, usually as `default`. If your config has both named accounts and top-level account settings, run `openclaw doctor --fix`.

Bindings without an account ID still match the default account. Setup with flags does not add bindings.

## Login and logout (interactive)

```bash
openclaw channels login --channel whatsapp
openclaw channels logout --channel whatsapp
```

Run `login` in a terminal on the Gateway host. Agents cannot run it through `exec`; in chat, use the channel's own login tool, such as `whatsapp_login`. You can leave out `--channel` when only one configured channel supports the action. `login` also accepts `--verbose`.

- After login, a local Gateway starts the account. If it does not, the CLI gives the reason; your sign-in is still saved. In remote mode, restart the account on the remote Gateway yourself.
- Logout stops the account and deletes its saved sign-in. It does not prove that the provider revoked the token. If it warns that other credentials can still be active, remove those too.
- `add` and `login` stop if the CLI and the local Gateway use different state or config paths. Run them with the Gateway's paths.

## Per-account recovery (non-destructive)

To reconnect one account without losing its pairing, stop and start it. Both calls need `operator.admin`.

```bash
openclaw gateway call channels.stop --params '{"channel":"whatsapp","accountId":"<accountId>"}'
openclaw gateway call channels.start --params '{"channel":"whatsapp","accountId":"<accountId>"}'
openclaw channels status --channel whatsapp --probe
```

Leave out `accountId` in both calls for the default account. `channels.stop` returns `{ channel, accountId, stopped }`. `channels.start` returns `{ channel, accountId, started, outcome }`:

| `outcome.status` | Meaning and next step                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handed-off`     | The account is starting. Check its status for the connection.                                                                                                                          |
| `retry`          | Another start or stop is in progress, or the account already runs. Reasons: `task-owned`, `start-in-flight`, `stop-in-flight`. Wait, then check status.                                |
| `skipped`        | The account cannot start. Fix the reason: `disabled`, `unconfigured`, `unlinked`, `unsupported`, `autostart-suppressed`, `ambient-suppressed`, `secret-unavailable`, or `manual-stop`. |

`started: true` does not prove that the provider connection works. An unavailable secret can also return an RPC error.

To restart everything, use `openclaw gateway restart`. If channels stay off after repeated crashes, see [Restart recovery](/gateway/restart-recovery).

<a id="capabilities-probe" />

## Capabilities check

Check what a channel supports and which permissions its account has:

```bash
openclaw channels capabilities
openclaw channels capabilities --channel discord --target channel:123
```

| Flag               | Description                                                         |
| ------------------ | ------------------------------------------------------------------- |
| `--channel <name>` | Check one channel. Default: all.                                    |
| `--account <id>`   | Check one account. Requires `--channel`.                            |
| `--agent <id>`     | Agent workspace. Requires `--channel`.                              |
| `--target <dest>`  | Discord only. `channel:<id>` or a channel ID. Requires `--channel`. |
| `--timeout <ms>`   | Timeout per check. Default: `10000`, maximum: `30000`.              |
| `--json`           | Output JSON.                                                        |

Disabled or unconfigured accounts show status, not a live check. Results vary by channel: bot identity, intents, scopes, or webhook state. Discord voice checks list missing `ViewChannel`, `Connect`, `Speak`, `SendMessages`, and `ReadMessageHistory` permissions.

For Discord servers, use numeric server and channel IDs. Checks show which setting allows or blocks the channel and whether mentions are required. Test sender access separately: mention the bot from an allowed account.

## Resolve names to IDs

```bash
openclaw channels resolve --channel slack "#general" "@jane"
openclaw channels resolve --channel discord "My Server/#support" "@someone"
openclaw channels resolve --channel matrix "Project Room"
openclaw channels resolve --agent ops --channel slack "#general"
```

| Flag               | Description                                      |
| ------------------ | ------------------------------------------------ |
| `--channel <name>` | Channel. It must be installed.                   |
| `--account <id>`   | Channel account.                                 |
| `--agent <id>`     | Agent workspace.                                 |
| `--kind <kind>`    | `auto` (default), `user`, `group`, or `channel`. |
| `--json`           | Output JSON.                                     |

Active entries win when several have the same name. If the account's secret is not available, names stay unresolved and the output says why.

## Related

- [CLI reference](/cli)
- [Channels overview](/channels)
- [Configuration](/gateway/configuration)
