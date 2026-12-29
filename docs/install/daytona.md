---
summary: "Run OpenClaw in a Daytona cloud sandbox with SSH access and signed preview URLs"
read_when:
  - Running OpenClaw in a Daytona sandbox
  - You want a cloud sandbox for OpenClaw without managing a VPS
title: "Daytona"
---

Run an OpenClaw Gateway in a [Daytona](https://www.daytona.io) cloud sandbox. OpenClaw
comes pre-installed in the `daytona-medium` snapshot.

Keep the Gateway on loopback and open the dashboard through Daytona's signed preview URLs.
Do not expose the Gateway port to the public internet.

## What you need

- [Daytona account](https://app.daytona.io) (free tier available)
- Daytona API key from the [Daytona dashboard](https://app.daytona.io/dashboard/keys)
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
    powershell -Command "irm https://get.daytona.io/windows | iex"
    ```
  </Tab>
</Tabs>

Verify the installation:

```bash
daytona --version
```

If a sandbox command is missing, update the CLI, for example with
`brew upgrade daytonaio/cli/daytona`.

## Authenticate

```bash
daytona login --api-key=YOUR_API_KEY
```

## Create a sandbox

```bash
daytona sandbox create --name openclaw --snapshot daytona-medium --auto-stop 0
```

| Flag                        | Why                                                |
| --------------------------- | -------------------------------------------------- |
| `--snapshot daytona-medium` | Provides enough memory headroom to run the Gateway |
| `--auto-stop 0`             | Keeps the sandbox running until manually stopped   |

## Connect via SSH

```bash
daytona ssh openclaw
```

## Run onboarding

Inside the sandbox, configure OpenClaw in one command:

```bash
openclaw onboard --non-interactive --accept-risk \
  --anthropic-api-key YOUR_ANTHROPIC_KEY \
  --skip-daemon --skip-channels --skip-skills --skip-hooks --skip-health
```

Use the key flag for your provider, such as `--openai-api-key` or `--openrouter-api-key`;
`openclaw onboard --help` lists them. Keep `--skip-daemon`: Daytona sandboxes have no
service manager, so you start the Gateway yourself. For interactive setup, run
`openclaw onboard` without flags.

Onboarding creates a Gateway token. Print it from an interactive terminal on the sandbox:

```bash
openclaw gateway auth-token --show
```

## Allow the preview URL origin

From your **local terminal** (not the sandbox SSH session), generate a signed
preview URL for the Gateway port:

```bash
daytona preview-url openclaw --port 18789
```

Copy the URL it prints. Back in the sandbox SSH session, allow that origin and
trust the in-sandbox preview proxy, replacing the example URL with your own:

```bash
openclaw config set gateway.controlUi.allowedOrigins '["PASTE_YOUR_PREVIEW_URL"]'
openclaw config set gateway.trustedProxies '["127.0.0.1"]'
```

Copy the URL from the terminal, not the browser. A trailing slash or a path makes the
Gateway reject the connection.

## Start the Gateway

```bash
nohup openclaw gateway run > /tmp/gateway.log 2>&1 &
```

The Gateway keeps running after you disconnect. Check it:

```bash
openclaw gateway health
```

To restart the Gateway later (after config changes or updates):

```bash
pkill -f "openclaw gateway" || true
nohup openclaw gateway run > /tmp/gateway.log 2>&1 &
```

## Open the dashboard

Open the preview URL you generated earlier in your browser. The Control UI
asks for the gateway token on first connect; paste the value you printed
after onboarding.

### Approve your device

The first browser connection queues a device pairing request. Back in your
sandbox SSH session:

```bash
# List pending requests and copy the request id
openclaw devices list

# Approve it
openclaw devices approve REQUEST_ID
```

## Security

| Layer           | Description                                            |
| --------------- | ------------------------------------------------------ |
| Preview URL     | Time-limited signed URL (expires after 1 hour)         |
| Gateway token   | Required to connect via the Control UI                 |
| Device approval | Each new browser or client must be explicitly approved |

Keep your Gateway token and preview URLs private.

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

`openclaw update` cannot write to the snapshot's npm directory. Update from the sandbox SSH
session instead. On npm 11.15 and earlier, omit `--allow-scripts=openclaw`.

```bash
sudo env "PATH=$PATH" npm install --global openclaw@latest --allow-scripts=openclaw
openclaw doctor
```

Then [restart the Gateway](#start-the-gateway).

<a id="gateway-not-running-after-sandbox-restart" />

## Stop and resume the sandbox

```bash
# Stop
daytona sandbox stop openclaw

# Resume
daytona sandbox start openclaw
```

Your data is kept, but the Gateway does not start by itself. After a resume, start it again:

```bash
daytona ssh openclaw
nohup openclaw gateway run > /tmp/gateway.log 2>&1 &
```

## Troubleshooting

### Preview URL expired

Preview URLs are time-limited (default 3600 seconds). Regenerate from your
local terminal, optionally with a longer expiry:

```bash
daytona preview-url openclaw --port 18789 --expires 86400
```

Each URL has a different host. Set `gateway.controlUi.allowedOrigins` to the new URL and
restart the Gateway, or the Control UI fails with `origin not allowed`.

### Sandbox auto-stopped

If the sandbox was created without `--auto-stop 0`, it stops automatically
when idle. Resume it with `daytona sandbox start openclaw`.

### Gateway port not reachable

Confirm the Gateway is running and listening:

```bash
openclaw gateway health
tail -20 /tmp/gateway.log
```

If you changed the Gateway port, pass the same port to `daytona preview-url`.

## Notes

- For programmatic sandbox provisioning, see the
  [Daytona OpenClaw SDK guide](https://www.daytona.io/docs/en/guides/openclaw/openclaw-sdk-sandbox/)

## Related

- [Gateway remote access](/gateway/remote)
- [Gateway security](/gateway/security)
- [Updating OpenClaw](/install/updating)
