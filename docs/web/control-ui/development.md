---
summary: "Build the Control UI, run the dev server, and point it at a remote Gateway"
read_when:
  - Building or serving the Control UI yourself
  - Running the Vite dev server against a remote Gateway
title: "Build and develop"
sidebarTitle: "Build and develop"
---

Contributor notes for building the Control UI and running it against a Gateway you choose.

Run these commands from a checkout of the `openclaw/openclaw` repository after
`pnpm install`. A packaged CLI install has no `pnpm` scripts.

## Build and develop the UI

The Gateway serves static files from `dist/control-ui`. Build them with:

```bash
pnpm ui:build
```

Restart the Gateway after you rebuild an installation in place. Open tabs reload
to the new build automatically, unless unsaved work blocks the reload.

To build for a fixed base path:

```bash
OPENCLAW_CONTROL_UI_BASE_PATH=/openclaw/ pnpm ui:build
```

<a id="first-paint" />

`pnpm ui:check-performance` checks JavaScript, CSS, request-count, and language
catalog budgets. CI runs the same check. `pnpm ui:build` does not.

### Run the dev server

To develop against a real Gateway, set its URL when you start Vite:

```bash
OPENCLAW_UI_DEV_GATEWAY_URL=http://127.0.0.1:18789 pnpm ui:dev --host 127.0.0.1 --port 5173
```

Open `http://127.0.0.1:5173` and sign in as usual, including device pairing. Vite
serves the UI with hot reload and proxies Gateway requests.

- The URL can use `http://`, `https://`, `ws://`, or `wss://`, and can include a
  Gateway base path. Do not put credentials in it.
- If the Gateway refuses the origin, add the exact browser origin to
  `gateway.controlUi.allowedOrigins`.
- To use another Gateway, restart Vite with the new URL and reload the page.
- Stopping Vite does not stop the Gateway.

Without the variable, `pnpm ui:dev` starts a standalone dev server. Point the UI
at your Gateway WebSocket URL, for example `ws://127.0.0.1:18789`.

If your filesystem needs polling to detect edits, use
`CHOKIDAR_USEPOLLING=1 pnpm ui:dev`.

### Preview with synthetic data

```bash
pnpm dev:ui:mock -- --port 19321
```

Open the printed URL in a fresh Chromium profile, without existing service
workers or operator credentials. Add `--fixture attachments` for media examples.

External requests, Talk, popups, and external links are disabled, and
unimplemented HTTP API routes return a JSON 404. This preview is not a sandbox for
hostile HTML.

### Measure cold loads

Start an isolated loopback Gateway, then run:

```bash
node --import ./scripts/tsx.mjs scripts/bench-control-ui-cold-load.ts \
  --bundle-dir dist/control-ui --gateway-url http://127.0.0.1:19450 \
  --face chat --first-load --runs 1 --cold-http-cache --untraced \
  --network-latency-ms 35 --download-kbps 10000 --cpu-throttle 4
```

The report covers HTTP timings, the asset waterfall, transfer sizes, and when the
transcript and composer become usable. Assets come from the real Gateway. Chat
data and WebSocket replies are synthetic.

| Flag                         | Effect                                                             |
| ---------------------------- | ------------------------------------------------------------------ |
| `--gateway-url <url>`        | Measure this Gateway. Without it, the script uses Vite preview.    |
| `--boot-route new`           | Measure `/new` instead of `/chat`.                                 |
| `--viewport mobile`          | Use a 390×844 viewport. The desktop default is 1719×1179.          |
| `--color-scheme light\|dark` | Choose the color scheme.                                           |
| `--first-load`               | Skip the warm-up navigation.                                       |
| `--cpu-profile`              | Record CPU profiles. Do not compare these timings with other runs. |

Restart the Gateway before each sample to clear its caches. To compare two builds
on a busy host, alternate at least ten samples of each. See the
[benchmark notes](https://github.com/openclaw/openclaw/blob/main/scripts/bench-control-ui-cold-load.md)
for more options.

## Talk live smoke test

Maintainers can test the browser Talk paths end to end. Replace each placeholder
with a real key:

```bash
OPENAI_API_KEY=<openai-key> GEMINI_API_KEY=<gemini-key> \
  node --import tsx scripts/dev/realtime-talk-live-smoke.ts
```

The run covers OpenAI and Google Live browser sessions and the Gateway relay.
Pass `--openai-audio-cycles 3` to repeat the OpenAI connect, talkback, and close
cycle. The command does not log secrets.

## Debugging/testing: dev server + remote Gateway

The UI can connect to a Gateway on a different host from the one that serves it.

1. Run `pnpm ui:dev`.
2. Open the dev server with a
   [remote Gateway URL](/web/urls#remote-gateway-handoff).
3. Add the dev server's origin on the remote Gateway:

```json5
{
  gateway: {
    controlUi: {
      allowedOrigins: ["http://localhost:5173"],
    },
  },
}
```

<Warning>
Do not use `allowedOrigins: ["*"]` outside tightly controlled local testing. It allows every browser origin. `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true` is also a dangerous mode.
</Warning>

Private same-origin loads from loopback, LAN, `.local`, `.ts.net`, and Tailscale
addresses need no entry. Public deployments must list their full origins. For
remote access setup, see [Remote access](/gateway/remote).
