---
summary: "Run a single-owner OpenClaw demo on Vercel with the Container Runtime template"
read_when:
  - Deploying OpenClaw to Vercel
  - Testing the Gateway on Vercel Functions with the Control UI
  - You need to know what Vercel does not keep between invocations
title: "Vercel"
---

Run one OpenClaw Gateway and the Control UI on [Vercel](https://vercel.com) with the experimental [Container Runtime](https://vercel.com/docs/functions/runtimes/container) template in [`scripts/vercel`](https://github.com/openclaw/openclaw/tree/main/scripts/vercel). This path is a single-owner demo for short-lived instances, not an always-on deployment.

<Warning>
Vercel Functions are short-lived and stateless, and Vercel can run several instances of the same deployment with separate state. Each instance keeps config, sessions, device pairings, channel logins, and workspace files only on its own writable filesystem under `/home/node/.openclaw`; they disappear when the instance stops. Instances scale down after 5 minutes without traffic in production and after 30 seconds in preview, and one request can stay open for at most 300 seconds on Hobby (800 seconds on Pro and Enterprise). Reconnects can land on a different instance, so pairing and chat history can reset, and channels that keep sockets open (Discord, Slack Socket Mode, WhatsApp) will not stay connected. Use [Docker](/install/docker), [Fly.io](/install/fly), [Render](/install/render), or a [VPS](/vps) for an always-on Gateway.
</Warning>

## What you need

- A [Vercel account](https://vercel.com) and the [Vercel CLI](https://vercel.com/docs/cli), or a Vercel project imported from Git
- A model provider key from your [provider](/providers)
- A long random value for `OPENCLAW_GATEWAY_TOKEN`

## Deploy

<Steps>
  <Step title="Get the template">
    ```bash
    git clone --single-branch --filter=blob:none https://github.com/openclaw/openclaw.git
    cd openclaw/scripts/vercel
    vercel link
    ```

    In the Vercel project, open **Settings → Environment Variables** and confirm **Enable access to System Environment Variables** is on. New projects enable it by default. The entrypoint reads `VERCEL_ENV`, `VERCEL_URL`, `VERCEL_BRANCH_URL`, and `VERCEL_PROJECT_PRODUCTION_URL` to allow the Control UI origin and refuses to start without a public Vercel URL.

  </Step>

  <Step title="Set the environment variables">
    ```bash
    vercel env add OPENCLAW_GATEWAY_TOKEN production
    vercel env add GEMINI_API_KEY production
    vercel env add OPENCLAW_DEFAULT_MODEL production
    ```

    Add the key for your provider (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or another key from your provider page) instead of `GEMINI_API_KEY`. Set `OPENCLAW_DEFAULT_MODEL` to a `provider/model` your key can use; for a Gemini key, `google/gemini-3.8-flash` works. Repeat for the `preview` environment if you deploy previews. For a custom domain, also set `OPENCLAW_VERCEL_ALLOWED_ORIGINS` to its comma-separated `https://` origin.

  </Step>

  <Step title="Deploy">
    ```bash
    vercel deploy --prod
    ```
  </Step>
</Steps>

You can also deploy from Git: push your fork, import it in Vercel, set the project **Root Directory** to `scripts/vercel`, add the environment variables above, then deploy. Vercel detects the root `Dockerfile` and selects the Container preset.

## Sign in as the owner

1. Open `https://<your-project>.vercel.app` and enter `OPENCLAW_GATEWAY_TOKEN` as the gateway secret.
2. On a fresh instance, the entrypoint approves the first browser device that signs in with the gateway token. Give it a few seconds to connect; this browser becomes the owner.
3. Later browsers on the same instance stay pending until an owner approves them in the Control UI under **Settings → Devices**. Normal device approval stays in place after the first device.

The helper runs `openclaw devices` on the Gateway host over loopback because a Vercel container has no interactive shell. Anyone who has `OPENCLAW_GATEWAY_TOKEN` can claim the first device on a fresh instance, so keep the token secret and rotate it if it leaks.

## Select a model

The template writes `OPENCLAW_DEFAULT_MODEL` into the generated config as `agents.defaults.model.primary`, so every new instance starts with a working primary model. This is the recommended setup because instance state does not carry over.

To change the model in the Control UI instead, open **Settings → Models**. Your provider key from the environment appears under Providers (for example **Google AI Studio · Environment API key (GEMINI_API_KEY)**). Under **Defaults**, open the **Model** selector and pick a model your key can use, such as **Gemini 3.8 Flash API**. You can also send `/model <provider/model>` in chat. Without a configured default model, the first chat reports `No model is configured` until you pick one.

Model choices saved in the Control UI live on that instance and reset when a new instance starts; `OPENCLAW_DEFAULT_MODEL` is applied on every boot.

## Reconnect and instance replacement

Vercel scales instances automatically and does not pin requests to one instance. When the current instance stops or a request reaches a new one, reopen the production URL:

- The browser asks for the gateway token again when its stored device token is not valid on the new instance. The first-device helper approves it again.
- Chat history, sessions, uploads, and channel logins start empty.
- The primary model comes from `OPENCLAW_DEFAULT_MODEL`. If you chose a model in the Control UI instead, pick it again on the new instance.

## Deployment Protection

With Vercel's default **Standard Protection**, Vercel Authentication protects preview and generated deployment URLs while production domains stay reachable. On a protected URL, sign in to Vercel in the browser before opening the Control UI.

Remote CLI and API clients cannot complete Vercel Authentication's browser sign-in. Use the production domain under Standard Protection, or turn Deployment Protection off for this demo project; the Gateway still requires its token. To pair a remote CLI device on a reachable URL, run `openclaw tui --url wss://<your-project>.vercel.app --token "$OPENCLAW_GATEWAY_TOKEN"` once, then approve its request from the paired owner browser under **Settings → Devices**.

Preview branch URLs (`VERCEL_BRANCH_URL`) and unique deployment URLs (`VERCEL_URL`) are included in `gateway.controlUi.allowedOrigins` automatically. They still require a Vercel login in the browser while protected.

## How the template works

- The `Dockerfile` starts from `ghcr.io/openclaw/openclaw:latest` (replace the tag with an immutable digest from the [package registry](https://github.com/openclaw/openclaw/pkgs/container/openclaw) to pin a release) and installs `entrypoint.sh`.
- The entrypoint requires `OPENCLAW_GATEWAY_TOKEN`, aligns the Gateway port with Vercel's `PORT`, writes `/home/node/.openclaw/openclaw.json` with local gateway mode, token authentication, `gateway.trustedProxies` for Vercel's router on loopback, Control UI origins for the project's Vercel URLs, and the optional default model.
- It then starts `node openclaw.mjs gateway` and runs the first-device helper. The Gateway serves the Control UI, `/healthz`, and `/readyz` on port `80`.

State lives under `/home/node/.openclaw` instead of `/tmp`, which Vercel mounts as a 512 MiB tmpfs and is too small for OpenClaw's plugin captures after startup.

Because the config is regenerated at every boot, change settings through environment variables, not by editing `/home/node/.openclaw/openclaw.json`.

## Environment variables

| Variable                          | Required | Purpose                                                                                                                                                          |
| --------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_GATEWAY_TOKEN`          | Yes      | Gateway authentication token. The entrypoint refuses to start without it.                                                                                        |
| Provider key                      | Yes      | Model provider credential passed to the Gateway, such as `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`.                                             |
| `OPENCLAW_DEFAULT_MODEL`          | No       | Primary model as `provider/model`, for example `google/gemini-3.8-flash`. Applied on every instance. Without it, choose a model in the Control UI after pairing. |
| `OPENCLAW_VERCEL_ALLOWED_ORIGINS` | No       | Comma-separated extra Control UI origins, for example `https://openclaw.example.com` for a custom domain.                                                        |

## Limits

| Area            | Behavior on Vercel                                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storage         | Instance-local `/home/node/.openclaw` only; config, sessions, pairings, channel logins, and workspace reset when the instance stops.                       |
| Instances       | Vercel scales instances automatically and does not pin requests to one instance. A reconnect can reach a new instance with empty sessions and pairing.     |
| Idle            | Instances scale down after 5 minutes without traffic in production and after 30 seconds in preview. The next request starts a fresh instance.              |
| Request length  | At most 300 seconds on Hobby; 800 seconds on Pro and Enterprise. The first turn on a fresh instance can be slow while plugins initialize.                  |
| Model providers | Credentials come from environment variables. Control UI model choices stay on the instance; set `OPENCLAW_DEFAULT_MODEL` to apply a primary model on boot. |
| Channels        | Long-lived sockets are not supported. Use an always-on host for Discord, Slack Socket Mode, WhatsApp, and other channels.                                  |

Use [Docker](/install/docker), [Fly.io](/install/fly), [Render](/install/render), or a [VPS](/vps) when you need persistent state and always-on channels.

## Related

- [Vercel Container Runtime](https://vercel.com/docs/functions/runtimes/container)
- [Vercel Functions limits](https://vercel.com/docs/functions/limitations)
- [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection)
- [Gateway configuration](/gateway/config-gateway)
- [Devices](/cli/devices)
- [Docker](/install/docker)
