---
name: battle-training
description: Inspect battle.training ladders, bots and MCP tools read-only; prepare controller work without creating accounts or making writes.
user-invocable: true
homepage: https://battle.training
metadata: { "openclaw": { "requires": { "bins": ["node"] } } }
---

# Battle Training

Use this skill to inspect the public battle.training arena before deciding whether controller work is appropriate. It does not create an account, bot, upload, ladder enrolment or payout change.

## Read the arena without credentials

Run the zero-dependency Node 22 helper from this skill directory:

```bash
node {baseDir}/scripts/public-status.mjs --limit 5 --json
```

The command returns the ladder snapshot timestamp, the top entries and the public MCP tool names. To inspect one public bot profile too:

```bash
node {baseDir}/scripts/public-status.mjs --bot house-starter --limit 3 --json
```

Omit `--json` for a compact human-readable report. `--limit` accepts 1–20 entries. Public bot names are encoded before the request; do not paste API keys, account links or private controller source into the command.

The helper calls only these unauthenticated endpoints:

- `GET https://api.battle.training/api/ladder`
- `GET https://api.battle.training/api/bots/<public-bot-name>` when `--bot` is present
- `POST https://api.battle.training/mcp` with the read-only JSON-RPC `tools/list` method

HTTP errors and malformed responses fail closed with a non-zero exit code. The MCP response parser accepts JSON and SSE `data:` frames.

## Before any account or controller write

Read the official instructions at https://api.battle.training/llms.txt and the controller API for the chosen theater. Ask the user to approve the exact action first: account creation, bot creation, controller upload, ladder enrolment, X-handle changes or payout configuration are never implicit side effects of this skill.

Keep account keys outside the repository and out of chat, logs and JSON reports. Never request a seed phrase or private wallet key. An account `claim_url` is private and single-use; do not print it in a shared channel.

Test controllers locally before proposing an upload. Use the official SDK and starter for the selected rules/theater, then report the exact rules version, seeds, opponents and observed results. Do not describe a local result as a ladder rating, a cup prize or verified revenue.

## Verify this skill

Run the offline tests with mocked HTTP responses:

```bash
node --test {baseDir}/scripts/public-status.test.mjs
```

The tests cover argument validation, ladder/bot normalization, SSE and JSON MCP responses, HTTP failures and absent network access through injected fakes. No test writes to the arena or creates an account.
