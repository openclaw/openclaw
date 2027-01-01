---
summary: "Provider, storage, worker, and embedding registration on OpenClawPluginApi"
title: "Plugin SDK capability registration"
sidebarTitle: "Capability registration"
read_when:
  - You are registering an inference, media, search, or transcript provider
  - You are implementing the cloud-worker provider lifecycle
  - You are registering an embedding provider
  - You are implementing a storage location transport
---

How to register providers, and the contract each worker, storage, embedding, or
decision provider must meet. Part of the [Plugin SDK overview](/plugins/sdk-overview).

## Capability registration

| Method                                           | What it registers                                                                 |
| ------------------------------------------------ | --------------------------------------------------------------------------------- |
| `api.registerDecisionProvider(...)`              | Typed decision inference with V1 or prepared V2 execution                         |
| `api.registerProvider(...)`                      | Text inference (LLM)                                                              |
| `api.registerWorkerProvider(...)`                | Cloud-worker lifecycle leases                                                     |
| `api.registerStorageProvider(...)`               | Opaque object storage for named locations                                         |
| `api.registerModelCatalogProvider(...)`          | Model catalog rows for text and media generation                                  |
| `api.registerAgentHarness(...)`                  | [Experimental](/plugins/sdk-agent-harness) native agent executor (Codex, Copilot) |
| `api.registerCliBackend(...)`                    | Local CLI inference backend                                                       |
| `api.registerChannel(...)`                       | Messaging channel                                                                 |
| `api.registerEmbeddingProvider(...)`             | Reusable vector embedding provider                                                |
| `api.registerSpeechProvider(...)`                | Text-to-speech / STT synthesis                                                    |
| `api.registerRealtimeTranscriptionProvider(...)` | Streaming realtime transcription                                                  |
| `api.registerRealtimeVoiceProvider(...)`         | Duplex realtime voice sessions                                                    |
| `api.registerMediaUnderstandingProvider(...)`    | Image/audio/video analysis                                                        |
| `api.registerTranscriptSourceProvider(...)`      | Live or imported meeting transcript source                                        |
| `api.registerImageGenerationProvider(...)`       | Image generation                                                                  |
| `api.registerMusicGenerationProvider(...)`       | Music generation                                                                  |
| `api.registerVideoGenerationProvider(...)`       | Video generation                                                                  |
| `api.registerWebFetchProvider(...)`              | Web fetch / scrape provider                                                       |
| `api.registerWebSearchProvider(...)`             | Web search                                                                        |

For native Gradium speech, `openclaw/plugin-sdk/speech-provider` exports
`buildGradiumSpeechRequestBody`, `DEFAULT_GRADIUM_VOICE_ID`, and
`resolveGradiumSpeechPlaybackFormat`.

Model-specific generation limits:

| Field or helper                                                               | Effect                                                                                                                                                         |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Music `durationConstraintsByModel`                                            | `false` rejects an explicit duration. `{ minSeconds, maxSeconds, integer? }` requires a value within inclusive bounds. Models without an entry are normalized. |
| `validateMusicGenerationDuration` from `openclaw/plugin-sdk/music-generation` | Enforces the same constraint for direct calls before network I/O. Returns whether the model has an exact constraint.                                           |
| Image `supportsGeometryByModel[model]: false`                                 | Rejects explicit size, aspect-ratio, and resolution overrides, and omits inferred resolution.                                                                  |

A transcript source provider that shares accounts with an inbound channel declares
an `accessControl` descriptor. OpenClaw then uses the inbound account instead of one
the model selects.

- `channelId`: the channel's id, not a provider alias.
- `resolveAccountId({ cfg, source })`: picks an omitted account, checks an
  already-bound one, and returns an error when no single account fits. Configured
  auto-start fails when no account can be resolved.
- `authorize({ action, caller, cfg, source })`: decides whether the caller may run each
  transcript action. An error result refuses it.

### Storage providers

Import `StorageProvider`, `StorageProviderOpenParams`, `StorageBackend`, and
`StorageObjectInfo` from `openclaw/plugin-sdk/plugin-entry`. Register with
`api.registerStorageProvider(provider)` and declare its `id` in
`contracts.storageProviders`. Undeclared IDs, duplicate IDs, and the core-owned
`filesystem` ID are rejected. A configured `storage.locations.<name>.provider`
enables its bundled owner unless the plugin is disabled or denied. External
plugins must be enabled explicitly.

| Provider member              | Contract                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `label`                | Required.                                                                                                                                                      |
| `validateSettings(settings)` | Optional, synchronous. Returns a user-facing error.                                                                                                            |
| `describeTarget(settings)`   | Optional, pure, synchronous. Returns a non-secret display target or `undefined`, without I/O or secret resolution.                                             |
| `open(params)`               | Asynchronous. Receives the location name, read-only settings, optional abort signal, and `resolveSecret(ref)`. Resolve credentials only through that callback. |

Secret-bearing settings must contain SecretRefs. `open` returns a backend with a
non-secret `displayTarget` and these methods:

| Method                                        | Contract                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `probe({ signal }?)`                          | Return optional `freeBytes` and `totalBytes`.                                                             |
| `putObject(key, body, { sizeBytes, signal })` | Consume an `AsyncIterable<Uint8Array>` and return the stored byte count. Never overwrite an existing key. |
| `getObject(key, { signal }?)`                 | Return a byte stream, or `undefined` for an absent object.                                                |
| `statObject(key, { signal }?)`                | Return `{ key, sizeBytes, modifiedAt? }`, or `undefined`. Timestamps use milliseconds.                    |
| `listObjects(prefix, { signal }?)`            | Stream object metadata beneath the prefix.                                                                |
| `deleteObject(key, { signal }?)`              | Delete the object.                                                                                        |
| `close()`                                     | Optional asynchronous resource cleanup.                                                                   |

`sizeBytes`, when provided, is exact. Use atomic conditional creation when the
backend supports it; otherwise check for an existing object first and document
the race. Honor abort signals throughout streaming and keep memory bounded. Keys
are at most 512 bytes: slash-separated segments of ASCII letters, digits, `.`,
`_`, and `-`, with no `.`, `..`, or empty segments, leading slash, or backslash.

Providers store opaque bytes. Do not create or interpret location markers, or expose
credentials in `displayTarget` or errors. See
[Storage locations](/concepts/storage-locations).

### Repository preparation integrations

`gateway.repositoryIntegration` selects a plugin that decides which repositories a
worker may prepare. The plugin declares
`contracts.repositoryIntegrations: ["repository"]` and calls
`api.registerRepositoryIntegration(...)` with the version 1 `RepositoryIntegration`
contract from `openclaw/plugin-sdk/plugin-entry`. If the selected plugin is missing,
disabled, or unloaded, repository access is blocked.

- The policy covers native, GitHub App, and managed OAuth or PAT credentials. It
  receives public App facts, never signing keys.
- `withIdentity` receives the original caller, session and request binding, current
  profile reader, and a live `assertCurrent` guard. Check the guard after awaited
  work and immediately before effects.
- Returned credential callbacks work only for that request.
- `preparedCapacity` is `"image"` or `"repository"`.

### Worker providers

Declare the provider id in `contracts.workerProviders`. Each call receives the
profile settings from when the worker was created, even after the profile changes. In
every hook, forward `signal`, recheck `assertCurrent()` after awaits and immediately
before effects, and wait for your commands to finish before you reject.

| Hook                                                                                                                | Contract                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provision(profile, operationId, options?)`                                                                         | Validate settings before allocating. Adopt the same lease for the same operation id and execution mode.                                                                                                                                                                                                                           |
| `prepareProvision(profile, operationId, options?)`                                                                  | Optional. Return `() => Promise<WorkerLease>`. Preparation may validate settings and read configuration, but must not allocate, renew, modify, enroll, or prepare a project. Do not reread configuration in the returned function. Have `provision` use the same flow.                                                            |
| `resolveAllocation(profile, operationId)`                                                                           | Required. Return `{ leaseId: string; sharedHost: boolean }` for the exact operation without allocating, starting, renewing, running setup, or waiting. Throw if the identity cannot be resolved safely.                                                                                                                           |
| `destroy({ leaseId, profile, signal?, onCleanupAccepted? })`                                                        | Must be safe to repeat. Resolve only after physical teardown is proven.                                                                                                                                                                                                                                                           |
| `inspect({ leaseId, profile, signal })`                                                                             | Return `active`, `dormant`, `destroyed`, or `unknown`. Throw on transient or indeterminate failures; return `unknown` only for authoritative absence.                                                                                                                                                                             |
| `renew(leaseId)`                                                                                                    | Optional, for renewable leases.                                                                                                                                                                                                                                                                                                   |
| `maintain({ profiles, signal, assertCurrent })`                                                                     | Optional bounded cleanup that runs periodically even with no active leases. Must not allocate running capacity or count as user demand. The plugin's service must also cancel and drain it on replacement.                                                                                                                        |
| `resumeNode({ leaseId, profile, deviceId, nodeBootstrapSha256, openclawVersion, platform, signal, assertCurrent })` | Optional same-machine process recovery for a dedicated lease. `platform` is the saved target. Verify the retained runtime and device, and restart only when the matching process is absent. Never allocate, reinstall, pair, run setup, change workspace files, or replay input. Failure keeps the lease and workspace for retry. |
| `resolveProvisionTimeoutMs(profile, options?)`                                                                      | Optional budget when provisioning can exceed the five-minute default. Include acquisition, setup, and cleanup.                                                                                                                                                                                                                    |
| `resolveDestroyTimeoutMs(profile)`                                                                                  | Optional teardown budget, including snapshot capture. An explicit service timeout override wins.                                                                                                                                                                                                                                  |
| `resolveDisplayId(profile)`                                                                                         | Optional, synchronous. Nonsecret backend display ID such as `aws`: 1–64 lowercase ASCII letters, digits, or hyphens, starting with a letter. No commands, credentials, or network calls. Shown as `providerDisplayId` in `environments.list`.                                                                                     |
| `listMachineOptions(profile)`                                                                                       | Optional, asynchronous. Options have `id`, `label`, and optional `os`, `cpu`, `memoryGb`, and `default`. `cpu` and `memoryGb` are positive integers. An option without `os` applies to every OS.                                                                                                                                  |
| `listOperatingSystems(profile)`                                                                                     | Optional, asynchronous. Return `{ id, label, default?, disabledReason? }`. `disabledReason` (1–256 characters, no surrounding whitespace) keeps the target visible but unselectable.                                                                                                                                              |
| `resolveNodeRuntimeTarget(profile, machineClass?, os?)`                                                             | Optional, synchronous. Return `platform` (`linux`, `darwin`, or `win32`) and optional `arch` (`x64` or `arm64`) from local facts. Omit an unknown architecture.                                                                                                                                                                   |
| `resolveSshIdentity({ leaseId, profile, keyRef })`                                                                  | Optional, for a dynamic `keyRef`. Authoritative when present; otherwise core uses the configured secret resolver. Core supplies optional `request.assertCurrent`.                                                                                                                                                                 |

Timeout budgets must be positive safe integers of milliseconds within the
platform timer limit. `environments.list` shows up to 64 machine options and
eight operating systems per profile. Picker metadata does not authorize
provisioning, so validate availability again before allocating. There is no
public `WorkerOperatingSystem` export; derive it from
`Awaited<ReturnType<NonNullable<WorkerProvider["listOperatingSystems"]>>>[number]`
or declare a local structural type.

#### Provisioning options and errors

`provision` receives optional `options.machineClass`, `options.os`,
`options.executionMode`, `options.profileId` (display only), and `options.signal`.

`supportedExecutionModes` must be exactly `["worker-turn"]`, `["remote-exec"]`,
or `["worker-turn", "remote-exec"]`. `worker-turn` needs a node lease;
`remote-exec` accepts a node or SSH lease. Omission advertises no placement
modes.

| Situation                                                   | Throw                                                                             |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Permanent profile rejection                                 | `WorkerProviderError`                                                             |
| Setup failed after allocation, cleanup uncertain            | `WorkerProviderError.cleanupIndeterminate(leaseId, provisionError, cleanupError)` |
| Setup failed, release or absence proven and cleanup settled | `WorkerProviderError.cleanupComplete(leaseId, provisionError)`                    |
| Anything else                                               | An ordinary error; core replays with the same operation ID                        |

After `cleanupComplete`, core reports the original error as `provider_failure`
and does not replay. An aborted signal does not request machine destruction: keep
the allocation for replay with the same operation ID. A timeout or abort never
proves that a child process exited or a lease was released.

#### Teardown

`destroy` keeps the environment in `destroying` until it confirms teardown. To let
the Gateway finish earlier, set `supportsCleanupAcceptance: true` and call
`onCleanupAccepted()` once cleanup no longer needs the session. A later rejection is
recorded as a cleanup failure and retried.

#### Node enrollment

1. Set `requiresNodeEnrollment: true`.
2. Call `options.prepareNodeRuntime()` to get `nodeBootstrap`, `workerBundle`,
   and a cancellation `signal` without creating a node identity. `workerBundle`
   supplies `url`, secret `token`, `sha256`, `bytes`, optional `tlsFingerprint`,
   and `packageRelativePath`. Download and verify both archives, install the
   runtime, and place the compressed worker archive at that exact path.
3. Finish any snapshot capture. Beginning enrollment, cancellation, or closure
   revokes both preparation grants.
4. Call `options.beginNodeEnrollment()`. The `WorkerNodeEnrollment` has
   `displayName`, `openclawVersion`, optional `signal`, `waitForDeviceId()`, and
   either `mode: "connect"` with `setupCode` and `setupId`, or `mode: "resume"`
   with `deviceId`. Its `nodeBootstrap` has `url`, secret bearer `token`,
   `sha256`, `bytes`, `openclawVersion`, `enabledPluginIds`, and optional
   `tlsFingerprint`.
5. Install that exact archive with target-platform dependencies and enable the
   listed plugins in the node's isolated state. Do not substitute a registry
   package because its version matches.
6. Connect, and return the identity from `waitForDeviceId()` in the node lease.

<Warning>
Keep download and enrollment credentials out of command arguments, logs, npm,
captured images, and the launched node's environment.
</Warning>

`options.nodeBootstrapTimeoutMs` is the maximum for each runtime-preparation or
enrollment phase; reserve it once per phase in `resolveProvisionTimeoutMs`. Each
grant's optional `bootstrapTimeoutMs` is the window for its command.
`options.nodeRuntimeIdentity` holds the node archive SHA-256, execution mode, and
worker archive SHA-256 when retained. Compare it, not the version string, to
decide whether a captured runtime is current. See
[Bundle installation](/gateway/cloud-workers#bundle-installation).

#### Project preparation

| Member                                                                                        | Contract                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportsProjectPreparation(profile, machineClass?, os?)`                                     | Declare that the provider can capture reusable project images.                                                                                                                                                                                     |
| `options.project`                                                                             | Call `prepare({ runScript, upload })` on the allocated machine. Core owns the Git transfer, checkout, and cache layout; you own command and file transport. Honor `project.signal` and `project.assertCurrent()`. `project.label` is display only. |
| `resolvePreparationTarget(profile, machineClass?, os?)`                                       | For dedicated nodes that retain setup. Return the effective machine class, platform, and architecture when known. Optional `profileKey` is a SHA-256 digest of disk and boot settings.                                                             |
| `options.project.preparation`                                                                 | When present, also pass `runScriptWithBudget(createScript, signal)` to `prepare`, giving the renderer the remaining milliseconds. Carries `purpose` (`"session"` or `"reserve"`) and `demandAtMs`; keep both unchanged on replay.                  |
| `project.inspectPreparedWorkspace({ runScript })`                                             | On a retry of an enrolled provision, recover completion facts without transfer, setup, or capture.                                                                                                                                                 |
| `refreshPreparedProject({ leaseId, profile }, project)`                                       | Optional. Reuse a ready worker whose commit differs. Do not allocate, capture, or enroll. Failure retires the reserve and falls back to ordinary provisioning.                                                                                     |
| `resolvePreparedIdleTimeoutMs(profile)`                                                       | Positive milliseconds to support ready reserves, or `undefined`.                                                                                                                                                                                   |
| `notePreparedDemand({ leaseId, profile }, { preparationKey, demandAtMs })`                    | Record demand for the exact image generation that lease used. Metadata only. Leave a newly captured image's demand unset until this call.                                                                                                          |
| `resolvePreparedRepositorySnapshot(leaseId, baseCommit)`, `listPreparedRepositorySnapshots()` | Optional. Match prepared repository artifacts to snapshots. Listing includes snapshots and outstanding allocation holds; unreferenced artifacts are retired.                                                                                       |

- Scripts and uploads never receive the GitHub credential. Private sources are
  transferred as a verified Git pack.
- Honor a returned `captureRequired: true` even when an older image has the same
  commit, except during `refreshPreparedProject`. `captureSkipped` is not fatal.
- A prepared-workspace lease must return `sharedHost: false`; `true` or omission
  is rejected.
- Never switch images when replaying an operation, and keep checkpoint references
  until release is confirmed. Settle or recover an uncertain capture before enrollment.
- Declared setup failures reject a refresh. A failed detected dependency install
  is best effort.

#### SSH and desktop leases

SSH endpoints use a `SecretRef` for `keyRef`, never inline key material, and a
`hostKey` from trusted provisioning output as exactly `algorithm base64`, without
a hostname or comment. Core pins `hostKey` and never trusts a key from the first
connection. `fallbackPorts` lists up to 10 ordered, unique ports from 1 through
65535, excluding the primary `port`. Set `sharedHost: true` when the SSH account
also owns unrelated processes, and repeat it from `inspect`. A shared host must not be stopped or unpaired just
to release its lease.

`WorkerLease.desktop` is optional, reported from `provision`, and cannot be added
to a live lease:

```ts
{ protocol: "rfb"; port: number; passwordFilePath?: string; username?: string; allowsResize?: boolean; apps?: WorkerDesktopApp[] }
```

- `passwordFilePath` is an absolute POSIX or Windows path on the worker. The
  password is never stored on the Gateway. `username` names a lease-owned ARD
  account and requires a node lease.
- `allowsResize: false` prevents virtual-display resizing.
- `WorkerDesktopApp` is `{ id: "browser"; executablePath: string; args?: string[]; cdpPort: number }`
  or `{ id: "terminal"; executablePath: string; args?: string[] }`. Use at most
  eight entries with unique ids, absolute paths, and CDP ports from 1 through 65535. Unknown ids and fields are rejected.
- `args` run without a shell: at most 32 arguments, 4 KiB each, 8 KiB total, NUL-free.

#### Retained worker disks

The optional retained lifecycle uses the `WorkerRetentionPolicy`,
`WorkerRetentionOperation`, and `WorkerRetentionObservation` types from
`openclaw/plugin-sdk/plugin-entry`. Provision, inspect, and destroy inputs carry
`retention?: WorkerRetentionPolicy`: version `1`, an immutable `ownerBinding`, and
finite positive `computeWindowSeconds`. Keep the policy unchanged on every retry.
Retention requires the original `WorkerResourceReceipt` and cannot adopt a
replacement disk.

Providers may implement `setRetainedState({ leaseId, profile, resourceReceipt,
retention, operation, assertCurrent, signal? })`. The operation has `id`, `action`
(`pause` or `resume`), and `expectedClaimRevision`. Return an observation with
`claimRevision`, `state`, `computeExpiresAtMs`, and an optional operation with phase
`pending` or `observed`. After an uncertain reply, retry the same operation.

`inspect` returns `retention?: WorkerRetentionObservation`. Report `active` only for a
verified `running` observation inside the compute window. `suspended`,
`transitioning`, `expired`, and `unavailable` are `dormant`. Throw on malformed or
mismatched evidence. Activity never extends the compute window, and compute expiry
never authorizes disk deletion.

### Embedding providers

List providers registered with `api.registerEmbeddingProvider(...)` in
`contracts.embeddingProviders`. Memory search uses the same providers.

Bundled providers can receive an optional `acquireLocalService` hook. Forward the
caller's signal, observe readiness through `onReadinessWait`, and release the lease
when the request settles.

Type `batchEmbed(...)` with `EmbeddingProviderBatchRuntime` from
`openclaw/plugin-sdk/embedding-provider-runtime-contract`. Batches are per file
unless the runtime sets `sourceWideBatchEmbed: true`, which lets the host combine
chunks from several files and sources. Return one embedding per input chunk in
`batch.chunks` order, or omit the flag if you cannot preserve order. Adapters that
upload JSONL must split jobs before both their upload-size and request-count caps.

## Versioned decision data

`openclaw/plugin-sdk/decisions` provides V2 data types and pure validation and
conversion helpers. A validated result is never permission to act.

`DecisionContentV2` accepts text, JSON, stable-ID lists, or one inline attachment.
For `image`, `audio`, `video`, or `document`, send a base64 `dataUri` and optional
`text`. PDFs use `type: "document"` with MIME type `application/pdf`. The host
accepts up to 4 MiB of decoded media, subject to any stricter provider limit.
Declare text and image in `inference.decision.input`. For other attachments, set
the `audio`, `video`, or `document` flag in `inference.decision.mediaInput`.
Answers keep explicit Boolean decisions separate from P(true), and can carry
nullable choices, fractional scores, sort/tag results, per-question errors, and
reported usage. Missing estimates and costs stay missing.

| Helper                                                                                       | Use                                                                                                                                                             |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validateDecisionBatchV2`, `validateDecisionResultV2`                                        | Check bounded data. Validate inputs with `validateDecisionBatchV2(batch, { capabilities })`. Result validation accepts the route's answer capabilities.         |
| `decisionBatchV1ToV2`, `decisionBatchV2ToV1`, `decisionResultV1ToV2`, `decisionResultV2ToV1` | Lossless conversion. Unrepresentable data returns `undefined`; malformed batch input throws `DecisionContractError`.                                            |
| `isDecisionBatchV1Representable(batch)`                                                      | Returns `false` for unsupported kinds, explicit JSON scalars, or V1 limits such as 256 questions. Malformed input throws `DecisionContractError`.               |
| `encodeSystemOneQuestions`, `decodeSystemOneResponse`                                        | System One codec. Boolean questions are sent as native `noul`. Always call `validateDecisionResultV2(batch, candidate, capabilities)` on the decoded candidate. |

## Prepared decision execution (contract version 2)

Register `DecisionProviderV2` with `contractVersion: 2` and the provider ID
declared in `contracts.decisionProviders`. Supply its normal provider definition
in the registration's `provider` field, or register that provider first from the
same plugin.

Declare decision capabilities under
`modelCatalog.providers.<id>.models[].inference`. Set `chat: false` for typed-only
models; they stay out of conversational pickers and need no context window or
token cost. V1 `decisionModels` manifest input is normalized into this catalog.

Consumers call `api.runtime.decisions.evaluateV2(batch, options)` with the same
purpose, rubric version, deadline, signal, and model selection as V1. Optional
`reasoning` must match the model's declared modes. An explicit `@profile`
selection never falls through to another account.

- V2 providers receive prepared model and auth facts and a required
  `isAdmissible()` predicate. Check it when the request starts, after a queue wait,
  and before a retry. False closes the request.
- Native token and USD observations are recorded once when diagnostics are enabled,
  even for unrepresentable V1 answers. Explicit USD costs (including zero) override
  estimates; unknown pricing stays unknown.

The core `decision_evaluate` tool uses V2 execution. Omit `contractVersion` for
the Boolean/Choice/Score input shape, or set `contractVersion: 2` for the
[tagged state shapes](#versioned-decision-data) and the route's native question
types. Box questions require image state and return normalized `top`, `bottom`, `left`, and `right`
edges; check presence with a separate Boolean question.

V1 callers receive V2 answers with V2-only fields omitted. Answers lacking V1's
required probabilities, abstentions, and unsupported inputs still return
`unsupported-input`. V2 replies and standalone lossless converters stay unchanged.

For HTTP adapters, use `createProviderCredentialMatcher` from
`openclaw/plugin-sdk/provider-http` with the complete request metadata to detect
credentials reflected in the response. Release the response and transport before you
settle.

<a id="provider-implementation-boundaries" />

## Decision models (contract version 1)

Start with [Decision models](/concepts/decision-models) for model choices,
configuration, and rubric examples. This section defines the SDK contract.

`api.registerDecisionProvider({ id, contractVersion: 1, isReady, evaluate })`
registers an optional decision provider. Declare the ID in
`contracts.decisionProviders`; duplicates are rejected. Registration and optional
`isReady()` must be local, synchronous, and network-free. Import types from
`openclaw/plugin-sdk/decisions`.

Consumers call `api.runtime.decisions.evaluate(batch, { agentId?, purpose, priority?, rubricVersion, timeoutMs, signal, assertCurrent? })`.
Pass `assertCurrent` when the batch carries data under a revocable grant: the host
calls it before preparation, at every dispatch and retry, and before completion,
and a throw stops the call.

State and rubric entries are finite JSON in plain objects and arrays. Custom
prototypes, serialization hooks, and getters are rejected. The host validates the
whole batch atomically:

| Answer  | Contract                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------- |
| Choice  | Keeps every label and probability. The chosen label is the provider's decision and need not have the largest probability. |
| Score   | Fractional zero-based position within the rubric, with index-aligned probabilities.                                       |
| Boolean | `probabilityTrue`.                                                                                                        |

Probabilities are finite values in [0, 1] with positive total mass and need not
sum exactly to one. Provider confidence is not calibrated correctness.

Set `agents.defaults.decisionModel` to an explicit `provider/model` reference.
Unset or empty means off. `agents.entries.<id>.decisionModel` overrides it; an
empty agent value disables decisions for that agent. There is no fallback to the
conversational model. Evidence sent to the provider may incur its usage charges.

The [ONNX plugin](/plugins/onnx) supplies local classifiers. The
[TypeSafe AI plugin](/plugins/typesafe) supplies hosted and local models.

### Calling from a third-party plugin

`api.runtime.decisions.evaluate` lets a plugin use the host-configured provider
without its SDK, API key, or a provider registration. The operator must enable the
provider plugin and select `agents.defaults.decisionModel` or an agent override.
Get permission in your plugin before you send evidence. Do not start background
collection or spending only because credentials exist.

The host applies `allowedCompletionModels` from
`plugins.entries.<consumer-id>.llm`. An empty or invalid-only list denies all
models; `["*"]` permits any. Omitting `agentId` selects the global decision model.
`allowAgentIdOverride`, `allowModelOverride`, `allowedModels`, and the agent's
`modelPolicy.allow` do not affect decisions. Authorization failures throw.

Call from a live plugin tool, hook, or other owned operation, with its signal:

```ts
const outcome = await api.runtime.decisions.evaluate(
  {
    state: { message: "Can you help me with this?", directlyAddressed: true },
    questions: {
      respond: {
        type: "boolean",
        instructions: "Is this message asking the assistant to respond?",
        criteria: {
          true: "The message asks the assistant to respond",
          false: "The message does not ask the assistant to respond",
        },
      },
    },
  },
  {
    agentId, // The agent that owns this operation; omit only for global-default selection.
    purpose: "example-plugin.response-eligibility",
    rubricVersion: "1",
    timeoutMs: 1500,
    signal,
  },
);
```

An `ok` outcome contains validated answers, model, and usage. It is evidence, not
permission to act. An `unavailable` outcome carries a reason for your fallback. Do not
start a fallback after cancellation.

Limits and failure behavior:

| Topic                            | Behavior                                                                                                                                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capacity                         | At most four requests, no queue. A cancelled request keeps its slot until the provider finishes.                                                                                              |
| Deadline                         | 30-second maximum. `timeoutMs` includes preparation.                                                                                                                                          |
| `priority`                       | Defaults to `"requested"`. `"optional"` returns `overloaded` when three requests are in flight.                                                                                               |
| Circuit                          | Three transport, rate-limit, or invalid-response failures open a ten-second circuit; recovery admits one trial. Authentication failures do not open it. Retry-After is bounded to one minute. |
| Retries                          | No host retries or health checks.                                                                                                                                                             |
| Unsupported input or route       | Returns `unavailable`, for example `unsupported-input` for an explicit `reasoning: "on"`.                                                                                                     |
| Model profile mismatch           | The promise rejects if the profile is unknown, excludes decisions, or requires unsupported behavior.                                                                                          |
| Cancellation or closed authority | Rejects. Do not start a fallback.                                                                                                                                                             |

Providers receive the selected `model` and optional `agentId`. If yours calls an
external service, call `context.isAdmissible()` when the request starts, after a
queue wait, and before a retry. Stop when it returns false. Honor the abort signal.

Declare credentials with `configContracts.secretInputs` and SecretRefs.
`getPreparedPluginSecretInput(pluginId, path)` from
`openclaw/plugin-sdk/secret-input-runtime` reads a prepared value; it never resolves a
reference or reads environment credentials. Call it only during a request, treat a
missing value as unavailable, and do not keep a value across a reload. Refresh with
`secrets.reload`.

`plugins.inspect` reports configuration, readiness, last success, usage, latency,
and unavailable counts. For V1, `credentialReady: true` means `isReady()` confirmed
credentials; `false` means unconfirmed or unavailable. V2 omits `credentialReady`.
Omitting `isReady()` leaves evaluation eligible; returning `false` blocks it.
`callable` reports current admission, not guaranteed success.

For discovery, declare
`modelCatalog.providers.<id>.models[].inference.decision`, owned by
`contracts.decisionProviders`. The Control UI Decision picker reads
`models.list.decisionModels`, and models with `inference.chat: false` stay out of
conversational pickers. See the
[manifest reference](/plugins/manifest/capabilities#decision-models-reference) for
the descriptor fields.
