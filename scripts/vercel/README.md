# Vercel Container Runtime template

Deploys one single-owner OpenClaw Gateway and the Control UI demo on [Vercel](https://vercel.com) with the Container Runtime.

Full instructions, environment variables, deployment protection, reconnect behavior, and limits: [Deploy OpenClaw on Vercel](https://docs.openclaw.ai/install/vercel).

## Files

- `Dockerfile`: builds a thin image from the official `ghcr.io/openclaw/openclaw` image and installs the entrypoint.
- `entrypoint.sh`: validates `OPENCLAW_GATEWAY_TOKEN`, writes an ephemeral Gateway config to `/home/node/.openclaw/openclaw.json` (including `OPENCLAW_DEFAULT_MODEL` when set), starts the Gateway on `$PORT` (port `80` by default), and approves the first device that signs in with the gateway token.

## Quick start

```bash
vercel link
vercel env add OPENCLAW_GATEWAY_TOKEN production
vercel env add GEMINI_API_KEY production                 # or your provider's key
vercel env add OPENCLAW_DEFAULT_MODEL production         # e.g. google/gemini-3.8-flash
vercel deploy --prod
```

Enable **Settings → Environment Variables → Enable access to System Environment Variables** in the Vercel project (on by default for new projects) so the template can read the project's Vercel URLs for Control UI origins and preview branch URLs.

## Important limits

- Instances are short-lived and not pinned: Vercel can run several instances with separate state, and reconnects can land on a new instance. Everything under `/home/node/.openclaw` (config, sessions, device pairings, channel logins, workspace files) resets when the instance stops.
- Instances scale down after 5 minutes without traffic in production and after 30 seconds in preview. Requests are capped at 300 seconds on Hobby and 800 seconds on Pro and Enterprise.
- The first device that signs in with the gateway token is approved as owner on each fresh instance; later devices need approval under **Settings → Devices** in the Control UI. Anyone with the token can claim a fresh instance.
- With Vercel's Standard Protection, preview and unique deployment URLs require a Vercel login in the browser; remote CLI clients cannot complete that login.
- Long-lived channels and persistent history are not supported. Run an always-on Gateway on [Docker](https://docs.openclaw.ai/install/docker), [Fly.io](https://docs.openclaw.ai/install/fly), [Render](https://docs.openclaw.ai/install/render), or a [VPS](https://docs.openclaw.ai/vps).
