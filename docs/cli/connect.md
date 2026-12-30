---
summary: "Connect a device to an OpenClaw Gateway with one pasted command"
read_when:
  - Pairing a new headless node with a Gateway
  - Installing a node host from a join URL or setup code
title: "Connect"
---

# `openclaw connect`

Connect this machine to a Gateway as a headless node. After the first connection, the machine stays paired and runs the same way as [`openclaw node run`](/cli/node).

## Create a join command

On the Gateway's computer, use an admin account:

```bash
openclaw devices join-code
```

It prints a join URL and a command to paste on the new machine:

```bash
npx -y openclaw@<gateway-version> connect https://gateway.example/j/<shortcode> --service --session-host
```

If OpenClaw is already installed there, run `openclaw connect <join-url> --service --session-host`. Use the same version as the Gateway.

The join URL works once and expires after about 10 minutes. Treat it as a secret.

<Warning>
A machine that hosts sessions runs whole agent sessions. Allow this only on a machine you trust as part of your Gateway. For a service that only runs commands, leave out `--session-host`; a saved `nodeHost.workerRuns.enabled: true` stays on. Without `--service`, the machine hosts sessions by default. To turn hosting off, see [Session hosting](/nodes/session-hosting#host-openclaw-sessions).
</Warning>

## Options

| Option                  | Purpose                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--service`             | Pair, then install the node as a user service.                                                                      |
| `--session-host`        | Allow this machine to run agent sessions. With `--service`, this is saved as `nodeHost.workerRuns.enabled`.         |
| `--display-name <name>` | Node name.                                                                                                          |
| `--commands <ids>`      | Offer only these node commands, separated by commas. Repeatable. Saved for later starts. Turns off session hosting. |
| `--all-commands`        | Offer all commands and forget a saved `--commands` list. Not with `--commands`.                                     |
| `--target-file <path>`  | Read the target from a file of up to 64 KiB, then delete the file.                                                  |
| `--discovery-url <url>` | Discovery address, for OpenClaw ID invitations only.                                                                |
| `--ephemeral`           | For cloud providers only. See [Cloud nodes](#environment-managed-cloud-nodes).                                      |

`openclaw connect <target>` accepts:

- an `https://<gateway>/j/<shortcode>` join URL. Plain HTTP works only for loopback addresses.
- an `oc-pair://<setup-code>` URL or the setup code alone. It can include the certificate fingerprint of a self-signed Gateway.
- an `openclaw-node://` [OpenClaw ID invitation](#openclaw-id-invitations).

## Connect in the foreground

Without `--service`, the node runs until you stop it:

```bash
npx openclaw connect https://gateway.example/j/<shortcode> --display-name "Build Node"
```

This node also hosts agent sessions unless you [turned that off](/nodes/session-hosting#host-openclaw-sessions). `--session-host` turns it on for this run only.

### Offer only some commands

For example, for a [Session Share](/plugins/session-share) node:

```bash
openclaw connect <join-url> \
  --commands openclaw.sessions.list.v1,openclaw.sessions.read.v1
```

A command list also turns off computer use, skills, plugin tools, and MCP servers. To offer everything again, run `openclaw node run --all-commands`, or `openclaw node install --force --all-commands` for a service.

## Install as a service

```bash
npx openclaw connect https://gateway.example/j/<shortcode> --service
```

The node pairs first and is then installed as a user service. Check it with [`openclaw node status`](/cli/node#service-background).

With `npx`, OpenClaw is installed under the node's state directory. To update it later, run this on the node machine with the same profile and state directory:

```bash
npx -y openclaw@latest node install --force
```

You can use `openclaw@beta` or an exact version instead. The same command repairs missing files.

The service uses its saved pairing, not Gateway credentials from the environment. To use those instead, see [node-host authentication](/cli/node#gateway-auth-for-node-host).

## Reconnect a paired node

If the node stopped, do not use the old join URL again. Start the node with its saved pairing:

```bash
openclaw node run
```

If session hosting is turned off on this machine and you used `--session-host` for one run, add it again: `openclaw node run --session-host`.

`openclaw connect` without a target prints the right command for this machine. If the pairing no longer works, create a new join URL.

## OpenClaw ID invitations

If you have an `openclaw-node://` link from the Gateway owner's browser:

```bash
openclaw connect "openclaw-node://join#<invitation>" --display-name "Build Node"
```

1. Run the command with the full, quoted link. Treat the link as a secret.
2. Compare the **entire code** in the terminal and the owner's browser. If they differ, deny the request.
3. The owner reviews the commands and clicks **Approve**.

You need no account or Gateway token. Add `--service` to install a service. `--ephemeral` and `--session-host` do not work with these links. This is the same as [`openclaw node join`](/cli/node#join-with-openclaw-id).

Except on Windows, the machine hosts agent sessions by default, also with `--service`. For a node that only runs commands, turn hosting off before you connect:

```bash
openclaw config set nodeHost.workerRuns.enabled false
```

If the command asks for `--discovery-url`, use the Discovery address from the Gateway owner. Do not use the Gateway's hostname. It must be an HTTPS address without a path.

The node keeps its private key in `$OPENCLAW_STATE_DIR/node-openclaw-id/endpoint.key`. If the key is lost or remote access is reset, ask for a new invitation. To reconnect, use `openclaw node run`.

## Environment-managed cloud nodes

Cloud providers use `--ephemeral` for machines that they create and delete:

```bash
npx openclaw connect <setup-code> --ephemeral
```

The machine runs agent sessions, and its node is removed together with the cloud environment. Do not use this for a personal device. It cannot be combined with `--service` or `--session-host`.

## Revocation behavior

An expired join URL does not disconnect nodes that already used it. To revoke a machine, remove its device with [`openclaw devices remove <deviceId>`](/cli/devices#openclaw-devices-remove-%3Cdeviceid%3E).

## Troubleshooting

- **The join URL is missing or expired:** it was used or is too old. If this machine used it, [reconnect](#reconnect-a-paired-node). Otherwise create a new one with `openclaw devices join-code`.
- **The certificate is not trusted:** use the `oc-pair://` URL or setup code, which includes the certificate fingerprint.
- **No requested command is available:** check the IDs in `--commands`.
- **Other startup errors:** add `--debug` or set `OPENCLAW_DEBUG=1`.

## Related

- [Node](/cli/node)
- [Devices](/cli/devices)
- [Session hosting](/nodes/session-hosting)
