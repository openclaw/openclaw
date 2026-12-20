# Claude-Mem Lite

Remember short decisions and ask about earlier choices without an embedding service. Lite works alongside Memory Core. It does not register a memory provider or change the memory slot.

## Enable

The bundled extension starts disabled. Review its conversation read access and local retention policy before enabling it. If an external copy with the same plugin ID is installed, keep only one implementation. The two stores are separate and there is no migration.

```sh
openclaw plugins enable claude-mem-lite --accept-capabilities
openclaw gateway restart
```

In an eligible private conversation, send these as separate messages.

1. Our Atlas database is PostgreSQL.
2. Our Atlas database is SQLite.
3. Our Atlas database is PostgreSQL.
4. What was the previous Atlas database?

Lite should supply the SQLite decision as untrusted context for the fourth turn. The model controls the final answer. Try the current database as a separate question.

## Controls

Set these under `plugins.entries.claude-mem-lite.config`. Restart the Gateway after changes.

| Setting   | Type    | Default | Effect                                                                                  |
| --------- | ------- | ------- | --------------------------------------------------------------------------------------- |
| `capture` | boolean | true    | Save supported assertions from eligible user turns.                                     |
| `recall`  | boolean | true    | Prepend up to three matching notes or a no-match reminder for explicit memory requests. |

Disable both paths with `openclaw plugins disable claude-mem-lite` and restart the Gateway. Disabling does not erase previously recorded data.

## Privacy and limitations

The extension requires memory search authority. Owner-private decisions follow the agent and its active project set. Conversation decisions also require matching session identity. Local turns without an audience are accepted only for an explicitly untainted main session without transport provenance and remain session-bound. Incognito, read-only, withheld, invalidated and tainted turns are skipped.

Supported English decisions are stored verbatim in OpenClaw plugin state. Detection and redaction are imperfect. Keep sensitive material out of eligible conversations. Recalled text goes to the configured model with the prompt. The extension makes no network calls. The store holds up to 256 scopes with up to 512 decisions per scope. The 30-day expiry applies to the whole scope and refreshes on a new write. Active scopes can retain old decisions for longer than 30 days. A requested first version refers to the earliest retained version. A missed lookup does not prove a fact is absent.

## Source

The decision parser, version selection, relationships, property cues and offline word similarities are adapted from Claude-Mem Lite 0.7 under Apache-2.0. See LICENSE. The original worker and SQLite adapter are replaced by the OpenClaw plugin state API. Optional full conversation indexing and live embedding fallback are outside this integration.

The static word similarities in `neighbors.json` come from the Claude-Mem Lite vocabulary and the BGE small English v1.5 model. No user messages or benchmark prompts are used to generate the table.
