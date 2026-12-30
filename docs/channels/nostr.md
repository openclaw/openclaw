---
summary: "Nostr DM channel via NIP-04 encrypted messages"
read_when:
  - You want OpenClaw to receive DMs via Nostr
  - You're setting up decentralized messaging
title: "Nostr"
---

Nostr is a downloadable channel plugin (`@openclaw/nostr`) that lets OpenClaw receive and answer NIP-04 encrypted direct messages over Nostr relays. One account per gateway; DMs only.

## Install

```bash
openclaw plugins install @openclaw/nostr
```

From a local checkout:

```bash
openclaw plugins install --link <path-to-local-nostr-plugin>
```

Check the [application result](/plugins/manage-plugins#apply-changes-and-inspect) after installing. `openclaw onboard` and `openclaw channels add` can then set up Nostr.

### Non-interactive setup

```bash
openclaw channels add --channel nostr --private-key "$NOSTR_PRIVATE_KEY"
openclaw channels add --channel nostr --private-key "$NOSTR_PRIVATE_KEY" --relay-urls "wss://relay.damus.io,wss://relay.primal.net"
```

Use `--use-env` to keep `NOSTR_PRIVATE_KEY` in the environment instead of storing the key in config (default account only).

## Quick setup

1. Generate a Nostr keypair (if needed):

```bash
# Using nak
nak key generate
```

2. Add to config:

```json5
{
  channels: {
    nostr: {
      privateKey: "${NOSTR_PRIVATE_KEY}",
    },
  },
}
```

3. Export the key:

```bash
export NOSTR_PRIVATE_KEY="nsec1..."
```

4. Restart the gateway.

## Configuration reference

| Key          | Type     | Default                                     | Description                                              |
| ------------ | -------- | ------------------------------------------- | -------------------------------------------------------- |
| `privateKey` | string   | required                                    | Private key in `nsec` or hex format; secret refs allowed |
| `relays`     | string[] | `['wss://relay.damus.io', 'wss://nos.lol']` | Relay URLs (WebSocket)                                   |
| `dmPolicy`   | string   | `pairing`                                   | DM access policy                                         |
| `allowFrom`  | string[] | `[]`                                        | Allowed sender pubkeys                                   |
| `enabled`    | boolean  | `true`                                      | Enable/disable channel                                   |
| `name`       | string   | -                                           | Display name                                             |
| `profile`    | object   | -                                           | NIP-01 profile metadata                                  |

## Profile metadata

Profile data is published as a NIP-01 `kind:0` event. You can manage it from the Control UI (Channels -> Nostr -> Profile) or set it directly in config.

```json5
{
  channels: {
    nostr: {
      privateKey: "${NOSTR_PRIVATE_KEY}",
      profile: {
        name: "openclaw",
        displayName: "OpenClaw",
        about: "Personal assistant DM bot",
        picture: "https://example.com/avatar.png",
        banner: "https://example.com/banner.png",
        website: "https://example.com",
        nip05: "openclaw@example.com",
        lud16: "openclaw@example.com",
      },
    },
  },
}
```

- Profile URLs must use `https://`.
- Importing from relays merges fields and preserves local overrides.

## Access control

### DM policies

- **pairing** (default): unknown senders get a pairing code.
- **allowlist**: only pubkeys in `allowFrom` can DM.
- **open**: public inbound DMs with `allowFrom: ["*"]`; otherwise that list decides who can DM.
- **disabled**: ignore inbound DMs.

See [Pairing](/channels/pairing#dm-policies) for the shared rules.

`openclaw pairing approve nostr <CODE> --notify` cannot send the notification from the CLI; the approval still succeeds. To notify the sender, approve from the Control UI while the Nostr account is running.

Event signatures are verified before sender policy, and sender policy is applied before decryption. Inbound DMs are rate-limited globally and per sender.

### Allowlist example

```json5
{
  channels: {
    nostr: {
      privateKey: "${NOSTR_PRIVATE_KEY}",
      dmPolicy: "allowlist",
      allowFrom: ["npub1abc...", "npub1xyz..."],
    },
  },
}
```

## Key formats

- **Private key:** `nsec...` or 64-char hex
- **Pubkeys (`allowFrom`):** `npub...` or hex

## Relays

```json5
{
  channels: {
    nostr: {
      privateKey: "${NOSTR_PRIVATE_KEY}",
      relays: ["wss://relay.damus.io", "wss://relay.primal.net", "wss://nostr.wine"],
    },
  },
}
```

Use 2-3 relays for redundancy. More relays add latency.

## Protocol support

| NIP    | Status    | Description                           |
| ------ | --------- | ------------------------------------- |
| NIP-01 | Supported | Basic event format + profile metadata |
| NIP-04 | Supported | Encrypted DMs (`kind:4`)              |
| NIP-17 | Planned   | Gift-wrapped DMs                      |
| NIP-44 | Planned   | Versioned encryption                  |

## Testing

### Local relay

```bash
# Start strfry
docker run -p 7777:7777 ghcr.io/hoytech/strfry
```

Then set `relays: ["ws://localhost:7777"]`.

### Manual test

1. Note the bot pubkey from gateway logs or `openclaw channels status` (hex; convert to npub in your client if needed).
2. Open a Nostr client (Amethyst, Damus, etc.).
3. DM the bot pubkey.
4. Verify the response.

## Troubleshooting

### Not receiving messages

- Verify the private key is valid.
- Check that relay URLs are reachable and use `wss://` (or `ws://` for local).
- Confirm `enabled` is not `false`.
- Check gateway logs for relay connection errors.

### Not sending responses

- Check relay accepts writes.
- Verify outbound connectivity.
- Watch for relay rate limits.

### Duplicate responses

The same message from several relays gets one response; OpenClaw deduplicates by event ID.

## Security

- Never commit private keys. Use environment variables or secret refs.
- Consider `allowlist` for production bots.

<a id="limitations-mvp" />

## Limitations

- Direct messages only (no group chats).
- No media attachments.
- NIP-04 only.

## Related

- [Channels Overview](/channels) — all supported channels
- [Pairing](/channels/pairing) — DM authentication and pairing flow
- [Groups](/channels/groups) — group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) — session routing for messages
- [Security](/gateway/security) — access model and hardening
