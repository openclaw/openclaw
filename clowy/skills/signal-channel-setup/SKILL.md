---
name: signal-channel-setup
description: When configuring OpenClaw Signal on Linux, install a compatible signal-cli, link/register the bot device, and verify the channel.
---

# Signal channel setup

1. Read ~/.npm-global/lib/node_modules/openclaw/docs/channels/signal.md and the plugin reference before changing configuration. Use a dedicated Signal number for the bot because linking a personal primary account can suppress its own messages. Do not promise self-chat pairing: a Signal account cannot generate a usable inbound DM to itself, so keep a second Signal number available for the first message and pairing approval.

2. Inspect the managed native binary and VM CPU flags before choosing a transport. On Proxmox, recheck `lscpu` after changing the VM CPU type; if the VM exposes the native binary’s required flags, use the native build and verify the Gateway log, while falling back to JVM only when the native `--version` reports `CPU ISA level is lower than required`.

3. For JVM signal-cli 0.14.9, use Java 25, not the system Java 21. Set the user service environment before restarting the Gateway: `systemctl --user set-environment JAVA_HOME="$HOME/.openclaw/tools/jdk-25"`. Verify both `JAVA_HOME="$HOME/.openclaw/tools/jdk-25" "$HOME/.openclaw/tools/signal-cli-jvm/0.14.9/bin/signal-cli" --version` and the Gateway log after restart; a manual shell test alone does not prove the service uses Java 25.

4. Set `channels.signal.transport.cliPath` to the selected native or JVM path, restart the Gateway, and verify `openclaw channels status --probe --channel signal` before creating any QR link.

5. If logs say `User +... is not registered`, run the selected CLI's `link -n OpenClaw` in a persistent PTY/background process with at least 120 seconds remaining. Capture the URI privately, render it with the installed qrcode module to `/tmp/openclaw-signal-link.png`, and deliver only through a private authenticated surface. Do not let the command timeout while the user is scanning.

6. After the user scans the QR in Signal under Settings → Linked devices, wait for the link process log to report that linking completed before changing the Gateway, because a QR scan alone is not proof. Treat `openclaw channels status --probe --channel signal` plus an active managed signal-cli process as the operational verification; do not run a concurrent `signal-cli listAccounts` against the locked daemon configuration, and do not use undocumented local HTTP endpoints as an account check.

7. If a Gateway restart remains in `deactivating`/`stop-sigterm` after the link completes, inspect `systemctl --user status openclaw-gateway.service` and recent logs first; terminate only the stuck Gateway process when the controlled drain cannot finish, then let systemd restart it and re-run the Signal probe. Preserve the Signal configuration and do not create a second link while the existing daemon is running.

8. Keep `dmPolicy: pairing` until the first DM. Tell the user to open Signal on a different account/phone, start a chat with the linked OpenClaw Signal number, and send a normal message; approve the resulting request with `openclaw pairing approve signal <CODE>`, then restrict `allowFrom` to the sender number/UUID. Do not instruct the user to message the linked OpenClaw number from that same number, because Signal self-chat cannot create an inbound DM.

9. For an outbound Signal test, require the recipient's actual E.164 number or UUID and verify the account is not the sender account before calling the message tool; report the missing recipient instead of sending to the bot's own number.

10. Never store or echo phone verification codes, Signal secrets, or link URIs in chat.
