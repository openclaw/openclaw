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

## 0.9 experimental replay

This branch retains the original selector by default (`strategy: "classic"`). Choose a strategy explicitly in plugin config. These are alternative experiments, not successive releases.

| Strategy | Context passed to the answer model                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| hybrid   | Up to three results ranked by inverse-frequency lexical coverage (58%) and optional local vector similarity (42%).                                                                   |
| compact  | The same ranking limited to two results.                                                                                                                                             |
| timeline | Group records sharing a literal prefix with the top hit. Prioritize that group, preserving insertion order and at most three records.                                                |
| adaptive | Use the timeline path for unambiguous hits. For competing hits, weak lexical coverage or multiple versions, ask the configured model to select from up to six chronological records. |

Set `localBge: true` only after starting a trusted 384-dimensional BGE endpoint on `http://127.0.0.1:18467/v1/embeddings`. It receives eligible questions and the entire current scope of up to 512 notes in batches of 16. With this flag off there is no embedding request. The live path computes vectors per question. It keeps no separate vector store. If embeddings fail before the hook deadline, ranking falls back to lexical matches. An expired deadline can leave the turn without memory.

The controlled replay precomputes those vectors and reuses identical model requests. It measures evidence and answer quality, not production latency. The experiments retain model classification for capture versus lookup. Historical order is insertion order. Similar prefixes can conflate different facts, and the model can infer the wrong version even when the notes are available. Keep these options experimental pending real agent testing.

## 0.10 coverage experiment

Set `strategy` to `coverage` to start with hybrid ranking and prioritize results covering distinct query terms. For multiple matching attribute groups it selects the latest record per group. For one repeated group it asks the configured model which versions were requested. Prior-value questions retain the final pair so the answer model can see the transition. Named anchors use a separate record selection step over up to 24 versions. A question ending in a question mark is read-only and skips capture classification. Mixed statements ending in a question mark will not be saved. All existing privacy and authority checks still apply.

The default is unchanged. Local BGE remains opt-in with the same endpoint and costs described above. Prefix grouping can conflate attributes. A model can still answer a previous-value question with the most recent value despite receiving the correct pair.

## 0.11 contextual experiment

Use `strategy: "contextual"` to enable shorter capture and version prompts. Direct questions ending in a question mark are read-only. Other eligible turns still require the model to explicitly return SAVE before writing. The model can misclassify instructions, sensitive text or ordinary facts. Only enable the plugin for conversations suitable for retention.

Contextual retrieval looks for terms that distinguish a particular subject and attribute together, regardless of word order. When multiple versions are likely, the model requests a time window. For a prior-value question the plugin supplies up to three recent notes and labels the candidate previous and current records in the injected context. The grouping is approximate and may link unrelated settings.

The local embedding option stays off by default. If enabled, contextual retrieval skips embeddings for a unique intersection of uncommon query terms. Otherwise it embeds the records matching those terms or, if there are none, the whole eligible scope. Embeddings still use the local service and are not persisted. Generation costs and latency depend on the configured model and corpus.

## 0.12 efficient experiment

Choose `strategy: "efficient"` with `localBge: true` to use a local embedding model for intent routing. When eligible records exist, the router masks uncommon terms shared with stored text. It compares that request to public example sentences to identify likely reads and select a version window. Only the public reference embeddings are cached by the plugin. The local endpoint also sees masked turns and candidate text. Enable this only for a trusted loopback service.

Likely reads skip generative classification. Only a model decision of SAVE can write a statement. A mistaken read decision can therefore lose a fact. Explicit question marks still make a turn read-only. Without local embeddings, the plugin uses contextual classification. With one uncommon term, the ranker compares attributes after removing that term from both query and notes. Very strong matches can return one record. Uncertain matches keep up to three.

The local embedding work is separate from generated-model token usage. Lower token counts do not establish total cost savings. This option does not change the default or require a new store.

## 0.13 precision experiment

Select `strategy: "precision"` to test a shorter previous-value window. The previous record stays next to the current one so a rollback can be distinguished from a single fact. The timeline reflects insertion order and may be incomplete if a turn was missed. With `localBge: true`, this strategy uses a separate bank of example requests and retains a second candidate when a paraphrase leaves two plausible matches. It uses the same loopback endpoint and trust assumptions as efficient. Capture still requires a SAVE decision. A read misclassification can skip a write. The default strategy remains classic.

## 0.14 balanced experiment

Select `strategy: "balanced"` and `localBge: true` to use local routing with additional predecessor examples. Multi-sentence statements get a separate write decision even if the embedding router suggests a lookup. An isolated SAVE with a final period is accepted. Direct questions remain read-only. Rare term intersections can identify a unique record. A lone capitalized subject without a joint match can restrict paraphrase ranking. Ambiguous names, short histories and missed writes can yield incomplete context. The default remains classic.

Non-owner conversation records are bound to a current session lifecycle revision. Old scopes are not migrated. A reset rotates access and does not delete the previous stored records. Owner-private records persist across sessions within the same agent and project scope. Host support for trusted user turns is required with an explicit audience.

### Capture follow-up

The separate development branch routes every eligible non-question through a speech-act classifier and keeps less-rare terms for compound names. Direct questions ending in a question mark remain read-only. This adds inference work and was developed after the coding holdout was opened. Report any repeated results separately.

## 0.15 reliable experiment

Set `strategy: "reliable"` with `localBge: true` for the local embedding configuration. This adds a second model check when a multi-sentence statement was classified as a read. A full SAVE response is required on that second call. Direct questions and SKIP decisions do not take that path. Exact adjacent term pairs can isolate a single record before timeline grouping. Conflicting phrases fall back to normal ranking. The default strategy and permission checks remain unchanged. The additional check costs tokens and can still misclassify user turns.
