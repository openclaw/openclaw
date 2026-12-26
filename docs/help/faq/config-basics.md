---
summary: "Config format and location, restarts, web search, config.apply recovery, and browser control"
title: "Config basics"
read_when:
  - You are editing the config for the first time
  - You need web search, browser control, or config recovery
---

## Config basics

<AccordionGroup>
  <Accordion title="What format is the config? Where is it?">
    An optional **JSON5** file at `~/.openclaw/openclaw.json`, or at `$OPENCLAW_CONFIG_PATH` if set. Without it, OpenClaw uses its defaults, including the workspace `~/.openclaw/workspace`.
  </Accordion>

  <Accordion title='I set gateway.bind: "lan" (or "tailnet") and now nothing listens / the UI says unauthorized'>
    The Gateway refuses to listen beyond loopback **without authentication**. Set a token or password, or use `gateway.auth.mode: "trusted-proxy"` behind an identity-aware proxy:

    ```json5
    {
      gateway: {
        bind: "lan",
        auth: {
          mode: "token",
          token: "replace-me",
        },
      },
    }
    ```

    - Open the Control UI and paste the same token in its settings. Do not put it in a URL.
    - For a password, set `gateway.auth.mode: "password"` and `gateway.auth.password` (or `OPENCLAW_GATEWAY_PASSWORD`).
    - `gateway.remote.token` and `gateway.remote.password` do **not** protect the local Gateway. They are for clients.
    - A trusted proxy on the same host also needs `gateway.auth.trustedProxy.allowLoopback = true` and a loopback entry in `gateway.trustedProxies`.

  </Accordion>

  <Accordion title="Why do I need a token on localhost now?">
    Gateway authentication is on by default, so that other local processes cannot use the Gateway. If you set no token or password, the Gateway creates a temporary token at each start. Same-account CLI commands such as `openclaw health` can use device pairing. With a startup-generated token, `openclaw logs` still needs a configured token or password. See [Logs when credentials are missing](/cli/logs#when-credentials-are-missing). Other clients need a token, password, or approved pairing.

    For a permanent token, run `openclaw doctor --generate-gateway-token`, or set `gateway.auth.token` or `OPENCLAW_GATEWAY_TOKEN`. To turn authentication off on loopback, set `gateway.auth.mode: "none"`.

  </Accordion>

  <Accordion title="Do I have to restart after changing config?">
    Usually not. The Gateway applies most changes live and restarts itself when a change needs it, such as a new port. Set `gateway.reload.mode: "off"` to stop this. See [Config hot reload](/gateway/configuration/hot-reload).
  </Accordion>

  <Accordion title="How do I enable web search (and web fetch)?">
    `web_fetch` works without setup. For `web_search`, run `openclaw configure --section web` and pick a provider. DuckDuckGo, Parallel Search (Free), and a self-hosted SearXNG need no API key. Most others do. For example, to set up Brave by hand, [install its plugin](/tools/brave-search#install-plugin), then add this config:

    ```json5
    {
      plugins: {
        entries: {
          brave: { config: { webSearch: { apiKey: "BRAVE_API_KEY_HERE" } } },
        },
      },
      tools: { web: { search: { enabled: true, provider: "brave" } } },
    }
    ```

    If you use a tool allowlist, add `web_search` and `web_fetch`, or `group:web`. If the Gateway runs as a service, put key variables in `~/.openclaw/.env`.

    See [Web tools](/tools/web) for all providers and their environment variables.

  </Accordion>

  <Accordion title="config.apply wiped my config. How do I recover and avoid this?">
    `config.apply` replaces the **entire config**, so a partial object removes everything else. OpenClaw rejects many destructive writes and keeps backups next to the config file.

    Recover:

    1. Check `openclaw logs --follow` for `Invalid config at`, `Config write rejected:`, or `config reload skipped (invalid config)`. If it reports missing credentials, read the foreground Gateway's console or its log file instead. See [Logs when credentials are missing](/cli/logs#when-credentials-are-missing).
    2. Look for `openclaw.json.last-good` and the newest `openclaw.json.bak`, `openclaw.json.clobbered.*`, or `openclaw.json.rejected.*` beside the config.
    3. If one has the settings you want, save a copy of the current file, then copy the backup over it. Run `openclaw config validate` to check the result. `openclaw doctor --fix` restores a copy by itself only when `gateway.mode` is missing or the file has invalid values it cannot repair. It saves the replaced file as `.clobbered.*`.
    4. Put back missing settings with `openclaw config set`.

    To avoid it, use `openclaw config set`, `openclaw configure`, or the `config.patch` RPC method. See [Gateway rejected invalid config](/gateway/troubleshooting#gateway-rejected-invalid-config).

  </Accordion>

  <Accordion title="How do I run a central Gateway with specialized workers across devices?">
    Run **one Gateway** on an always-on machine and pair your other devices as **nodes**. The Gateway handles channels and sessions; nodes add local tools such as the camera or command execution. Use separate **agents** for different roles, and **sub-agents** for background work.

    See [Nodes](/nodes), [Multi-Agent Routing](/concepts/multi-agent), and [Sub-agents](/tools/subagents).

  </Accordion>

  <Accordion title="Can the OpenClaw browser run headless?">
    Yes:

    ```json5
    {
      browser: { headless: true },
      agents: {
        defaults: {
          sandbox: { browser: { headless: true } },
        },
      },
    }
    ```

    The default is `false`. Some sites, such as X/Twitter, block headless browsers more often. See [Browser](/tools/browser).

  </Accordion>

  <Accordion title="How do I use Brave for browser control?">
    Set `browser.executablePath` to your Brave binary (or any Chromium-based browser) and restart the Gateway. See [Browser](/tools/browser/chromium-browsers#use-brave-or-another-chromium-based-browser).
  </Accordion>
</AccordionGroup>
