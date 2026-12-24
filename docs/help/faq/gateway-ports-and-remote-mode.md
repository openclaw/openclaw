---
summary: "Gateway ports, remote-mode clients, bind addresses, and running more than one Gateway"
title: "Gateway ports, already running, and remote mode"
read_when:
  - The Gateway will not bind or reports it is already running
  - You are connecting a client to a Gateway elsewhere
---

## Gateway: ports, "already running", and remote mode

<AccordionGroup>
  <Accordion title="What port does the Gateway use?">
    One port serves both WebSocket and HTTP, including the Control UI. It is chosen in this order:

    ```text
    --port > OPENCLAW_GATEWAY_PORT > gateway.port > named-profile default > 18789
    ```

    The `dev` profile defaults to `19001`. Other named profiles get a port derived from their name. With `--profile dev`, `19001` also wins over `gateway.port`.

  </Accordion>

  <a id="why-does-openclaw-gateway-status-say-runtime-running-but-connectivity-probe-failed" />

  <Accordion title='Why does openclaw gateway status report a running process but a failed connection?'>
    The service is running, but the CLI could not connect to it. In `openclaw gateway status`, compare the connection URL with `Listening:`. If nothing is listening, `Last gateway error:` shows why.
  </Accordion>

  <Accordion title='Why does openclaw gateway status show "Config (cli)" and "Config (service)" different?'>
    The CLI and the service use different config files, often because of a different `--profile` or `OPENCLAW_STATE_DIR`. Run this with the profile and environment you want the service to use:

    ```bash
    openclaw gateway install --force
    ```

  </Accordion>

  <Accordion title='What does "another gateway instance is already listening" mean?'>
    Another Gateway or program already uses the port. Stop it, or run `openclaw gateway --port <port>`. `--port` applies to that run only: `openclaw health`, `openclaw status`, `openclaw doctor`, and the dashboard link keep using the saved `gateway.port`. To move the Gateway for good, use the same profile for configuration, launch, and checks, run `openclaw config set gateway.port <port>`, then start it again. A shell `OPENCLAW_GATEWAY_PORT` override still wins over the saved value, so update or clear it too.

  </Accordion>

  <Accordion title="How do I run OpenClaw in remote mode (client connects to a Gateway elsewhere)?">
    Set the remote URL and its token or password:

    ```json5
    {
      gateway: {
        mode: "remote",
        remote: {
          url: "ws://gateway.tailnet:18789",
          token: "your-token", // or password
        },
      },
    }
    ```

    `openclaw gateway` does not start a Gateway in this mode. These credentials are for this client only; they do not protect a local Gateway.

  </Accordion>

  <Accordion title='The Control UI says "unauthorized" (or keeps reconnecting). What now?'>
    The UI does not have the credentials that the Gateway expects.

    - Run `openclaw dashboard`. It opens the UI and prints its URL.
    - No token yet: run `openclaw doctor --generate-gateway-token`.
    - Token or password: paste `gateway.auth.token` or `gateway.auth.password` in the Control UI settings. The browser tab forgets it when closed.
    - Remote: run `ssh -N -L 18789:127.0.0.1:18789 user@host`, then open `http://127.0.0.1:18789/`.
    - Tailscale Serve: check that `gateway.auth.allowTailscale` is on, and open the Serve URL, not a tailnet IP.
    - Trusted proxy: open the proxy URL. A proxy on the same host also needs `gateway.auth.trustedProxy.allowLoopback = true`.
    - Still a mismatch: rotate the device token. You can rotate only your own device unless you have `operator.admin`:
      ```bash
      openclaw devices list
      openclaw devices rotate --device <id> --role operator
      ```

    See [Dashboard](/web/dashboard) and [Troubleshooting](/gateway/troubleshooting).

  </Accordion>

  <Accordion title="I set gateway.bind tailnet but it listens only on loopback">
    The Gateway found no Tailscale address on this machine, so it stays on loopback. Start Tailscale and restart the Gateway, or set `gateway.bind` to `"loopback"` or `"lan"`.

    With `"tailnet"`, the Gateway also listens on `127.0.0.1`.

  </Accordion>

  <Accordion title="Can I run multiple Gateways on the same host?">
    You rarely need to: one Gateway can run many channels and agents. Use several only for a rescue bot or strict isolation.

    Give each one its own profile with `openclaw --profile <name> gateway install`, its own workspace, and its own `gateway.port`. Keep the ports at least 120 apart. See [Multiple gateways](/gateway/multiple-gateways).

  </Accordion>

  <Accordion title='What does "invalid handshake" / code 1008 mean?'>
    A client connected to the Gateway WebSocket but did not start with a valid `connect` message. Usually the URL or port is wrong, or a proxy changed the request.

    Use `ws://<host>:18789`, or `wss://...` behind HTTPS, and include the token or password:

    ```bash
    openclaw tui --url ws://<host>:18789 --token <token>
    ```

    See [Gateway protocol](/gateway/protocol).

  </Accordion>
</AccordionGroup>
