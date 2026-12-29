---
summary: "Install the iMessage plugin, set up imsg on the Messages Mac, and grant macOS permissions"
read_when:
  - Setting up the iMessage channel for the first time
  - Running the Gateway against a remote Messages Mac
  - Granting Full Disk Access and Automation
title: "iMessage setup"
sidebarTitle: "Setup"
---

## Install the plugin

Install the official iMessage plugin on the Gateway host:

```bash
openclaw plugins install @openclaw/imessage
```

Check the [application result](/plugins/manage-plugins#apply-changes-and-inspect) before continuing.

## Quick setup

<Tabs>
  <Tab title="Local Mac (fast path)">
    <Steps>
      <Step title="Install and verify imsg">

```bash
brew install steipete/tap/imsg
brew update && brew upgrade imsg
imsg rpc --help
imsg launch
openclaw channels status --probe
```

        `imsg launch` is needed only for the [private API actions](/channels/imessage/private-api). The local setup wizard can also install or update `imsg` through Homebrew for you.

      </Step>

      <Step title="Configure OpenClaw">

```json5
{
  channels: {
    imessage: {
      enabled: true,
      cliPath: "/usr/local/bin/imsg",
      dbPath: "/Users/user/Library/Messages/chat.db",
    },
  },
}
```

      </Step>

      <Step title="Start gateway">

```bash
openclaw gateway
```

      </Step>

      <Step title="Approve first DM pairing (default dmPolicy)">

```bash
openclaw pairing list imessage
openclaw pairing approve imessage <CODE>
```

        Pairing requests expire after 1 hour.
      </Step>
    </Steps>

  </Tab>

  <Tab title="Remote Mac over SSH">
    Use this only when the Gateway cannot run on the signed-in Messages Mac. Install and update `imsg` on that Mac, not on the Gateway host:

```bash
ssh messages-mac 'brew install steipete/tap/imsg && brew update && brew upgrade imsg'
```

    On the **Gateway host**, create a wrapper script:

```bash
#!/usr/bin/env bash
exec ssh -T messages-mac imsg "$@"
```

    Point `cliPath` at the wrapper's absolute path:

```json5
{
  channels: {
    imessage: {
      enabled: true,
      cliPath: "/home/openclaw/.openclaw/scripts/imsg-ssh",
      remoteHost: "user@messages-mac", // Mac that runs Messages.app and imsg
      // This path is interpreted on the Messages Mac, not on the Gateway host.
      dbPath: "/Users/user/Library/Messages/chat.db",
      includeAttachments: true,
      // Optional: extra allowed attachment roots (merged with the default
      // /Users/*/Library/Messages/Attachments).
      attachmentRoots: ["/Users/*/Library/Messages/Attachments"],
      remoteAttachmentRoots: ["/Users/*/Library/Messages/Attachments"],
    },
  },
}
```

    - `remoteHost` is the Messages Mac as `host` or `user@host`, without spaces or SSH options. OpenClaw copies attachments through it. It is detected automatically only for the simple wrapper above.
    - The Mac's host key must already be in `~/.ssh/known_hosts` on the Gateway host.
    - Attachments must be inside `attachmentRoots` or `remoteAttachmentRoots`.

<Warning>
The wrapper must pass stdin and stdout through immediately and unchanged, and keep stderr separate. If it buffers, you see `imsg rpc timeout (chats.list)` or repeated channel restarts. Do not pipe the output through another command such as `grep`; if you must, run every stage with `stdbuf -oL -eL`.
</Warning>

  </Tab>
</Tabs>

## Requirements and permissions (macOS)

- Messages must be signed in on the Mac running `imsg`.
- Full Disk Access is required for the process context running OpenClaw/`imsg` (Messages DB access).
- Automation permission is required to send messages through Messages.app.
- For advanced actions (react / edit / unsend / threaded reply / effects / polls / group ops), System Integrity Protection must be disabled — see [Enabling the imsg private API](/channels/imessage/private-api#enabling-the-imsg-private-api). Basic text and media send/receive work without it.

<Tip>
Permissions are granted per process context. If the gateway runs headless (LaunchAgent/SSH), run a one-time interactive command in that same context to trigger prompts:

```bash
imsg chats --limit 1
# or
imsg send <handle> "test"
```

</Tip>

<Accordion title="SSH wrapper sends fail with AppleEvents -1743">
  Over SSH, reading and `channels status --probe` can work while sends fail:

```text
Not authorized to send Apple events to Messages. (-1743)
```

macOS assigns the Automation permission to the SSH server (`/usr/libexec/sshd-keygen-wrapper`), and System Settings may offer no switch for it. Repeating `tccutil reset AppleEvents` does not help. Do one of these instead:

- Run the Gateway, or at least the `imsg` bridge, in the logged-in Messages user's local session.
- Start the Gateway with a LaunchAgent for that user after granting Full Disk Access and Automation from the same session.
- If you keep SSH, confirm that `imsg send` succeeds through the wrapper before you enable the channel.

</Accordion>
