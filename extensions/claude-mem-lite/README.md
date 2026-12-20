# Claude-Mem Lite

Recall prior project decisions alongside Memory Core. The extension starts disabled and leaves the memory slot unchanged. It uses OpenClaw's configured model for capture intent and evidence selection. It needs no embedding service.

## Enable

Review conversation read access and retention before enabling. Use a single copy of this extension. The earlier standalone worker's store is separate.

```sh
openclaw plugins enable claude-mem-lite --accept-capabilities
openclaw gateway restart
```

In an eligible private conversation send these as separate messages.

1. Our Atlas database is PostgreSQL.
2. Our Atlas database is SQLite.
3. Our Atlas database is PostgreSQL.
4. What was the previous Atlas database?
5. Which database does Atlas use now?

The expected answers are SQLite and PostgreSQL. Model selection and the final answer can both be wrong. The extension supplies up to three original statements as untrusted context. Literal word matches narrow the records sent for selection to at most 24, oldest first. Missing evidence may reflect that bound or a missed match. The model selects record IDs and can request a predecessor relative to a specific record.

## Controls

Set these under `plugins.entries.claude-mem-lite.config` and restart the Gateway.

| Setting   | Type    | Default | Effect                                                      |
| --------- | ------- | ------- | ----------------------------------------------------------- |
| `capture` | boolean | true    | Ask the configured model whether to store a user statement. |
| `recall`  | boolean | true    | Let the model select relevant notes for the reply.          |

Disable both paths with `openclaw plugins disable claude-mem-lite` and restart the Gateway. Disabling leaves previously stored data in place.

## Privacy and cost

Eligible user turns and relevant records can reach the configured model provider. Expect up to two extra model requests per turn and potential charges and latency. With recall off, classification receives no stored notes. With capture off, selection never writes. Sensitive text filtering is imperfect. Keep sensitive material out of eligible conversations.

The extension checks incognito session keys before opening state or calling a model. It requires memory search authority and skips read-only, withheld, invalidated and tainted turns. Owner-private decisions follow the agent and active project set. Conversation decisions also require the same session identity. With legacy Memory Core, untainted Control UI webchat turns use the single-line prompt and stay within the same requesting device, session generation, agent and projects. Unscoped local turns are restricted to the untainted main session without transport provenance.

OpenClaw plugin state holds up to 256 scopes. Each scope retains the last 512 decisions verbatim and up to 512 hashed admission IDs. Identical consecutive statements share a row. A retried message with a retained ID is skipped. Replay protection depends on the host supplying a stable message ID. The whole scope expires after 30 days without writes. Active scopes can retain older decisions longer. The new store does not load the earlier draft's records. Disabling or upgrading does not erase old records.
