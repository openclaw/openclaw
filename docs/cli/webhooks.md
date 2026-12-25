---
doc-schema-version: 1
summary: "CLI reference for `openclaw webhooks` (Gmail Pub/Sub setup and runner)"
read_when:
  - You want to wire Gmail Pub/Sub events into OpenClaw
  - You need the full flag list and default values
title: "Webhooks"
---

# `openclaw webhooks`

Connect Gmail to OpenClaw through Google Pub/Sub, using `gog` (gogcli). For other
webhooks, see [Gateway hook mappings](/automation/cron-jobs#webhooks) and
[internal hooks](/automation/hooks).

## Subcommands

```bash
openclaw webhooks gmail setup --account <email> [...]
openclaw webhooks gmail run   [--account <email>] [...]
```

| Subcommand    | Description                                                                           |
| ------------- | ------------------------------------------------------------------------------------- |
| `gmail setup` | One-time wizard: Gmail watch, Pub/Sub topic/subscription, and OpenClaw hook delivery. |
| `gmail run`   | Run the Gmail watcher in the foreground.                                              |

<Note>
After setup, the Gateway starts the watcher itself. Use `gmail run` only for debugging, or when the Gateway watcher is off (`OPENCLAW_SKIP_GMAIL_WATCHER`). Do not run both at once. See [Gmail Pub/Sub integration](/automation/cron-jobs#gmail-pubsub-integration).
</Note>

## `webhooks gmail setup`

```bash
openclaw webhooks gmail setup --account you@example.com
openclaw webhooks gmail setup --account you@example.com --project my-gcp-project --json
openclaw webhooks gmail setup --account you@example.com --hook-url https://gateway.example.com/hooks/gmail
```

Before you start, authorize the Gmail account in `gog`. On macOS, setup can install missing `gcloud`, `gog`, and Tailscale with Homebrew. On other platforms, install them first.

Setup signs in to `gcloud`, enables the required APIs, creates the Pub/Sub topic and subscription, starts the Gmail watch, and saves `hooks.gmail` with `hooks.enabled: true`. By default it exposes the push endpoint to the internet through Tailscale Funnel. Running it again can replace saved Gmail settings with the defaults below.

<Warning>
Setup does not create a restricted reader agent. By default, inbound email runs as your default agent, with all of that agent's tools and files. Before you connect an untrusted inbox, complete [Configure a restricted Gmail reader](/automation/cron-jobs#configure-a-restricted-gmail-reader-recommended).
</Warning>

### Required

| Flag                | Description             |
| ------------------- | ----------------------- |
| `--account <email>` | Gmail account to watch. |

### Pub/Sub options

| Flag                    | Default                | Description                                                                                                                                                                            |
| ----------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--project <id>`        | (none)                 | GCP project id (the OAuth client owner). Falls back to the topic's own project id, then to the project resolved from `gog` credentials.                                                |
| `--topic <name>`        | `gog-gmail-watch`      | Pub/Sub topic name.                                                                                                                                                                    |
| `--subscription <name>` | `gog-gmail-watch-push` | Pub/Sub subscription name.                                                                                                                                                             |
| `--label <label>`       | `INBOX`                | Gmail label to watch.                                                                                                                                                                  |
| `--push-endpoint <url>` | (none)                 | Explicit Pub/Sub push endpoint. Skips Tailscale endpoint setup; use `--tailscale off` for externally managed exposure. The URL is used as supplied, including any required push token. |

### OpenClaw delivery options

| Flag                   | Default                                       | Description                                                                      |
| ---------------------- | --------------------------------------------- | -------------------------------------------------------------------------------- |
| `--hook-url <url>`     | `hooks.gmail.hookUrl`, then local Gateway URL | OpenClaw webhook URL; generated fallback uses `hooks.path` and the Gateway port. |
| `--hook-token <token>` | `hooks.token`, or a generated token           | OpenClaw webhook token.                                                          |
| `--push-token <token>` | `hooks.gmail.pushToken`, or a generated token | Separate token authenticating Pub/Sub to `gog gmail watch serve`.                |

<a id="gog-watch-serve-options" />

### `gog gmail watch serve` options

| Flag                  | Default         | Description                                                                                  |
| --------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| `--bind <host>`       | `127.0.0.1`     | `gog gmail watch serve` bind host.                                                           |
| `--port <port>`       | `8788`          | `gog gmail watch serve` port.                                                                |
| `--path <path>`       | `/gmail-pubsub` | `gog gmail watch serve` path. Forced to `/` with Tailscale and no explicit target.           |
| `--include-body`      | `true`          | Include email body snippets. To turn it off, set `hooks.gmail.includeBody: false` in config. |
| `--max-bytes <n>`     | `20000`         | Max bytes per body snippet.                                                                  |
| `--renew-minutes <n>` | `720` (12h)     | Renew Gmail watch every N minutes.                                                           |

### Tailscale exposure

| Flag                          | Default                                            | Description                                                      |
| ----------------------------- | -------------------------------------------------- | ---------------------------------------------------------------- |
| `--tailscale <mode>`          | `funnel`                                           | Expose push endpoint via tailscale: `funnel`, `serve`, or `off`. |
| `--tailscale-path <path>`     | `hooks.gmail.tailscale.path`, then serve path      | Path for tailscale serve/funnel.                                 |
| `--tailscale-target <target>` | `hooks.gmail.tailscale.target`, then local watcher | Tailscale serve/funnel target (port, `host:port`, or URL).       |

### Output

| Flag     | Description                                       |
| -------- | ------------------------------------------------- |
| `--json` | Print a machine-readable summary instead of text. |

The summary hides tokens. Error output can still contain sensitive text, so review it before sharing.

## `webhooks gmail run`

```bash
openclaw webhooks gmail run --account you@example.com
```

Starts the Gmail watch, runs `gog gmail watch serve`, and renews the watch. It restarts the server 5 seconds after an unexpected exit. Stop it with Ctrl-C.

### Upgrade an older gog

<Warning>
With gog older than v0.48.0, the push token and the OpenClaw hook token are visible to other local users in the process list. The hook token authorizes all enabled hook routes. OpenClaw warns when this applies.
</Warning>

For a Homebrew installation, run `openclaw doctor --repair`, or `brew update` and `brew upgrade gogcli`. Otherwise upgrade with your own installation method. Then restart the watcher, or the Gateway if it runs the watcher.

Keep tokens in config. Tokens passed with `--hook-token` or `--push-token` are visible in the process list with any gog version. Setup also passes the push endpoint, which contains the push token, to `gcloud` on the command line.

### Flags

`run` accepts the same Pub/Sub, OpenClaw delivery, `gog gmail watch serve`, and Tailscale flags as `setup`, except:

- `--account` is optional and defaults to `hooks.gmail.account`.
- `--project`, `--push-endpoint`, and `--json` are not accepted.
- Omitted flags use the saved `hooks.gmail.*` settings, then the setup defaults. `--hook-token` uses `hooks.token`. `--tailscale` uses the saved mode, or `off` when no mode is saved.
- `--topic` is the full topic path, `projects/.../topics/...`.
- The account, topic, hook token, and push token must be supplied or saved. `run` does not create them.

| Category                | Flags                                                                            |
| ----------------------- | -------------------------------------------------------------------------------- |
| Pub/Sub                 | `--account`, `--topic`, `--subscription`, `--label`                              |
| OpenClaw delivery       | `--hook-url`, `--hook-token`, `--push-token`                                     |
| `gog gmail watch serve` | `--bind`, `--port`, `--path`, `--include-body`, `--max-bytes`, `--renew-minutes` |
| Tailscale               | `--tailscale`, `--tailscale-path`, `--tailscale-target`                          |

## Verify forwarding

```bash
openclaw config validate
openclaw logs --follow
```

Send a test message from another account to the watched inbox. The watcher ignores
`SPAM`, `TRASH`, `DRAFT`, and `SENT` messages. Check the log for forwarding errors,
then check that the agent ran and delivered its reply. A successful push does not
prove that the email was processed.

Before you connect an untrusted inbox, do the
[reader boundary check](/automation/cron-jobs#verify-the-reader-boundary).

## Related

- [CLI reference](/cli)
- [Webhook automation](/automation/cron-jobs#webhooks)
- [Gmail Pub/Sub integration](/automation/cron-jobs#gmail-pubsub-integration)
- [Configuration reference](/gateway/configuration-reference) — where each webhook setting is documented
