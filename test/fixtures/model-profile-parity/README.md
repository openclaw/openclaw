# Model profile parity baseline

Source is OpenClaw `821e5c206fb7775ce25ff4e34dc3c7e8a435958e`. Capture the
behavior before introducing profiles so later migrations can compare the
same selected route and task against the same preparation entry point.

```sh
node test/fixtures/model-profile-parity/inventory.mjs
node scripts/run-vitest.mjs src/agents/model-profile-parity.test.ts --maxWorkers=1
node scripts/run-vitest.mjs extensions/codex/src/app-server/model-profile-parity.test.ts --maxWorkers=1
```

The inventory reads Git blobs and works from a sparse checkout. An optional
commit argument runs the same inventory against another revision. Each
model-task row names its manifest, provider, model, declared transport and
catalog facts. The companion plugin rows include utility defaults, aliases,
discovery, endpoint classes, auth choices, capability contracts and native
runtime registrations. URLs are manifest defaults. A selected account or
runtime can supply a different URL, wire ID, API or auth mode.

| Source declarations                              | Research `bd3d7a65` | Frozen baseline |
| ------------------------------------------------ | ------------------: | --------------: |
| Distinct static provider/model pairs             |                 304 |             323 |
| Static model/task rows                           |                 305 |             324 |
| Chat rows                                        |                 282 |             294 |
| Typed decision rows                              |                  23 |              30 |
| Legacy `decisionModels` rows, included above     |                   8 |               7 |
| Discovery declarations                           |                  66 |              66 |
| Discovery declarations with no static model rows |                  17 |              18 |

At the baseline, manifest defaults declare five chat APIs. The inventory also
finds 15 provider aliases, 33 endpoint classes, 31 onboarding auth methods and
one configured-endpoint discovery provider. Counts describe declarations.
Hosted metadata, account catalogs, manually configured providers, and native
model menus can add routes at runtime.

## Route and task owners

| Surface                         | Source and evidence level                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Embedded chat                   | `src/agents/runtime-plan/build.ts` and `src/agents/tool-surface-plan.ts`. The parity suite supplies preselected API-key, subscription and gateway routes. It captures real prompt and parameter preparation, including the GPT-5 family match and direct-provider generation defaults.                                           |
| Utility completion              | `src/agents/utility-completion.ts`. The parity suite checks an explicit utility model, selected profile and visible output policy. The existing utility tests cover automatic selection, same-provider retries and native runtime inheritance.                                                                                   |
| Catalog and auth                | `src/agents/model-catalog-route.ts`, `src/agents/runtime-plan/prepare-auth.ts`, and provider manifest/catalog and auth hooks. Source inventory covers declarations. Account availability, custom/local reachability, and resolved wire IDs remain unknown.                                                                       |
| Native Codex                    | `extensions/codex/src/app-server/thread-requests.ts`. The host test covers shared preparation and subscription profile forwarding. The plugin test captures start and resume carriers, the authored instructions-file branch, and saved-model omission. The plugin pins Codex 0.172.0. Native execution and compaction are open. |
| Other native runtimes           | Manifest activation declares Agents API, Copilot, Muse, eight ACP harness IDs, Claude CLI, and Gemini CLI. `src/agents/harness/selection.ts` owns selection. Existing owner tests provide runnable cases. Native execution remains unknown.                                                                                      |
| Typed decisions                 | 16 declared providers. `src/agents/decision-inference.ts` and the provider decision adapters own route capabilities and protocol. Expand the matrix per adapter, including hosted vs local TypeSafe, ONNX encoder variants, rerank scores, and unsupported inputs.                                                               |
| Synthesis                       | 17 owners and 23 declared IDs including aliases. `src/tts/tts-request.ts` and `src/tts/tts-synthesis.ts` own request and delivery preparation. Voice-note, playback, local CLI, streaming and telephony need distinct proof.                                                                                                     |
| File understanding              | 20 owners and 21 declared IDs cover audio transcription, images and video. `src/media-understanding/runner.ts` and `src/media-understanding/local-audio.ts` cover hosted and local paths.                                                                                                                                        |
| Realtime                        | Five recognition owners with five IDs and three voice owners with five IDs. See `src/realtime-transcription/provider-registry.ts` and `src/talk/provider-registry.ts` for the separate live routes.                                                                                                                              |
| Other generation and embeddings | Manifest contracts declare 12 image, 17 video, five music and 13 embedding owners. Declared model and task availability needs adapter-specific verification.                                                                                                                                                                     |

The native request expectations use the [Codex 0.172.0 thread protocol](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L64) and [resume protocol](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L380).

Prompt expectations pin complete provider block bytes and check their relative
order and cache placement in the rendered prompt. Stable bytes are compared
across two turns with different synthetic runtime context. Tool expectations
distinguish omission, empty objects, model preference, and authored overrides.
The tests use synthetic session and profile identifiers. The inventory omits
manifest header values. This baseline carries preparation and source evidence.
Live outcomes, native payloads beyond the tested boundary, and full migration
coverage remain open.
