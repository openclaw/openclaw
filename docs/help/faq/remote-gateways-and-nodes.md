---
summary: "Command propagation, Tailscale setups, multi-device nodes, and applying config remotely"
title: "Remote gateways and nodes"
read_when:
  - You run the Gateway on a VPS or another machine
  - You are adding a node or wiring Tailscale
---

## Remote gateways and nodes

<AccordionGroup>
  <Accordion title="How do commands propagate between Telegram, the gateway, and nodes?">
    Your message goes to the **Gateway**, which runs the agent. The agent calls a node only when it needs a tool there. Nodes never see your chat messages.

  </Accordion>

  <Accordion title="How can my agent access my computer if the Gateway is hosted remotely?">
    Pair your computer as a **node**. The agent can then use its screen, camera, and shell.

    1. Put the Gateway host and your computer on the same tailnet, or set up an SSH tunnel.
    2. On a Mac, open the macOS app and connect in **Remote over SSH** mode. On other systems, run a [node host](/nodes/node-host).
    3. Approve the node on the Gateway:
       ```bash
       openclaw devices list
       openclaw devices approve <requestId>
       ```

    A paired Mac allows `system.run`, so pair only devices you trust. See [Nodes](/nodes) and [Security](/gateway/security).

  </Accordion>

  <Accordion title="Tailscale is connected but I get no replies. What now?">
    Check the basics:

    ```bash
    openclaw gateway status
    openclaw status
    openclaw channels status
    ```

    If you use Tailscale Serve, check `gateway.auth.allowTailscale`. If you use an SSH tunnel, check that it is up and uses the right port. Then check that your DM or group allowlist includes your account. See [Tailscale](/gateway/tailscale).

  </Accordion>

  <Accordion title="Can two OpenClaw instances talk to each other (local + VPS)?">
    Yes. The simplest way is a chat channel that both bots can use: bot A messages bot B, and bot B replies.

    You can also run a script that calls one Gateway and delivers to a chat where the other bot listens:

    ```bash
    openclaw agent --message "Hello from local bot" --deliver --channel telegram --reply-to <chat-id>
    ```

    Stop the bots from replying to each other forever, for example by requiring a mention. See [Agent CLI](/cli/agent).

  </Accordion>

  <Accordion title="Do I need separate VPSes for multiple agents?">
    No. One Gateway can run many agents, each with its own workspace, model, and routing. Use separate servers only for strict isolation.
  </Accordion>

  <Accordion title="Is there a benefit to using a node on my personal laptop instead of SSH from a VPS?">
    Yes:

    - **No SSH access to your laptop is needed.** The node connects out to the Gateway.
    - **You control commands.** `system.run` follows the allowlist and approvals on the laptop.
    - **More tools.** Nodes also offer camera and screen, and can run a local browser.

    SSH is fine for occasional shell access. See [Nodes](/nodes).

  </Accordion>

  <Accordion title="Do nodes run a gateway service?">
    No. A node only connects to a Gateway. See [Node host CLI](/cli/node).

  </Accordion>

  <Accordion title="Is there an API / RPC way to apply config?">
    Yes:

    - `config.schema.lookup`: read the schema of one setting.
    - `config.get`: read the current config and its hash.
    - `config.patch`: change part of the config. Use this for most edits.
    - `config.apply`: replace the **whole** config.

    The agent's own `gateway` tool cannot change `tools.exec.ask` or `tools.exec.security`.

  </Accordion>

  <Accordion title="Minimal sane config for a first install">
    ```json5
    {
      gateway: { mode: "local" },
      agents: { defaults: { workspace: "~/.openclaw/workspace" } },
      channels: { whatsapp: { allowFrom: ["+15555550123"] } },
    }
    ```

    This sets the workspace and limits who can use the bot.

  </Accordion>

  <Accordion title="How do I set up Tailscale on a VPS and connect from my Mac?">
    1. **Install + login on the VPS**:
       ```bash
       curl -fsSL https://tailscale.com/install.sh | sh
       sudo tailscale up
       ```
    2. **Install + login on your Mac** using the Tailscale app, same tailnet.
    3. **Enable MagicDNS** in the Tailscale admin console so the VPS has a stable name.
    4. **Use the tailnet name**: `ssh user@your-vps.tailnet-xxxx.ts.net`.

    To open the Control UI over HTTPS without SSH, run this on the VPS:

    ```bash
    openclaw gateway --tailscale serve
    ```

    The Gateway itself stays on loopback. See [Tailscale](/gateway/tailscale).

  </Accordion>

  <Accordion title="How do I connect a Mac node to a remote Gateway (Tailscale Serve)?">
    1. Make sure the VPS and Mac are on the same tailnet.
    2. Open the macOS app in Remote mode. The SSH target can be the tailnet hostname.
    3. Approve the node:
       ```bash
       openclaw devices list
       openclaw devices approve <requestId>
       ```

    See [macOS remote mode](/platforms/mac/remote).

  </Accordion>

  <Accordion title="Should I install on a second laptop or just add a node?">
    Add a **node** if you only need the laptop's screen, camera, or shell. Install a second Gateway only for strict isolation or a separate bot. See [Nodes](/nodes) and [Multiple gateways](/gateway/multiple-gateways).

  </Accordion>
</AccordionGroup>
