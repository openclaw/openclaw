---
summary: "Speech, realtime transcription, realtime voice, and media understanding provider capabilities"
read_when:
  - You are adding text-to-speech to a provider plugin
  - You are implementing realtime transcription or realtime voice
  - You need the realtime voice mark, tool-result, and delegation contract
  - You are registering a media understanding provider
title: "Provider voice capabilities"
sidebarTitle: "Voice and audio"
---

Audio-side capabilities a provider plugin can register alongside text
inference. Part of the [Building provider
plugins](/plugins/sdk-provider-plugins) guide.

## Voice and audio capabilities

Register each capability inside `register(api)` alongside your existing
`api.registerProvider(...)` call. Pick only the tabs you need:

<Tabs>
  <Tab title="Speech (TTS)">
    ```typescript
    import {
      assertOkOrThrowProviderError,
      postJsonRequest,
    } from "openclaw/plugin-sdk/provider-http";

    api.registerSpeechProvider({
      id: "acme-ai",
      label: "Acme Speech",
      defaultTimeoutMs: 120_000,
      isConfigured: ({ config }) => Boolean(config.messages?.tts),
      synthesize: async (req) => {
        const { response, release } = await postJsonRequest({
          url: "https://api.example.com/v1/speech",
          headers: new Headers({ "Content-Type": "application/json" }),
          body: { text: req.text },
          timeoutMs: req.timeoutMs,
          fetchFn: fetch,
          auditContext: "acme speech",
        });
        try {
          await assertOkOrThrowProviderError(response, "Acme Speech API error");
          return {
            audioBuffer: Buffer.from(await response.arrayBuffer()),
            outputFormat: "mp3",
            fileExtension: ".mp3",
            voiceCompatible: false,
          };
        } finally {
          await release();
        }
      },
    });
    ```

    Use `assertOkOrThrowProviderError(...)` for provider HTTP failures so
    plugins share capped error-body reads, JSON error parsing, and
    request-id suffixes. Pass `{ requestHeaders: headers }` as its third
    argument when requests carry credentials: this redacts reflected header
    values before error details and metadata are retained. Pass the same
    option to `readProviderJsonResponse(...)` to omit unsafe parser excerpts.
    For provider-specific failure payloads, use
    `redactProviderResponseErrorText(text, headers)` or the bounded
    `readProviderResponseErrorText(response, limitBytes, headers)` helper
    from the same SDK entrypoint.

    If your speech provider accepts request model aliases that differ from its
    resolved config keys, implement `resolveModelOverride(overrides)`. Reuse the
    same pure, synchronous resolver in synthesis: return the non-empty model
    selected from the request, or `undefined` when the request does not override
    the configured model. Preserve your alias precedence and blank-value rules;
    do not perform I/O or inspect credentials in this hook. The retry loop uses
    this decision before readiness and synthesis preparation to keep a displaced
    configured fallback available, even when the pin names the same model.
    Without the hook, a non-empty request `model` or `modelId` counts as an
    override only when the resolved config has a non-empty value at that key.

  </Tab>
  <Tab title="Realtime transcription">
    Consumers can pass candidate provider IDs as the optional second argument
    to `listRealtimeTranscriptionProviders(cfg, providerIds)`. This discovers
    providers named in plugin-local config without broadening the active
    registry or bypassing plugin enablement and allow/deny policy.

    Set `local: true` for transcription on the Gateway host or `local: false`
    for a cloud service. Omit `local` if the location varies or is unknown.
    Settings → Talk shows a **Local** or **Cloud** badge only for a declared
    location. Set `apiKeyRequired: true` if the provider requires an API key.
    These hints do not change routing or readiness. Listing an alternative in
    Settings does not set `selectedExplicitly` on its `isConfiguredAsync` check.
    Providers that only check saved keys for explicit selections can show setup
    guidance until the user selects them and the Gateway checks that route.

    Talk can check dictation and realtime voice readiness at the same time,
    even when one plugin provides both. Do not rely on either check running
    first. If both checks initialize the same client, share the in-flight
    initialization promise so they do not start it twice.

    Prefer `createRealtimeTranscriptionWebSocketSession(...)` - the shared
    helper handles proxy capture, reconnect backoff, close flushing, ready
    handshakes, audio queueing, and close-event diagnostics. Your plugin
    only maps upstream events.

    ```typescript
    api.registerRealtimeTranscriptionProvider({
      id: "acme-ai",
      label: "Acme Realtime Transcription",
      isConfigured: () => true,
      createSession: (req) => {
        const apiKey = String(req.providerConfig.apiKey ?? "");
        return createRealtimeTranscriptionWebSocketSession({
          providerId: "acme-ai",
          callbacks: req,
          url: "wss://api.example.com/v1/realtime-transcription",
          headers: { Authorization: `Bearer ${apiKey}` },
          onMessage: (event, transport) => {
            if (event.type === "session.created") {
              transport.sendJson({ type: "session.update" });
              transport.markReady();
              return;
            }
            if (event.type === "transcript.final") {
              req.onTranscript?.(event.text);
            }
          },
          sendAudio: (audio, transport) => {
            transport.sendJson({
              type: "audio.append",
              audio: audio.toString("base64"),
            });
          },
          onClose: (transport) => {
            transport.sendJson({ type: "audio.end" });
          },
        });
      },
    });
    ```

    Forward the optional synchronous `assertCurrent` callback with the other
    request callbacks. It checks the caller's current authority, not just the
    authority held when audio was queued. The WebSocket session helper checks
    it before opening a connection, sending frames, and graceful finalization.
    If it throws, the helper discards queued audio and aborts without calling
    `onClose`. Custom transports must enforce the same checks at their I/O
    boundaries, including reconnects. Callers that omit the callback retain
    the existing session behavior.

    Batch STT providers that POST multipart audio should use
    `buildAudioTranscriptionFormData(...)` from
    `openclaw/plugin-sdk/provider-http`. The helper normalizes upload
    filenames, including AAC uploads that need an M4A-style filename for
    compatible transcription APIs.

    `requireTranscriptionText(value, message)` validates the response transcript
    and trims whitespace. An empty string represents audio without detected
    speech and is returned unchanged; the media runner records a nonfatal skip.
    Missing or non-string values still throw with the supplied message.

    Official plugins can use the private `blob-runtime` helper
    `bufferToBlobPart(buffer)` for other multipart uploads. Pass it directly to
    `new Blob(...)` to preserve the Buffer range without an intermediate copy;
    shared backing is copied when needed. Construct the Blob before awaiting
    other work so it snapshots the bytes immediately.

  </Tab>
  <Tab title="Realtime voice">
    Consumers can pass candidate provider IDs as the optional second argument
    to `listRealtimeVoiceProviders(cfg, providerIds)`. Omit the argument for
    ordinary catalog discovery; per-call candidates do not change that catalog.
    Automatic realtime voice and Voice Call transcription selection uses declared alias config as
    defaults, with earlier aliases preferred and primary-provider values taking precedence.
    An explicitly selected alias still overrides primary-provider config without inheriting
    settings from other aliases.

    `resolveConfig` receives optional host context alongside `cfg` and `rawConfig`:
    `agentId`, `surface` (`browser-session`, `gateway-relay`, or `bridge`),
    `autoRespondToAudio`, and `requiredCapabilities.supportsVideoFrames`. Use this
    context to choose account- and session-compatible defaults while preserving
    explicit models. An omitted surface retains bridge behavior. Browser session
    creation supplies `supportsVideoFrames: true` for camera-capable callers and
    `false` for audio-only callers; catalog discovery leaves the requirement
    unspecified. OpenAI selects GPT-Live by account unless the caller requires
    video or manual responses. Talk sets `autoRespondToAudio: false`
    when Gateway relay policy controls responses. `talk.catalog` resolves the
    provider's discovery default for the configured Talk agent and provider
    settings, excluding an explicit model; readiness and capabilities use the
    effective model overrides. Within one catalog request, the selected realtime
    provider's resolved configuration, readiness, and capabilities are reused for
    its catalog entry. Each new request checks availability again.
    Consumers adding a new transport without changing existing model defaults
    can pass `useProviderDefaultModel: true` to
    `resolveConfiguredRealtimeVoiceProvider(...)`. This fills an absent model
    from the selected provider's `defaultModel` before surface-specific
    resolution; explicit configured models and request overrides still win.
    Optional `talk.catalog` inputs `provider` and `model` resolve capabilities
    for a specific realtime launch without changing saved configuration.
    Gateway audio consumers select the `gateway-relay` surface and use the
    `capabilities` returned by `resolveConfiguredRealtimeVoiceProvider(...)`.
    That result binds configuration, authentication readiness, and capabilities
    to the same provider-normalized model. Browser callers also pass their
    negotiated `clientControl` to resolution. Carry the resolved capabilities
    into `resolveRealtimeVoiceSessionPolicy(...)` and the shared bridge/session
    harness instead of reading the provider's static capability defaults.
    Catalogs can still use `resolveRealtimeVoiceProviderCapabilities(...)`
    when inspecting a candidate without creating a session. For example,
    GPT-Live owns agent delegation and interruption but does not support
    host-enforced wake-name gating, even though GA OpenAI Realtime does.

    ```typescript
    api.registerRealtimeVoiceProvider({
      id: "acme-ai",
      label: "Acme Realtime Voice",
      capabilities: {
        transports: ["gateway-relay"],
        inputAudioFormats: [{ encoding: "pcm16", sampleRateHz: 24000, channels: 1 }],
        outputAudioFormats: [{ encoding: "pcm16", sampleRateHz: 24000, channels: 1 }],
        supportsBargeIn: true,
        handlesInputAudioBargeIn: true,
        supportsToolCalls: true,
      },
      isConfigured: ({ providerConfig }) => Boolean(providerConfig.apiKey),
      createBridge: (req) => ({
        // Set this only if the provider accepts multiple tool responses for
        // one call, for example an immediate "working" response followed by
        // the final result.
        supportsToolResultContinuation: false,
        connect: async () => {},
        sendAudio: () => {},
        setMediaTimestamp: () => {},
        handleBargeIn: () => {},
        submitToolResult: () => {},
        acknowledgeMark: () => {},
        close: () => {},
        isConnected: () => true,
      }),
    });
    ```

    Declare `capabilities` so `talk.catalog` can expose valid modes,
    transports, audio formats, and feature flags to browser and native Talk
    clients. Implement `handleBargeIn` when a transport can detect that a
    human is interrupting assistant playback and the provider supports
    truncating or clearing the active audio response.
    Set `bridge.outputAudioMode: "continuous"` for streams without response
    boundaries, such as GPT-Live. Hosts then play short audio immediately,
    accept new audio after a provider clear, and leave interruption to the
    provider. Omit `handleBargeIn` and report `supportsBargeIn: false` for this
    mode; incoming audio already drives native interruption. Omission of
    `outputAudioMode`, or `"response"`, retains response-based playback.
    The shared session and harness reject host interruption for continuous
    streams or `supportsBargeIn: false`, including fallback output clears.
    Explicit session stop remains a separate operation. Transports must keep
    participant audio available to the provider; microphone input that includes
    injected assistant output must be isolated before enabling this behavior.
    Shared browser-meeting adapters capture remote playback separately from
    native virtual-microphone injection for that purpose.

    Set `bridge.announcesResponseStart: false` when a response-based provider
    never sends `response.created`, such as Google Live. The Gateway relay then
    lets the first output or tool call after a finished response start the next
    one, even without participant input in between. Output of a cancelled
    response stays suppressed until the provider reports its end.

    Set `bridge.pacesInputAudio: true` when the provider buffers incoming PCM
    at its sample rate and supplies silence between microphone writes. This
    prevents transports such as Discord from appending an extra silence burst
    at each capture boundary. GPT-Live Gateway WebRTC and WebSocket PCM bridges
    share that input clock; closing the bridge stops it. Public GPT-Live
    WebSocket input in mono G.711 mu-law at 8 kHz instead follows the carrier's
    cadence. It drains retained capture at session readiness and forwards later
    frames without an additional clock or injected silence.
    When native audio events identify an item, pass that identity alongside
    PCM as `req.onAudio(audio, { itemId })`; omit
    metadata for transports without native item IDs. If supplied,
    `req.getPlaybackState()` returns retained items in playback order with
    cumulative, item-relative `audioEndMs`; queued items have zero duration.
    Snapshot these offsets before clearing output and synchronize discarded
    output using the provider's native cancellation and truncation semantics.
    An empty snapshot means no retained audio, even if a new response is
    generating. Hosts without playback measurements omit the callback and
    keep the existing media-timestamp and playback-mark contract.

    After emitting PCM, providers can call `req.onMark?.(name, acknowledge)`
    with an acknowledgment callback bound to that exact provider connection.
    The callback must reject replaced connections and retired marks, while
    remaining valid if a newer response starts before older playback drains.
    Transports invoke scoped callbacks in order after consuming the associated
    PCM, not when receiving or encoding it. Cancellation and failure retire
    provider mark ownership separately; discarded PCM is never reported as played.
    The existing `onMark(name)` and `bridge.acknowledgeMark(name)` contract
    remains available to remote transports and installed providers. Discord
    retains immediate acknowledgments for those legacy unscoped marks.
    `onEvent` observes diagnostic events. OpenAI and xAI report outbound
    frames after submitting them to the local socket; the callback neither
    acknowledges remote receipt nor vetoes the frame. Control requested
    inside an observer runs after that frame.
    `submitToolResult` may return `void` for synchronous submission, or a
    `Promise<void>` for an asynchronous completion boundary the provider
    bridge can expose. Gateway relay sessions wait for that promise before
    confirming a final result or clearing the linked run; reject it when
    submission fails.
    `close` may return `void` for synchronous disposal or a `Promise<void>`
    that settles after provider finalization and resource cleanup. Stop audio,
    tool, and delegation admission immediately. Final transcript callbacks may
    drain until completion; consumers must await it before sealing transcript
    queues or reporting logical session closure. Report the provider's terminal
    reason through `onClose`, and reject the promise on cleanup failure. The
    session facade preserves synchronous disposal. Once the provider returns
    a promise, repeated closes return the same pending completion. Reentrant
    close calls during the provider invocation are no-ops; terminal callbacks
    must not wait for their own disposal.

    Continuous mono PCM16/24 kHz bridges may implement
    `setAudioOutputPort(output)` to bind a worker-owned playback sink before
    connecting. `RealtimeVoiceAudioOutputPort` carries a transferable Node
    `MessagePort` and a shared close fence: its first `Int32` is `0` while
    open and permanently `1` after revocation. With this sink bound, send
    PCM and clear events through the port instead of `onAudio` and
    `onClearAudio`; keep transcripts, delegation, and lifecycle callbacks on
    the host. `createRealtimeVoiceAudioPortSender` provides a bounded queue,
    copied buffer ownership, one outstanding audio message, and ordered
    clears. A receiver may send `{ type: "flush", marker }`; the sender replies
    with `{ type: "flushed", marker }` only after its queued and outstanding
    PCM has been acknowledged, including when there was no audio. A newer flush
    marker supersedes an older pending marker. This is local sink admission,
    not proof of audible playback or future provider silence. Consumers use it
    to order control-plane completion behind already-submitted media.
    The receiver acknowledges audio with `{ type: "ack" }`, checks
    the fence before accepting audio, and closes its playback resources when
    the port closes. Do not use this path to bypass host response or
    wake-name admission. The sink owner revokes the fence before asynchronous
    teardown so queued audio cannot enter a replacement call.

    Bundled lazy providers use `createLazyRealtimeVoiceBridgeLifecycle` from
    the private-local `openclaw/plugin-sdk/realtime-voice-provider` surface
    to own loading, callback fencing, and awaited disposal. It claims a
    generation before calling the provider factory, so synchronous callbacks
    can close or replace a bridge before the factory returns it. Provider
    modules retain their input queues, readiness policy, authentication, and
    reconnect behavior; module caching stays with the lazy-runtime helpers.

    WebSocket voice bridges can use `RealtimeVoiceWebSocketTransport` from
    that same private-local surface. It shares socket startup, capture, sends,
    reconnect scheduling, and terminal cleanup over a supplied
    `RealtimeVoiceSessionLifecycle`. Providers retain credentials, socket
    construction, session initialization, event handling, and replay policy.

    That private-local surface also exports the host's internal browser-session
    request, capability, and provider API types. Official plugins should import
    those types instead of redeclaring the process-private hook contract. These
    type-only imports do not load the host's session or provider registry runtime.

    Set `supportsToolResultSuppression: false` when the provider cannot
    honor `options.suppressResponse`. OpenClaw then avoids suppression for
    internal forced-consult and cancellation results, and rejects direct
    suppressed-result requests instead of silently starting a response.
    Consumers of `createRealtimeVoiceBridgeSession` may likewise return a
    promise from `onToolCall`; synchronous throws and rejections are routed
    to the session's `onError` callback.
    The host may pass `sendUserMessage(text, { toolChoice })` while the
    response state is idle to force one named function for that response;
    later responses return to the session's configured tool choice.
    Set `handlesInputAudioBargeIn` when the provider owns interruption from
    incoming audio. Forward provider buffer-clear events through
    `onClearAudio("barge-in")` when available; continuous providers can stop
    speaking without a separate clear event. Hosts must not invent a local
    interruption for those providers. Response-based providers that omit the
    flag use OpenClaw's local input-audio fallback detection.

    A browser-session request's `clientControl: { owner: "gateway" }`
    records explicitly negotiated server-owned control. The request type
    requires `gatewayControl.bindControl` with that claim; requests without
    it retain the legacy callback shape. The presence of
    `gatewayControl` callbacks alone is not that negotiation: native
    delegation can also use them for lifecycle handling while the browser
    retains its data channel and transcript reporting.

    For negotiated control, keep vendor authentication and signaling
    private, bind supported `submitToolResult` and `sendUserMessage`
    commands with `gatewayControl.bindControl(...)`, and forward provider
    readiness, transcripts, and terminal events through the supplied
    callbacks. Bind instance methods to their receiver. A sideband does not
    need to invent media methods or create another audio peer.
    `bindBridge(fullBridge)` remains available for the stable 2026.8.1 SDK
    contract and is removed only with a versioned SDK break. The Gateway
    remains the owner of tool policy and run lifecycle; never infer control
    ownership from a model name or duplicate client-owned transcript writes.

    Bridge requests and negotiated browser `gatewayControl` may provide
    `handleDelegationInput(rawText, respond): "control" | "consult"`.
    Invoke this synchronous, side-effectful admission hook on native delegation
    input before consuming transcript context, replacing pending work, or
    aborting an active consultation. Only `consult` permits task fallthrough.
    A `control` result consumes the request, including refusal or failure; do
    not launch a task or send a task receipt. Status and cancellation are
    controls even while idle; redirects and follow-ups require call-owned work.
    Ordinary idle requests still fall through to consultation.

    The host prepares delegation ownership from the resolved
    `handlesAgentConsult` capability, not `supportsToolCalls: false` or callback
    presence. In this mode, finalized transcripts only update history and
    observability. Tool-capable, unspecified, and tool-less nondelegating
    providers retain their existing transcript behavior. Without the hook,
    retain the existing delegation and acknowledgment policy.

    `createRealtimeVoiceBridgeSession` forwards a host `runAgentConsult` to
    provider-owned delegation bridges and binds it to the admitted provider
    connection. The caller supplies its existing identity and tool-policy
    owner; Discord uses the originating speaker's normal agent route and
    permissions. Closure or connection replacement retires that callback's
    authority rather than transferring it to the next speaker or connection.

    The host binds steering authority to the actual admitted backend attempt
    after harness policy preparation. Backing agent harnesses forward the
    existing attempt fingerprint when registering their handle. Realtime voice
    providers do not calculate authority or copy a target fingerprint into
    incoming user input. Caller
    policy is projected by the host against the exact live registration, and
    closed or replaced owners refuse injection. Normal reply-owned attempts
    retain their original authority snapshot and concrete model route. A
    maintenance attempt that only borrows a reply operation for lifecycle
    management receives authority from its own prepared execution instead.
    Backend queues revalidate ownership after asynchronous input preparation,
    immediately before inserting a message or answering a pending question.

    Bind `respond(message)` to the incoming control delegation and exact
    call/transport instance. Submit at most once, consuming the response before
    the first send attempt; multiple wire chunks are one response. Do not retry
    it on send failure, target a newer delegation/socket, or deliver after
    close/detach. Cancellation may abort the backing task without invalidating
    its control reply. Keep delegation IDs and wire encoding inside the provider;
    independent host speech and task receipts use session context instead.
    Submission does not establish completion or audible delivery.

    The session facade admits this hook after bridge adoption, including before
    readiness, and fences actions and replies after closure. Callback failures
    are contained without task fallthrough. `onTranscript` retains its `void`
    callback contract, including assignable async handlers and close-time final
    transcript flushing.

    Providers with cumulative provisional transcripts can pass
    `{ textMode: "snapshot" }` as the fourth `onTranscript` argument. The gateway
    relay forwards it to the browser, which replaces the provisional text in place.
    Omit this metadata for incremental fragments. Publish one final per utterance
    at the provider's actual completion boundary, not for every provisional snapshot.

    A host `runAgentConsult` rejection named `AbortError` represents
    cancellation, even when the provider's own signal is still live. Do not
    turn it into a failed-task or retry reply. `TimeoutError` remains a
    failure. Closing a transport and canceling accepted host work are
    separate lifecycle operations.

    Gateway-relay clients express this choice with `talk.session.close`'s
    optional `disposition`: `"detach"` (the default) preserves accepted agent
    work when a transport closes, drops, or expires, while explicit `"abort"`
    cancels it. Check the `talk-session-close-disposition` capability before
    sending the field; older Gateways reject unknown fields and retain their
    legacy aborting close when omitted.
    On detachment, the original agent answers remain visible alongside any recorded
    speech; speech alone cannot prove which overlapping consults were delivered.
    Answers finishing after detachment are visible when first recorded. Already-hidden
    answers receive a new visible transcript entry, excluded from model context;
    closing Talk never rewrites the original transcript messages.

  </Tab>
  <Tab title="Media understanding">
    Media registrations should declare static capability metadata, not capture
    `api.config` to calculate capabilities. A provider can opt into
    `inheritConfiguredImageCapability: true` to add image support when the
    **current request's** configured provider models include an image input.
    The host projects this onto a fresh per-request provider without changing
    the registered object. Omission or `false` preserves existing behavior;
    this does not add a provider-specific image executor or bypass request auth.

    `sharedEntryCapabilities` optionally narrows inference for entries in
    `tools.media.models` that omit capabilities. Omission infers the provider's
    effective capabilities as before; `[]` infers none. A supplied list is
    intersected with effective capabilities, so it cannot grant unsupported
    capabilities. Explicit entry capabilities, CLI entries, and runtime
    overrides retain their existing precedence. For example, an audio provider
    with `inheritConfiguredImageCapability: true` and
    `sharedEntryCapabilities: ["image"]` preserves configured shared image
    entries without turning legacy shared chat entries into audio selection.

    Audio providers with their own credential and endpoint contracts can
    implement `transcribeAudioWithContext(request)`. The host calls it after
    loading each audio file. The request includes the audio bytes, filename,
    model, prompt, language, timeout, transport settings, configuration,
    agent directory, and selected profile. Resolve credentials for that call;
    do not retain credentials across attachment downloads. The host carries its
    request authority through the provider callback and checks it again in the
    guarded transport after DNS resolution and immediately before network dispatch.
    Use the host guarded transport for uploads; plugins do not receive or manage
    the admission callback.

    Return `{ ok: true, value: { text, model } }` after transcription. Return
    `{ ok: false, error }` only for authentication or configuration rejected
    **before uploading audio**. The host records that error and automatic
    selection may try the next provider or local backend. A `ProviderAuthError`
    with code `missing-provider-auth` leaves any automatic candidate unavailable
    without a failed-attempt record. Other returned errors are recorded as failed
    attempts. Upload and HTTP failures must throw: automatic selection then
    stops without sending the recording to another provider. Explicit model
    lists retain their authored fallback order.

    Return the model when known; otherwise the host retains the requested
    model in its result. `transcribeAudio` remains available for providers
    using host-owned API-key resolution and rotation.

    Providers can implement optional `isAudioConfigured(context)` to report
    audio readiness using their own credential and endpoint rules. It returns
    a boolean or `Promise<boolean>`. The exported `AudioTranscriptionConfigContext`
    includes configuration, profile selectors, model, agent/workspace directories,
    and effective base URL, headers, and request overrides; it contains no audio.
    Gateway Talk checks this hook before advertising or admitting file transcription.
    Share credential preparation with transcription, but resolve credentials again
    for the actual upload. Readiness does not authorize a later request.
    Without this hook, context providers retain their existing readiness behavior;
    providers using `transcribeAudio` retain host-owned credential checks.

    Bundled media providers can use `openProviderWebSocket(...)` from the
    private-local `openclaw/plugin-sdk/provider-http` entrypoint. Resolve
    request settings with `resolveProviderHttpRequestConfigWithOriginTrust(...)`
    first, then pass its `baseUrl`, `headers`, `dispatcherPolicy`,
    `allowPrivateNetwork`, and `trustConfiguredBaseUrlOrigin` alongside the
    WebSocket `url`.

    Configured proxy routes retain resolved target-address checks.
    Applicable ambient HTTP(S) proxies and OpenClaw-managed proxies retain
    their existing DNS delegation; `NO_PROXY` bypasses and `ALL_PROXY` alone
    do not disable target-address checks.

    Proxy connections use the shared Proxyline-backed Node agent. Prepared
    proxy DNS lookups and proxy TLS settings go through the `proxyConnect`
    option on `createNodeProxyAgent(...)`; target TLS remains separate.
    Proxyline owns pending proxy sockets, including cleanup before CONNECT
    completes, so providers do not need a separate proxy-agent dependency.

    - The promise resolves after network-policy and agent preparation,
      while the returned socket is still connecting. Attach `error`,
      `close`, and `open` handlers immediately; send frames after `open`.
    - `timeoutMs` covers DNS preparation, proxy CONNECT, and the WebSocket
      handshake as one connection deadline. The connection timer stops on
      `open`; the provider owns the remaining transcription deadline.
    - `signal` cancels preparation and remains active for the socket's
      lifetime. Closing or terminating the socket also cancels a pending
      proxy connection. Release the socket in the operation's cleanup path.
    - `maxPayloadBytes` limits each incoming message and defaults to 16 MiB.
      Compression is disabled. The provider owns audio buffering, frame
      pacing, protocol parsing, and transcript-size limits.

    ```typescript
    api.registerMediaUnderstandingProvider({
      id: "acme-ai",
      capabilities: ["image", "audio"],
      describeImage: async (req) => ({ text: "A photo of..." }),
      transcribeAudio: async (req) => ({ text: "Transcript..." }),
    });
    ```

    Local or self-hosted media providers that intentionally do not require
    credentials can expose `resolveAuth` and return `kind: "none"`.
    OpenClaw still keeps the normal auth gate for providers that do not
    explicitly opt in. Existing providers can keep reading `req.apiKey`;
    new providers should prefer `req.auth`.

    ```typescript
    api.registerMediaUnderstandingProvider({
      id: "local-audio",
      capabilities: ["audio"],
      resolveAuth: () => ({
        kind: "none",
        source: "local-audio plugin no-auth",
      }),
      transcribeAudio: async (req) => ({ text: "Transcript..." }),
    });
    ```

  </Tab>
</Tabs>
