# @openclaw/tokenjuice

Official Tokenjuice output compaction plugin for OpenClaw.

Tokenjuice shortens eligible OpenClaw shell results before the model sees them. It does not change commands or exit codes, rerun commands, or compact native Codex or Vibe shell output.

## Install

```bash
openclaw plugins install @openclaw/tokenjuice
```

Restart the Gateway after installing or updating the plugin.

## Enable

```bash
openclaw config set plugins.entries.tokenjuice.enabled true
```

Equivalent:

```bash
openclaw plugins enable tokenjuice
```

## Docs

- https://docs.openclaw.ai/tools/tokenjuice

## Package

- Plugin id: `tokenjuice`
- Package: `@openclaw/tokenjuice`
- Minimum OpenClaw host: `2026.5.28`
