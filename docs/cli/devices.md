---
summary: "CLI reference for `openclaw devices` (device pairing + token rotation/revocation)"
read_when:
  - You are approving device pairing requests
  - You need to rotate or revoke device tokens
title: "Devices"
---

# `openclaw devices`

Approve devices that want to connect to the Gateway, and manage their access.

## Common options

| Flag                    | Description                                                    |
| ----------------------- | -------------------------------------------------------------- |
| `--url <url>`           | Gateway WebSocket URL. Default: `gateway.remote.url` when set. |
| `--token <token>`       | Gateway token.                                                 |
| `--password <password>` | Gateway password.                                              |
| `--timeout <ms>`        | Request timeout.                                               |
| `--json`                | JSON output.                                                   |

<Warning>
With `--url`, the CLI does not use saved or environment credentials. Pass `--token` or `--password` too.
</Warning>

## Permissions

These commands need `operator.pairing`. You need `operator.admin` to:

- approve a `node` or another role that is not `operator`
- change or remove a device other than your own
- approve or revoke operator access with more scopes than you have

See [Operator scopes](/gateway/operator-scopes).

## Commands

### `openclaw devices list`

Show pending requests and paired devices.

```bash
openclaw devices list
openclaw devices list --json
```

If a paired device asks for more access, the list shows both the requested and the approved access. The device keeps its current access until you decide.

A CLI connected with its own device token sees other devices here and in `openclaw devices approve --latest` only when its connection has `operator.admin`: the device already holds it, or an [identity scope grant](/gateway/operator-scopes#identity-scope-grants) adds it. If the administrator read fails, `devices list` prints the entries it has, exits `0` and writes a warning to stderr; `--json` output has no field for it.

Browsers marked `(OpenClaw ID)` (`managedBy: "openclaw-id"` in JSON) sign in through [OpenClaw ID](/concepts/experimental-features#openclaw-id-remote-access). Manage them on the **Access** page. `remove` and `revoke` refuse them, and `clear` keeps them.

### `openclaw devices approve [requestId] [--latest]`

Approve a request by its exact ID. Without an ID, or with `--latest`, the command only shows the newest request and exits `1`. If the administrator read fails, the CLI selects no request. To approve one you already know, rerun the command with its ID.

If the URL you passed with `--url` contains credentials, the printed approve command shows `<original-gateway-url>` in its place: replace it with your URL. In `--json` output, `requiresAuthFlags.url` is then `true`.

```bash
openclaw devices approve --latest
openclaw devices approve <requestId>
```

Compare the requested role and scopes first, and approve only devices that you recognize. If a device asks again with other details, the request gets a new ID. Run `openclaw devices list` right before you approve.

New nodes can also be approved automatically:

| Setting                                  | Default | Effect                                                         |
| ---------------------------------------- | ------- | -------------------------------------------------------------- |
| `gateway.nodes.pairing.sshVerify`        | on      | Approve a new node when the Gateway verifies its key over SSH. |
| `gateway.nodes.pairing.autoApproveCidrs` | off     | Approve new nodes from these addresses.                        |

For manual approval only, set `sshVerify: false` and leave `autoApproveCidrs` unset. Neither applies to operators, browsers, or requests for more access.

### `openclaw devices reject <requestId>`

Decline a request. This does not ban the device; it can ask again.

```bash
openclaw devices reject <requestId>
```

### `openclaw devices join-code`

Create a one-time link that connects a new node, with a command to paste on that machine. You need administrator access.

```bash
openclaw devices join-code
openclaw devices join-code --json
```

Treat the link as a secret. The command includes `--session-host`, which lets the machine run whole agent sessions; leave it out on machines that should only run commands. See [Connect](/cli/connect). For Android and iOS, use [`openclaw qr`](/cli/qr) instead.

JSON output has `joinUrl`, `command`, `serviceCommand` (without session hosting), `installedCommand` (for a machine that already has OpenClaw), and an optional `versionNote`.

The new machine must be able to reach the link, over HTTPS unless it is a loopback address. If the Gateway has no such address, the command refuses to create a link. Set one of these:

- `plugins.entries.device-pair.config.publicUrl`: always used first. It can include a path.
- `gateway.publicOrigin`: the HTTPS address of your proxy, without a path. Also add the proxy to `gateway.trustedProxies`. Used when the Gateway finds no other address.

On a local network without TLS, use a setup code instead. See [Gateway deployments that cannot host nodes](/nodes/node-host#gateway-deployments-that-cannot-host-nodes).

### `openclaw devices remove <deviceId>`

Remove a paired device.

When removing this installation's own device from its default local Gateway,
the CLI also forgets its cached operator token so later local commands do not
retry the removed credential. Other cached roles and remote Gateway credentials
are preserved. The same cleanup applies to `devices clear --yes`.

```bash
openclaw devices remove <deviceId>
openclaw devices remove <deviceId> --json
```

### `openclaw devices rename --device <id> --name <label>`

Give a device your own label, up to 64 characters. It stays when the device pairs again.

```bash
openclaw devices rename --device <deviceId> --name "Kitchen Mac"
```

### `openclaw devices clear --yes [--pending]`

Remove all paired devices. `--pending` also rejects all pending requests.

```bash
openclaw devices clear --yes
openclaw devices clear --yes --pending
openclaw devices clear --yes --pending --json
```

### `openclaw devices rotate --device <id> --role <role> [--scope <scope...>]`

Replace a device's token for one role.

```bash
openclaw devices rotate --device <deviceId> --role operator --scope operator.read --scope operator.write
```

Without `--scope`, the scopes stay the same. With it, they are replaced, but never beyond what was approved for the device. `--no-scopes` removes all scopes. The role must already be approved.

If you rotate your own token, the output contains the new token. Treat it as a secret.

### `openclaw devices revoke --device <id> --role <role>`

Cancel a device's token for one role.

```bash
openclaw devices revoke --device <deviceId> --role node
```

Rotating or revoking also ends access that running work got from the old token. Existing automations stay scheduled.

## Browser-code pairing

A browser can show a code for you to approve. This does not verify who the person is, so it is not available when `gateway.roles` is configured. Use the Gateway's sign-in instead.

**Cancel** in the browser withdraws a pending code. It does not undo an approval; use `openclaw devices remove`.

## Doctor pairing findings

- **Pending request:** review it as described above. It does not mean that existing access is broken.
- **Missing scopes, missing token, changed identity, or old token:** follow the recovery steps that Doctor prints. For missing scopes, reconnect the device, review the new request, and approve it.
- **Reconnect guidance:** reconnect the affected client using the Gateway token or password for the connection Doctor names. If Doctor names a local state directory, use the Gateway for that directory, not a different Gateway selected by a shell URL or port override.
- **Saved scopes still differ:** first fix any warning about the Gateway's paired record. For an old node token with operator scopes, use the empty-scope recovery below instead. If only the saved scopes differ, reconnecting with the same sign-in can keep the old scope information. Using an already authorized connection to the Gateway Doctor names, rotate only the affected device role with `devices rotate`, omitting `--scope` and `--no-scopes` to keep its valid scopes unchanged. Then reconnect the affected client using that Gateway's token or password.
- **Old node token with operator scopes:** run this as an administrator, then restart the node:

  ```bash
  openclaw devices rotate --device <deviceId> --role node --no-scopes
  ```

  If the node uses a separate state directory, give it Gateway credentials before you restart it.

Do not grant administrator access only to clear a warning.

## If you cannot approve

Use a device that is already an administrator, or pass the Gateway token or password. On the Gateway host, you can also stop the Gateway and run the approval command again; it then needs no credentials.

## Token drift recovery checklist

Use this when a client keeps failing with `AUTH_TOKEN_MISMATCH`, `AUTH_DEVICE_TOKEN_MISMATCH`, or `AUTH_SCOPE_MISMATCH`. For `AUTH_SCOPE_MISMATCH` the token is valid but has too few scopes, so fix the device's approval first.

1. Show the current Gateway token. Run this in a terminal on the Gateway host and keep the output secret:

   ```bash
   openclaw gateway auth-token --show
   ```

2. Find the device:

   ```bash
   openclaw devices list
   ```

3. Rotate its token:

   ```bash
   openclaw devices rotate --device <deviceId> --role operator
   ```

4. If that does not help, pair it again:

   ```bash
   openclaw devices remove <deviceId>
   openclaw devices list
   openclaw devices approve <requestId>
   ```

5. Connect again with the current token or password.

See also [Dashboard sign-in problems](/web/dashboard#if-you-see-unauthorized-1008) and [Gateway troubleshooting](/gateway/troubleshooting#dashboard-control-ui-connectivity).

## Paperclip / `openclaw_gateway` first-run approval

If Paperclip reports `openclaw_gateway_pairing_required`, approve its device like any other:

```bash
openclaw devices approve --latest --url <gateway-ws-url> --token <gateway-token>
```

This shows the request and the exact command to approve it. To avoid a new approval after every restart, give Paperclip a fixed key:

```json
{
  "adapterConfig": {
    "devicePrivateKeyPem": "<ed25519-private-key-pkcs8-pem>"
  }
}
```

## Related

- [CLI reference](/cli)
- [Nodes](/nodes)
- [Connect](/cli/connect)
- [`openclaw qr`](/cli/qr)
