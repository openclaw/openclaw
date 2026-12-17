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

| Source declarations                              | Research `bd3d7a65` | Frozen `821e5c20` | Pinned `b63b1e1e` |
| ------------------------------------------------ | ------------------: | ----------------: | ----------------: |
| Distinct static provider/model pairs             |                 304 |               323 |               336 |
| Static model/task rows                           |                 305 |               324 |               337 |
| Chat rows                                        |                 282 |               294 |               307 |
| Typed decision rows                              |                  23 |                30 |                30 |
| Legacy `decisionModels` rows, included above     |                   8 |                 7 |                 7 |
| Discovery declarations                           |                  66 |                66 |                67 |
| Discovery declarations with no static model rows |                  17 |                18 |                19 |
| ACP harness IDs                                  |                   7 |                 8 |                 9 |
| Realtime voice owners                            |                   3 |                 3 |                 4 |
| Realtime voice IDs                               |                   5 |                 5 |                 6 |

At the frozen baseline, manifests declare five chat APIs. The inventory also
finds 15 provider aliases, 33 endpoint classes, 31 onboarding auth methods and
one configured-endpoint discovery provider. Counts describe declarations.
Hosted metadata, account catalogs, manually configured providers, and native
model menus can add routes at runtime.

## Declared coverage matrix

Use `--coverage` to read the local `HEAD`, or supply a commit to reproduce a
particular census. The original command still defaults to the frozen baseline.
Coverage mode requires Git with `--no-lazy-fetch` and the requested objects
available locally. The original command retains Git's normal missing-object
behavior. Both modes ignore working tree edits and never load plugins, resolve
provider credentials or call providers.

```sh
node test/fixtures/model-profile-parity/inventory.mjs --coverage
node test/fixtures/model-profile-parity/inventory.mjs --coverage b63b1e1ee193ce89448550b133dd2cfe26cba503
node test/fixtures/model-profile-parity/inventory.mjs --coverage 821e5c206fb7775ce25ff4e34dc3c7e8a435958e
node test/fixtures/model-profile-parity/inventory.mjs --coverage bd3d7a65e1c1c6c481ad8a5101aeb3bfdac52bc9
```

The coverage command writes one JSON object to stdout. `revision` pins the
source commit. `counts` summarizes the following four arrays, ordered by Git
manifest path and then declaration order.

- `modelTaskRows` contains static chat and decision declarations. Locate each
  row in `source` at `modelCatalog.providers[provider].models[modelIndex]` or,
  for `legacy: true`, `decisionModels[modelIndex]`. Indexes start at zero.
  Missing inference metadata retains implicit chat. An explicit declaration
  without either task stays visible as `UNKNOWN`. A dual-task model contributes
  one pair and two rows. Deprecated and disabled models remain in the count.
  `apiSource` and `baseUrlSource` distinguish model overrides from provider
  defaults. `decisionProtocol` is the declared adapter protocol. The catalog API
  alone cannot establish which transport a decision actually uses.
  `facts.reasoning` retains the model-level flag. Chat rows record the model's
  declared `compat` fields directly under `facts`. Compare `defaultThinkingLevel`,
  `thinkingLevels`, `thinkingRequired`, `adaptiveThinking`, `thinkingFormat` and
  `thinkingLevelLabels` with `supportsReasoningEffort`, `supportedReasoningEfforts`
  and `requiresReasoningContentOnAssistantMessages`. An explicit `false` differs
  from an omitted flag. `reasoningEffortMap` includes the standard levels plus
  `none` and `adaptive`. The separate model-level `thinkingLevelMap` retains
  explicit nulls. Labels and both maps include only recognized keys.
  Check `codeMode`, `supportsPromptCacheKey` and `supportsLongCacheRetention`
  separately from the behavioral defaults.
  These are catalog declarations. Verify the selected profile and effective
  effort separately at runtime.
  Only decision rows carry
  `facts.decisionReasoning` from `inference.decision.reasoning`, with the
  declared `modes` and optional `default`. An omitted default stays absent
  even for a single mode.
  Decision rows retain `maxQuestions`, `maxRequestTokens`,
  `maxStateAndQuestionTokens`, `maxInputTokens` and `inputTokenScope` under
  `facts`, from `inference.decision.limits` or legacy `capabilities`. Keep
  each limit in its declared scope. `facts.decisionImage` records the byte
  limit, MIME types and remote URL support when declared.
- `providerRows` groups each manifest's provider registrations, catalog
  defaults (including utility models and auth scope), discovery, configured
  endpoint discovery and upstream catalog references by provider ID.
  `registered` records top-level membership. `discoveryOnly` means a discovery
  declaration has no static model rows for that provider in the revision.
- `aliasRows` separates catalog redirects and their API or URL overrides
  (`kind: "catalog"`), provider-scoped model ID replacements (`"model"`) and
  auth redirects with any URL guards (`"auth"`). Model replacements precede
  conditional prefix rules in `plugins[].modelIdNormalization`. An alias
  target can be absent from the static catalog.
- `plugins` retains endpoint match rules, request families, catalog entry
  points, suppressions, auth choices and setup methods, harnesses, CLI backends,
  provider contracts and selected media metadata. Contract counts separate
  owner manifests from declared IDs, which can include aliases. Auth method
  counts use distinct onboarding method names. Setup methods stay separate.

Join declarations on `source` and the exact provider ID where present. Keep
plugin-wide facts at plugin scope. Never multiply model rows by aliases, auth
choices, endpoint rules, harnesses or media registrations. Wire IDs, selected
auth modes, endpoint classes and runtimes remain `UNKNOWN` until verified.
An upstream model reference describes lineage. Media defaults identify
candidates for their declared capability. Neither proves a live route.
Coverage exports selected fields and omits headers, credential material and
environment bindings. URLs with userinfo, query strings or fragments become
`UNKNOWN`.

At `b63b1e1e`, 336 provider/model pairs produce 337 task rows (307 chat,
30 decision including seven legacy). Of 67 discovery declarations, 19 have
no static models. The 100 provider rows include 98 top-level registrations.
The matrix also records 15 catalog aliases, 53 model aliases and 13 auth aliases.
Compared with `821e5c20`, `acpx` adds the ninth ACP harness, `acp-vibe`.
The fourth realtime voice owner, `vllm`, adds the sixth ID, `vllm-omni-duplex`.
These counts describe declarations only.

## Frozen route and task owners (`821e5c20`)

| Surface                         | Source and evidence level                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Embedded chat                   | `src/agents/runtime-plan/build.ts` and `src/agents/tool-surface-plan.ts`. The parity suite supplies preselected API-key, subscription and gateway routes. It captures real prompt and parameter preparation, including the GPT-5 family match and direct-provider generation defaults.                                           |
| Utility completion              | `src/agents/utility-completion.ts`. The parity suite checks an explicit utility model, selected profile and visible output policy. The existing utility tests cover automatic selection, same-provider retries and native runtime inheritance.                                                                                   |
| Catalog and auth                | `src/agents/model-catalog-route.ts`, `src/agents/runtime-plan/prepare-auth.ts`, and provider manifest/catalog and auth hooks. Source inventory covers declarations. Account availability, custom/local reachability, and resolved wire IDs remain unknown.                                                                       |
| Native Codex                    | `extensions/codex/src/app-server/thread-requests.ts`. The host test covers shared preparation and subscription profile forwarding. The plugin test captures start and resume carriers, the authored instructions-file branch, and saved-model omission. The plugin pins Codex 0.172.0. Native execution and compaction are open. |
| Other native runtimes           | Manifest activation declares Agents API, Copilot, Muse, and eight ACP harness IDs. Claude CLI and Gemini CLI are declared separately as CLI backends. `src/agents/harness/selection.ts` owns selection. Native execution remains unknown.                                                                                        |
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
