# Replay a July 2026 config upgrade

Contributor notes for the Doctor config migrations documented at
https://docs.openclaw.ai/gateway/doctor/config-migrations.

From a source checkout with its pnpm dependencies installed, run:

```bash
node scripts/doctor-config-upgrade-replay.mjs
```

The driver runs with plain Node and imports only Node built-ins. It needs the
checkout's fixture and the `pnpm openclaw` build wrapper; an installed npm package
cannot run this replay. No `tsx` invocation is needed.

The replay uses the synthetic `test/fixtures/doctor-2026.7.1.json` config. It builds
through `pnpm openclaw`, isolates the home, state, config, and logs under `.local`,
and selects free loopback ports. It captures validation before repair, two
`doctor --fix --non-interactive` passes, validation after the first pass, and Gateway
startup. It keeps the original config, both repaired copies, and command output in
the printed directory. The second pass must leave the config bytes unchanged. It
never needs credentials or a running Gateway.

The fixture combines a two-agent `agents.list` roster, the legacy model allowlist,
local memory search, a CLI audio model, Telegram account allowlists, and the retired
`meta.lastTouchedAt`, `gateway.tailscale.resetOnExit`, and
`gateway.nodes.denyCommands` keys. A second fixture covers `messages.tts` moving to
`tts` before retired TTS fields are removed.
