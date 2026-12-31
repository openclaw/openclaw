---
summary: "Where logs are, service start and restart, and what to check when replies never arrive"
title: "Logging and debugging"
read_when:
  - You need logs or a Gateway service restart
  - The Gateway is up but replies never arrive
---

## Logging and debugging

<AccordionGroup>
  <Accordion title="Where are logs?">
    The quickest way to read them:

    ```bash
    openclaw logs --follow
    ```

    The files are in `~/.openclaw/logs/`, named `openclaw-YYYY-MM-DD.log`. If the Gateway fails before it can write there, check the service log:

    - macOS: `~/Library/Logs/openclaw/gateway.log` (profiles use `gateway-<profile>.log`).
    - Linux: `journalctl --user -u openclaw-gateway[-<profile>].service -n 200 --no-pager`.
    - Windows: `schtasks /Query /TN "OpenClaw Gateway (<profile>)" /V /FO LIST`.

    See [Logging](/gateway/logging) to change the location or level.

  </Accordion>

  <Accordion title="How do I start/stop/restart the Gateway service?">
    ```bash
    openclaw gateway status
    openclaw gateway restart
    ```

    `openclaw gateway restart` also restarts a Gateway you run by hand in another terminal. Repeat the `--profile` option and any `OPENCLAW_` environment variables you started it with. If you started it with `openclaw --dev gateway`, run `openclaw --dev gateway restart`. `openclaw gateway --force` does not replace a running Gateway that uses the same state directory. It stops other programs on the port. In an interactive terminal, that includes a Gateway with a different state directory. See [Gateway](/gateway).

  </Accordion>

  <Accordion title="I closed my terminal on Windows - how do I restart OpenClaw?">
    It depends on how you installed it:

    - **Windows Hub:** open **OpenClaw Companion** from the Start menu or tray, then use **Gateway Setup** or the Connections tab.
    - **WSL2:** run `wsl`, then `openclaw gateway restart`.
    - **Native Windows:** run `openclaw gateway restart` in PowerShell.

    If you never installed the service, run `openclaw gateway run` instead. See [Windows](/platforms/windows).

  </Accordion>

  <Accordion title="The Gateway is up but replies never arrive. What should I check?">
    Run:

    ```bash
    openclaw status
    openclaw models status
    openclaw channels status
    openclaw logs --follow
    ```

    Common causes are missing model auth on the **Gateway host**, or a pairing or allowlist rule that blocks the sender. If the Gateway is remote, check that the tunnel or Tailscale connection is up.

    See [Troubleshooting](/gateway/troubleshooting#no-replies).

  </Accordion>

  <Accordion title='"Disconnected from gateway: no reason" - what now?'>
    The UI lost its connection. Check that the Gateway runs (`openclaw gateway status`) and that the UI has the right token (`openclaw dashboard`). If it is remote, check the tunnel or Tailscale. Then look at `openclaw logs --follow`.

  </Accordion>

  <Accordion title="Telegram setMyCommands fails. What should I check?">
    ```bash
    openclaw channels status
    openclaw channels logs --channel telegram
    ```

    - `BOT_COMMANDS_TOO_MUCH`: the menu has too many entries, so some may be missing. Remove plugin, skill, or custom commands, or turn off `channels.telegram.commands.native`.
    - `TypeError: fetch failed` or `Network request for 'setMyCommands' failed!`: check that the Gateway host can reach `api.telegram.org` over HTTPS.

    See [Telegram](/channels/telegram).

  </Accordion>

  <Accordion title="TUI shows no output. What should I check?">
    ```bash
    openclaw status
    openclaw models status
    openclaw logs --follow
    ```

    In the TUI, `/status` shows the current state. To also send replies to a chat channel, use `/deliver on`. See [TUI](/web/tui).

  </Accordion>

  <Accordion title="How do I completely stop then start the Gateway?">
    If you installed the service:

    ```bash
    openclaw gateway stop
    openclaw gateway start
    ```

    In the foreground, press Ctrl-C, then run `openclaw gateway run`.

  </Accordion>

  <Accordion title="ELI5: openclaw gateway restart vs openclaw gateway">
    `openclaw gateway restart` restarts the **background service**. `openclaw gateway` runs the Gateway **in this terminal** until you stop it.
  </Accordion>

  <Accordion title="Fastest way to get more details when something fails">
    Run `openclaw gateway --verbose` and watch that terminal while you reproduce the problem.

    To see debug entries in the log file and in `openclaw logs`, set [`logging.level`](/gateway/logging#configuration) to `debug` and try again.

  </Accordion>
</AccordionGroup>
