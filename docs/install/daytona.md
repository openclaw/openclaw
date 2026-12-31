---
summary: "Run OpenClaw in a Daytona cloud sandbox with SSH access and a private preview URL"
read_when:
  - Running OpenClaw in a Daytona sandbox
  - You want a cloud sandbox for OpenClaw without managing a VPS
title: "Daytona"
---

Run an OpenClaw Gateway in a [Daytona](https://www.daytona.com) cloud sandbox and open the
Control UI through a private preview URL. Do not make the Gateway port public.

This page is for Daytona CLI 2.20 or later. If you created your sandbox with CLI 0.x, see
[Older Daytona sandboxes](#older-daytona-sandboxes).

## What you need

- [Daytona account](https://app.daytona.com)
- Daytona API key from the [Daytona dashboard](https://app.daytona.com/dashboard/keys), with
  read, write, and delete permissions for sandboxes and secrets
- API key for your model provider (Anthropic, OpenAI, etc.)

## Install the Daytona CLI

<Tabs>
  <Tab title="macOS / Linux">
    ```bash
    brew install daytonaio/cli/daytona
    ```
  </Tab>
  <Tab title="Windows">
    ```powershell
    powershell -Command "irm https://github.com/daytona/clients/releases/latest/download/install.ps1 | iex"
    ```
  </Tab>
</Tabs>

Verify the installation:

```bash
daytona --version
```

You need version 2.20 or later. Update an older CLI with `brew upgrade daytonaio/cli/daytona`,
or run the Windows command again. Without Homebrew, use Daytona's
[install script](https://www.daytona.com/docs/cli#install-the-daytona-cli).

## Authenticate

```bash
daytona login --token YOUR_API_KEY
```

Without `--token`, `daytona login` signs you in with your browser.

## Store your model provider key

Save the key as a [Daytona secret](https://www.daytona.com/docs/secrets). The sandbox gets only
a placeholder, and Daytona puts the real key into HTTPS requests to the domain you allow.

All sandboxes in a Daytona project share its secrets. Check whether this one exists:

```bash
daytona secret get ANTHROPIC_API_KEY
```

If it exists, do not run the next command: it replaces the key for every sandbox that uses it.
Use the existing secret if its allowed domains include `api.anthropic.com`. Otherwise, sign in
with an API key from another Daytona project.

If Daytona reports `not found`, run this command, paste the key, and press Enter. Then press
Ctrl+D, or on Windows Ctrl+Z and Enter:

```bash
daytona secret set ANTHROPIC_API_KEY --stdin --allowed-domain api.anthropic.com
```

For another provider, use its values in these commands and the ones below:

| Provider   | Secret name          | Allowed domain      | `--auth-choice`      |
| ---------- | -------------------- | ------------------- | -------------------- |
| Anthropic  | `ANTHROPIC_API_KEY`  | `api.anthropic.com` | `apiKey`             |
| OpenAI     | `OPENAI_API_KEY`     | `api.openai.com`    | `openai-api-key`     |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter.ai`     | `openrouter-api-key` |

## Create a sandbox

```bash
daytona sandbox create --name openclaw --secret ANTHROPIC_API_KEY --cpu 1 --memory 4096 --persistent --lifecycle-timeout 24h --on-lifecycle-timeout stop
```

| Flag                          | Why                                                     |
| ----------------------------- | ------------------------------------------------------- |
| `--secret ANTHROPIC_API_KEY`  | Gives OpenClaw the placeholder for your key             |
| `--cpu 1 --memory 4096`       | Provides enough memory headroom to run the Gateway      |
| `--persistent`                | Keeps your data when the sandbox stops                  |
| `--lifecycle-timeout 24h`     | Runs the sandbox for 24 hours. The default is 5 minutes |
| `--on-lifecycle-timeout stop` | Then stops it, so you can start it again                |

A Daytona sandbox always has a time limit. The maximum depends on your plan and is usually
24 hours. If yours is lower, use it instead of `24h` here and when you restart the countdown.
To keep the Gateway online, [restart the countdown](#stop-and-resume-the-sandbox) before it ends.

After Daytona creates the sandbox, turn off its idle timeout. Your Daytona project may set one that
stops or deletes the sandbox while OpenClaw waits for messages:

```bash
daytona sandbox update openclaw --idle-timeout off
```

## Connect via SSH

```bash
daytona sandbox ssh openclaw
```

## Install OpenClaw

Inside the sandbox, run the [installer](/install/installer). It also installs Node.js:

```bash
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --no-onboard
```

## Run onboarding

Inside the sandbox, configure OpenClaw in one command:

```bash
openclaw onboard --non-interactive --accept-risk \
  --auth-choice apiKey --secret-input-mode ref \
  --skip-daemon --skip-channels --skip-skills --skip-hooks --skip-health
```

With `--secret-input-mode ref`, OpenClaw reads the key from the environment and does not save
it. Keep `--skip-daemon`: Daytona sandboxes have no service manager, so you start the Gateway
yourself. For interactive setup, run `openclaw onboard` without flags.

Onboarding creates a Gateway token. Print it from an interactive terminal on the sandbox:

```bash
openclaw gateway auth-token --show
```

## Allow the preview URL origin

From your **local terminal** (not the sandbox SSH session), expose the Gateway port as a
private preview URL:

```bash
daytona sandbox port expose openclaw 18789
```

Copy the URL it prints. Back in the sandbox SSH session, allow that origin and let Daytona's
preview proxy reach the Gateway:

```bash
openclaw config set gateway.publicOrigin PASTE_YOUR_PREVIEW_URL
openclaw config set gateway.trustedProxies '["169.254.0.0/16"]'
openclaw config set gateway.bind lan
```

The proxy does not connect over loopback, so the Gateway must listen on the sandbox's network
too. The proxy's address is in `169.254.0.0/16` and differs per sandbox. Other sandboxes and the
internet can reach only the ports you expose.

To keep the Gateway on loopback, skip this section. [Start the Gateway](#start-the-gateway), then
[use an SSH tunnel](#use-an-ssh-tunnel-instead).

## Start the Gateway

```bash
setsid --fork openclaw gateway run > /tmp/gateway.log 2>&1 < /dev/null
```

`setsid --fork` keeps the Gateway running after you disconnect. `nohup` is not enough, because
the Gateway stops when its terminal closes. Check it:

```bash
openclaw gateway health
```

Startup can take 30 seconds. If the check cannot connect yet, wait and run it again.

To restart the Gateway later (after config changes or updates):

```bash
pkill -f "openclaw[ -]gateway"
pidwait -f "openclaw[ -]gateway"
setsid --fork openclaw gateway run > /tmp/gateway.log 2>&1 < /dev/null
```

`pidwait` waits until the old Gateway has stopped. Without it, the new one can exit because the
old one still owns the state.

## Open the dashboard

Open the preview URL in your browser. Because the URL is private, Daytona first asks you to
[sign in](https://www.daytona.com/docs/preview#browser-sign-in). The Control UI then asks for the
Gateway secret on first connect. Paste the token you printed after onboarding.

### Approve your device

The first browser connection queues a device pairing request. Back in your
sandbox SSH session:

```bash
# List pending requests and copy the request id
openclaw devices list

# Approve it
openclaw devices approve REQUEST_ID
```

### Use an SSH tunnel instead

With the Gateway on loopback, forward its port from your local terminal and keep the command
running:

```bash
daytona sandbox ssh openclaw -N -L 18789:127.0.0.1:18789
```

Open `http://127.0.0.1:18789/` and paste the Gateway token. This browser counts as local, so it
needs no device approval. If your computer already uses port 18789, change the first number and
open that port instead.

## Security

| Layer           | Description                                                   |
| --------------- | ------------------------------------------------------------- |
| Preview URL     | Opens only for signed-in members of your Daytona organization |
| Gateway token   | Required to connect via the Control UI                        |
| Device approval | Each new browser or client must be explicitly approved        |
| Daytona secret  | The sandbox holds a placeholder, not your provider key        |

Keep your Gateway token private. Do not expose the port with `--public`: that removes the
Daytona sign-in.

## Channel setup

Unknown senders require pairing approval by default; see
[Pairing](/channels/pairing).

### Telegram

Create a bot with [@BotFather](https://t.me/botfather) (`/newbot`), copy the
token, then configure OpenClaw from the sandbox SSH session:

```bash
export TELEGRAM_BOT_TOKEN="<bot-token>"
openclaw channels add --channel telegram --use-env
```

Also store `TELEGRAM_BOT_TOKEN=<bot-token>` in `~/.openclaw/.env` so the
Gateway has it after a restart. `--use-env` does not copy it into `openclaw.json`.

Restart the Gateway (see above), send your bot a DM, then approve the pairing
code it reports:

```bash
openclaw pairing list telegram
openclaw pairing approve telegram PAIRING_CODE
```

Pairing codes expire after 1 hour. Full reference: [Telegram](/channels/telegram).

### WhatsApp

WhatsApp ships as a separate plugin, so install and enable it first:

```bash
openclaw plugins install @openclaw/whatsapp
openclaw plugins enable whatsapp
```

Without `enable`, the Gateway reports the channel as configured but untrusted.

Then link the account by scanning a QR code from the sandbox SSH session:

```bash
openclaw channels login --channel whatsapp
```

On your phone: **Settings → Linked Devices → Link a Device**, then scan the QR
code shown in the terminal. Restart the Gateway after linking, then message
yourself on WhatsApp and OpenClaw replies in that chat.

Your own number needs no pairing approval. For allowlists and personal-number mode, see
[WhatsApp](/channels/whatsapp).

## Updating

From the sandbox SSH session:

```bash
openclaw update
```

Then [restart the Gateway](#start-the-gateway). If you created the sandbox with CLI 0.x, see
[Older Daytona sandboxes](#older-daytona-sandboxes) instead.

<a id="gateway-not-running-after-sandbox-restart" />

## Stop and resume the sandbox

If you created the sandbox with CLI 0.x, see [Older Daytona sandboxes](#older-daytona-sandboxes).
Otherwise, run these from your local terminal:

```bash
# Restart the 24-hour countdown
daytona sandbox update openclaw --lifecycle-timeout 24h

# Stop
daytona sandbox stop openclaw

# Start, with a new 24-hour countdown
daytona sandbox start openclaw
```

Your data and the preview URL are kept, but the Gateway does not start by itself. After a start,
[connect via SSH](#connect-via-ssh) and [start the Gateway](#start-the-gateway) again. Daytona
bills CPU and memory only while the sandbox runs.

Avoid `daytona sandbox pause`. After a resume, model requests can fail with
`SELF_SIGNED_CERT_IN_CHAIN` until you restart the Gateway.

Deleting the sandbox removes all its data, including backups stored in it. To keep your data, first
[create a new backup](/install/backups) and copy it to your computer with `daytona sandbox cp`.

```bash
daytona sandbox delete openclaw
```

If you created the secret only for this sandbox, delete it too. If Daytona reports that it is
still referenced, try again after a minute:

```bash
daytona secret delete ANTHROPIC_API_KEY
```

## Troubleshooting

### Preview URL does not open the Control UI

This table is for sandboxes from CLI 2.x. For CLI 0.x, get a new preview URL and allow it as shown in
[Older Daytona sandboxes](#older-daytona-sandboxes).

| Message                                | Fix                                                                                                                                                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox not running`                  | [Start the sandbox and the Gateway](#stop-and-resume-the-sandbox).                                                                                                                                       |
| `bad gateway`                          | [Check the Gateway](#gateway-port-not-reachable). If it listens only on loopback, set `gateway.bind` to `lan`.                                                                                           |
| `Proxy client attribution is required` | Set `gateway.trustedProxies` as shown in [Allow the preview URL origin](#allow-the-preview-url-origin).                                                                                                  |
| **Page address not allowed**           | Set `gateway.publicOrigin` to the URL that `daytona sandbox port expose openclaw 18789` prints. If `gateway.controlUi.allowedOrigins` is set, also add the URL to that list, without the trailing slash. |

### Sandbox auto-stopped

The sandbox stops when its countdown ends. [Start it and the Gateway](#stop-and-resume-the-sandbox)
again.

<a id="preview-url-expired" />

### Older Daytona sandboxes

Version 2.x of the CLI does not show sandboxes that you created with version 0.x. Manage those
with the [`daytona-v0` command](https://www.daytona.com/docs/v0/cli), which you can install next
to it. A self-hosted Daytona also needs the 0.x CLI.

| Task                  | Command                                                        |
| --------------------- | -------------------------------------------------------------- |
| Start the sandbox     | `daytona-v0 sandbox start openclaw`                            |
| Stop the sandbox      | `daytona-v0 sandbox stop openclaw`                             |
| Connect via SSH       | `daytona-v0 ssh openclaw`                                      |
| Get a new preview URL | `daytona-v0 preview-url openclaw --port 18789 --expires 86400` |

After a start, connect via SSH and [start the Gateway](#start-the-gateway). Preview URLs expire
after an hour by default, and each one has a different host. Set `gateway.controlUi.allowedOrigins`
to the new URL and restart the Gateway, or the Control UI cannot connect.

In these sandboxes, `openclaw update` fails because root owns the npm directory. Stop the Gateway
and update from the sandbox SSH session instead. On npm 11.15 and earlier, omit
`--allow-scripts=openclaw`.

```bash
pkill -f "openclaw[ -]gateway"
pidwait -f "openclaw[ -]gateway"
sudo env "PATH=$PATH" npm install --global openclaw@latest --allow-scripts=openclaw
openclaw doctor --fix
```

Then [start the Gateway](#start-the-gateway).

### Gateway port not reachable

Confirm the Gateway is running and listening:

```bash
openclaw gateway health
tail -20 /tmp/gateway.log
```

If you changed the Gateway port, expose that port instead of `18789`.

## Notes

- For programmatic sandbox provisioning, see the
  [Daytona OpenClaw SDK guide](https://www.daytona.com/docs/guides/openclaw/openclaw-sdk-sandbox)

## Related

- [Gateway remote access](/gateway/remote)
- [Gateway security](/gateway/security)
- [Updating OpenClaw](/install/updating)
