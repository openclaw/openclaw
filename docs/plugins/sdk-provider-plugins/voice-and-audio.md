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

    A speech provider can implement `resolveSavedApiKey(ctx)` when its own speech-auth contract
    permits reuse of a saved API key. Shared preparation calls it only after native readiness fails,
    for a chosen provider or a supported configured voice-model reference, and only when no
    explicit `providerConfig.apiKey` is present. Return a key valid for the actual speech service
    and destination, or `undefined`. Use `resolveBoundSpeechApiKey({ cfg, provider, agentDir, baseUrl })`
    from `openclaw/plugin-sdk/speech-provider` to recover only the API-key profile bound to that
    Models connection, with `baseUrl` set to the actual speech destination. The helper requires the
    Models and speech base URLs to match before reading the saved key. It never chooses from auth
    order or falls back to another profile, a literal
    Models key or an environment key. Keep service and destination checks in the speech provider.
    The host supplies the returned key through `providerConfig.apiKey` and rechecks readiness once;
    native-ready providers bypass recovery. `selectedExplicitly` keeps its existing meaning.
    The OpenAI-compatible factory forwards this optional callback only for its canonical service
    endpoint; constructing a compatible provider does not itself authorize saved-key recovery.

    Use `assertOkOrThrowProviderError(...)` for HTTP failures. When requests carry credentials, pass
    `{ requestHeaders: headers }` as its third argument to redact reflected header values, and pass the same option to
    `readProviderJsonResponse(...)`. For provider-specific error payloads, use
    `redactProviderResponseErrorText(text, headers)` or
    `readProviderResponseErrorText(response, limitBytes, headers)`. All come from
    `openclaw/plugin-sdk/provider-http`.

  </Tab>
  <Tab title="Realtime transcription">
    | Registration hint      | Effect                                                                                                                          |
    | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
    | `local`                | `true` for transcription on the Gateway host, `false` for a cloud service. Shows a **Local** or **Cloud** badge in Settings → Talk. Omit it if unknown. |
    | `apiKeyRequired: true` | The provider needs an API key.                                                                                                  |

    Hints do not change routing or readiness. If a saved key is checked only after selection, `isConfiguredAsync` should
    check it only when `selectedExplicitly` is set; users then see setup guidance until they select the provider.
    Transcription and voice readiness checks can run at the same time, so share one client initialization.

    `listRealtimeTranscriptionProviders(cfg, providerIds)` finds candidates named in plugin config, within plugin
    allow/deny policy.

    Prefer `createRealtimeTranscriptionWebSocketSession(...)`. It handles proxies, reconnects, queueing, and close
    flushing; your plugin only maps upstream events.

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

    Forward the optional synchronous `assertCurrent` callback. The helper checks it before connecting, sending, and
    finalizing; if it throws, queued audio is discarded without calling `onClose`. Custom transports must do the same, including on reconnect.

    Batch STT helpers:

    - `buildAudioTranscriptionFormData(...)` from `openclaw/plugin-sdk/provider-http` builds multipart uploads and fixes
      filenames, such as AAC uploads that need an M4A-style name.
    - `requireTranscriptionText(value, message)` trims the transcript. An empty string means no speech; missing or
      non-string values throw.
    - `bufferToBlobPart(buffer)` (official plugins, private `blob-runtime`) goes directly to `new Blob(...)`. Construct the
      Blob before awaiting other work.

  </Tab>
  <Tab title="Realtime voice">
    `resolveConfig` receives `cfg`, `rawConfig`, and optional `agentId`, `surface` (`browser-session`, `gateway-relay`, or
    `bridge`, the default), `autoRespondToAudio`, and `requiredCapabilities.supportsVideoFrames`. Use them to choose
    compatible defaults, and preserve explicit models. For example, OpenAI selects GPT-Live by account unless the caller
    needs video or manual responses.

    Consumer helpers:

    - `listRealtimeVoiceProviders(cfg, providerIds)` optionally adds candidates for one call. Declared aliases supply
      defaults, earlier ones first; primary-provider values win. An explicitly selected alias overrides primary config.
    - `resolveConfiguredRealtimeVoiceProvider(...)` returns configuration, readiness, and `capabilities` for one model.
      Pass `useProviderDefaultModel: true` to fill an absent model from `defaultModel`. Browser callers also pass
      `clientControl`.
    - `resolveRealtimeVoiceSessionPolicy(...)` takes those resolved capabilities. Do not use the provider's static defaults.
    - `resolveRealtimeVoiceProviderCapabilities(...)` inspects a candidate without a session.
    - `talk.catalog` accepts `provider` and `model` to resolve capabilities for a specific launch.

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

    Declare `capabilities` so `talk.catalog` can expose valid modes, transports, audio formats, and features to clients.

    #### Interruption and playback

    | Setting                                     | Contract                                                                                                                                                                                                                              |
    | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `handleBargeIn`                             | Implement when the transport detects interruption and the provider can truncate or clear the active response.                                                                                                                         |
    | `handlesInputAudioBargeIn`                  | Set when the provider owns interruption from incoming audio. Forward buffer clears through `onClearAudio("barge-in")`. Without it, OpenClaw detects input audio locally.                                                              |
    | `bridge.outputAudioMode: "continuous"`      | For streams without response boundaries, such as GPT-Live. Omit `handleBargeIn` and report `supportsBargeIn: false`; host interruption is rejected. Isolate microphone input from injected assistant audio. Default: `"response"`. |
    | `bridge.outputAudioTargetMs`                | Browser Talk and Voice Call compact excess digital silence past this playout target, preserving voiced audio and playback marks.                                                                                                       |
    | `bridge.announcesResponseStart: false`      | The provider never sends `response.created`, such as Google Live. The first output after a finished response starts the next one.                                                                                                      |
    | `bridge.pacesInputAudio: true`              | The provider buffers PCM at its sample rate and supplies silence between writes, so transports add none.                                                                                                                              |

    #### Audio items and marks

    - Pass native item identity with `req.onAudio(audio, { itemId })`; omit it without native IDs.
    - `req.getPlaybackState()`, if supplied, returns retained items in playback order with cumulative `audioEndMs`. Read it
      before clearing output. Without it, use media timestamps and marks.
    - `req.onMark?.(name, acknowledge)` takes a callback bound to that provider connection. Reject replaced connections and
      retired marks. Transports call it after consuming the PCM. `onMark(name)` with `bridge.acknowledgeMark(name)` also
      works.
    - For cumulative provisional transcripts, pass `{ textMode: "snapshot" }` as the fourth `onTranscript` argument. Send one
      final per utterance, at the real completion boundary.
    - `onEvent` observes diagnostics. It does not confirm receipt.

    #### Tool results and close

    - `submitToolResult` may return `void` or a `Promise<void>` that the relay awaits before confirming a final result. Reject
      it when submission fails.
    - Set `supportsToolResultSuppression: false` when you cannot honor `options.suppressResponse`.
    - `sendUserMessage(text, { toolChoice })` can force one named function for one idle response.
    - `onToolCall` consumers may return a promise; errors go to `onError`.
    - `close` may return `void` or a `Promise<void>` that settles after cleanup. Stop audio, tool, and delegation admission
      immediately. Final transcripts may arrive until it settles. Report the reason through `onClose`, and do not wait for
      your own disposal in a terminal callback.

    #### Worker-owned audio output

    Continuous mono PCM16/24 kHz bridges may implement `setAudioOutputPort(output)`, called before connecting.
    `RealtimeVoiceAudioOutputPort` carries a transferable Node `MessagePort` and a shared close fence. The fence's first
    `Int32` is `0` while open and permanently `1` after revocation. Send PCM and clear events through the port instead of
    `onAudio` and `onClearAudio`; keep other callbacks on the host.

    `createRealtimeVoiceAudioPortSender` provides a bounded, ordered queue. The receiver replies `{ type: "ack" }`, and can
    send `{ type: "flush", marker }` to get `{ type: "flushed", marker }` once queued PCM is acknowledged. That does not prove
    audible playback. Revoke the fence before teardown. Host response and wake-name checks still apply to this path.

    #### Gateway-owned control

    A browser-session request with `clientControl: { owner: "gateway" }` asks for server-owned control. Rely on that field,
    not on the presence of `gatewayControl` callbacks or a model name. Keep vendor authentication private, bind
    `submitToolResult` and `sendUserMessage` with `gatewayControl.bindControl(...)`, and forward readiness, transcripts, and
    terminal events through the supplied callbacks. `bindBridge(fullBridge)` remains for the 2026.8.1 SDK contract and is
    removed only with a versioned SDK break.

    #### Delegation

    Bridge requests and `gatewayControl` may provide
    `handleDelegationInput(rawText, respond): "control" | "consult"`. Call it on native delegation input before consuming
    transcript context, replacing pending work, or aborting a consultation.

    - Only `consult` permits a task. `control` consumes the request, including refusal or failure.
    - `respond(message)` belongs to that delegation and call. Submit at most once, never retry, and never deliver after close.
    - Declare `handlesAgentConsult` for provider-owned delegation; finalized transcripts then only update history. The host
      does not infer it from `supportsToolCalls: false`.
    - `createRealtimeVoiceBridgeSession` forwards the host's `runAgentConsult`, bound to the current connection. A rejection
      named `AbortError` is cancellation, not a failed task. `TimeoutError` is a failure.

    Gateway-relay clients can pass `disposition` to `talk.session.close`: `"detach"` (the default) keeps accepted agent work,
    and `"abort"` cancels it. Check the `talk-session-close-disposition` capability first; older Gateways reject the field and
    always abort.

    #### Private helpers for bundled providers

    The private `openclaw/plugin-sdk/realtime-voice-provider` surface exports
    `createLazyRealtimeVoiceBridgeLifecycle` (loading, callback fencing, disposal), `RealtimeVoiceWebSocketTransport` (socket
    startup, sends, reconnects, and cleanup over a `RealtimeVoiceSessionLifecycle`), and browser-session types.

  </Tab>
  <Tab title="Media understanding">
    ```typescript
    api.registerMediaUnderstandingProvider({
      id: "acme-ai",
      capabilities: ["image", "audio"],
      describeImage: async (req) => ({ text: "A photo of..." }),
      transcribeAudio: async (req) => ({ text: "Transcript..." }),
    });
    ```

    Declare capabilities statically; do not compute them from `api.config`.

    | Member                                   | Contract                                                                                                                                                                                                                                                   |
    | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `inheritConfiguredImageCapability: true` | Adds image support when the current request's configured provider models accept images.                                                                                                                                                                     |
    | `sharedEntryCapabilities`                | Narrows inference for `tools.media.models` entries that omit capabilities. `[]` infers none. It cannot grant unsupported capabilities, and explicit entry capabilities win.                                                                                |
    | `transcribeAudio`                        | Audio transcription with host-owned API-key resolution and rotation.                                                                                                                                                                                       |
    | `transcribeAudioWithContext(request)`    | Audio with your own credential and endpoint rules. The request has the audio bytes, filename, model, prompt, language, timeout, transport settings, configuration, agent directory, and selected profile. Resolve credentials per call and use the host guarded transport. |
    | `isAudioConfigured(context)`             | Optional readiness check returning `boolean` or `Promise<boolean>`. `AudioTranscriptionConfigContext` contains no audio. Resolve credentials again for the upload.                                                                                        |

    `transcribeAudioWithContext` returns `{ ok: true, value: { text, model } }`. Return `{ ok: false, error }` only for auth or
    configuration rejected **before uploading audio**; automatic selection may then try the next provider. A
    `ProviderAuthError` with code `missing-provider-auth` skips the candidate without recording a failure. Upload and HTTP
    failures must throw, so the recording is not sent to another provider. Explicit model lists keep their fallback order.

    Local providers that need no credentials can return `kind: "none"` from `resolveAuth`. New providers should read
    `req.auth` instead of `req.apiKey`.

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

    Bundled media providers can use `openProviderWebSocket(...)` from the private `openclaw/plugin-sdk/provider-http`
    entrypoint. First call `resolveProviderHttpRequestConfigWithOriginTrust(...)`, then pass its `baseUrl`, `headers`,
    `dispatcherPolicy`, `allowPrivateNetwork`, and `trustConfiguredBaseUrlOrigin` with the WebSocket `url`. Target-address
    checks still apply with configured proxies, `NO_PROXY` bypasses, and `ALL_PROXY` alone.

    - The promise resolves while the socket is still connecting. Attach `error`, `close`, and `open` handlers immediately, and
      send after `open`.
    - `timeoutMs` covers DNS, proxy CONNECT, and the handshake. You own the transcription deadline after `open`.
    - `signal` stays active for the socket's lifetime. Release the socket in cleanup.
    - `maxPayloadBytes` limits each incoming message (default 16 MiB). Compression is disabled.

  </Tab>
</Tabs>
