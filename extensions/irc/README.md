# IRC OpenClaw channel

Official OpenClaw channel plugin for IRC.

## Install

```sh
openclaw plugins install @openclaw/irc
```

## Operation timeouts

Set these keys in the top-level `timeouts` object. Values are positive milliseconds.

- `plugin.irc.connect`: registration and welcome on a monitored connection (15,000).
- `plugin.irc.send-connect`: registration for an outbound send (12,000).
- `plugin.irc.probe-connect`: registration for a status probe when no probe timeout was supplied (8,000).
- `plugin.irc.liveness`: disconnect after this much inbound silence (240,000). The bot starts sending PING halfway through; silence is checked at most every 30 seconds.

## Docs

See `docs/channels/irc.md` in the OpenClaw repository, or the published docs at `https://docs.openclaw.ai/channels/irc`.
