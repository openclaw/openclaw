---
summary: "Speech, media understanding, image/video/music generation, web search, and media utilities"
read_when:
  - You are synthesizing speech or transcribing inbound audio
  - You are generating images, video, or music from a plugin
  - You need MIME detection, resizing, or QR helpers
title: "Plugin runtime media helpers"
sidebarTitle: "Media helpers"
---

Speech, media understanding, generation, web search, and the low-level media utilities. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference.

## FFmpeg command discovery

Use `resolveFfmpegBin` from `openclaw/plugin-sdk/media-runtime` to find FFmpeg.
It checks trusted system paths and throws an installation hint when FFmpeg is
unavailable.

## Media and generation namespaces

<AccordionGroup>
  <Accordion title="api.runtime.tts">
    Text-to-speech synthesis.

    ```typescript
    // Standard TTS
    const clip = await api.runtime.tts.textToSpeech({
      text: "Hello from OpenClaw",
      cfg: api.config,
    });

    // Telephony-optimized TTS
    const telephonyClip = await api.runtime.tts.textToSpeechTelephony({
      text: "Hello from OpenClaw",
      cfg: api.config,
    });

    // List available voices
    const voices = await api.runtime.tts.listVoices({
      provider: "elevenlabs",
      cfg: api.config,
    });
    ```

    `textToSpeechTelephony` uses core `tts` settings and returns a PCM buffer and sample rate. `listVoices` lists ordinary TTS voices by default. Pass `talk: true` with `cfg` and the active Talk provider to list voices for Talk playback.

    A provider can declare `localVoiceCatalog: true` when its Talk voice list is available offline. OpenClaw applies the active persona to the Talk settings and passes only the model, model ID, base URL and timeout to `listVoices`. The provider must use no credentials or network requests for this lookup. Other providers keep their existing voice lookup and authentication behavior. Talk playback still checks its credentials.

    Use `textToSpeechStream` for streaming synthesis. Pass an `AbortSignal` as `signal` to cancel a pending request. After a successful handoff, await `release()` when playback ends or stops.

    By default, a stream caller still receives a stream when a provider sets `preferBuffered` in `prepareSynthesis`. A caller that can play files may opt in with `allowBufferedFallback: true`. The runtime then skips that provider before synthesis and tries the remaining streaming candidates in configured order. With `disableFallback: true`, it checks only the primary provider. A skipped attempt reports `unsupported_for_streaming`.

    The caller owns file playback. If no stream is returned, the caller can request a file with `textToSpeech` using its chosen provider order. The stream API never starts a file request on its own. Discord Voice checks the primary stream first, then requests a file with normal provider fallback.

    `buildSystemPromptHintAsync(config, agentId?, options?)` returns the TTS prompt hint as `Promise<string | undefined>`. Older hosts may lack it; require an upgrade when it is absent. See the [async prompt preparation recipe](/plugins/sdk-migration/async-transcript-and-tts#tts-prompts).

  </Accordion>
  <Accordion title="api.runtime.mediaUnderstanding">
    Image, audio, and video analysis.

    ```typescript
    // Describe an image
    const image = await api.runtime.mediaUnderstanding.describeImageFile({
      filePath: "/tmp/inbound-photo.jpg",
      cfg: api.config,
      agentDir: "/tmp/agent",
    });

    // Prepare a capture limit before installing audio receive listeners.
    const budget = await api.runtime.mediaUnderstanding.resolveAudioInputBudget({
      cfg: api.config,
    });
    // budget.enabled is false when audio understanding is disabled. Otherwise,
    // budget.maxBytes includes the container header and covers the largest fallback.

    // Transcribe audio
    const { text } = await api.runtime.mediaUnderstanding.transcribeAudioFile({
      filePath: "/tmp/inbound-audio.ogg",
      cfg: api.config,
      mime: "audio/ogg", // optional, for when MIME cannot be inferred
    });

    // Describe a video
    const video = await api.runtime.mediaUnderstanding.describeVideoFile({
      filePath: "/tmp/inbound-video.mp4",
      cfg: api.config,
    });

    // Generic file analysis
    const result = await api.runtime.mediaUnderstanding.runFile({
      filePath: "/tmp/inbound-file.pdf",
      cfg: api.config,
    });

    // Structured image extraction through a specific provider/model.
    // Include at least one image; text inputs are supplemental context.
    // receiptImageBuffer is your own image bytes, not an SDK-provided value.
    const evidence = await api.runtime.mediaUnderstanding.extractStructuredWithModel({
      provider: "codex",
      model: "gpt-6-astra",
      input: [
        {
          type: "image",
          buffer: receiptImageBuffer,
          fileName: "receipt.png",
          mime: "image/png",
        },
        { type: "text", text: "Prefer the printed total over handwritten notes." },
      ],
      instructions: "Extract vendor, total, and searchable tags.",
      schemaName: "receipt.evidence",
      jsonSchema: {
        type: "object",
        properties: {
          vendor: { type: "string" },
          total: { type: "number" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["vendor", "total"],
      },
      cfg: api.config,
    });
    ```

    For a long-lived audio receiver, load `createAudioInputBudgetReader` from
    `openclaw/plugin-sdk/media-understanding-runtime` during setup and pass the
    runtime config reader. Call the returned function synchronously for each new stream and keep
    its result for that stream; a config reload applies to the next stream.

    Returns `{ text: undefined }` when no output is produced (e.g. skipped input).

    `describeImageFileWithModel(...)` describes an already-known image through a specific provider/model, bypassing the default active-model resolution that `describeImageFile(...)` uses.

  </Accordion>
  <Accordion title="api.runtime.imageGeneration">
    Image generation.

    ```typescript
    const result = await api.runtime.imageGeneration.generate({
      prompt: "A robot painting a sunset",
      cfg: api.config,
    });

    const providers = api.runtime.imageGeneration.listProviders({ cfg: api.config });
    ```

  </Accordion>
  <Accordion title="api.runtime.videoGeneration">
    Video generation, mirroring the image generation shape.

    ```typescript
    const result = await api.runtime.videoGeneration.generate({
      prompt: "A drone shot flying over a coastline at sunrise",
      cfg: api.config,
    });

    const providers = api.runtime.videoGeneration.listProviders({ cfg: api.config });
    ```

  </Accordion>
  <Accordion title="api.runtime.musicGeneration">
    Music generation, mirroring the image generation shape.

    ```typescript
    const result = await api.runtime.musicGeneration.generate({
      prompt: "An upbeat lo-fi track for a coding session",
      cfg: api.config,
    });

    const providers = api.runtime.musicGeneration.listProviders({ cfg: api.config });
    ```

  </Accordion>
  <Accordion title="api.runtime.webSearch">
    Web search.

    ```typescript
    const providers = api.runtime.webSearch.listProviders({ config: api.config });

    const result = await api.runtime.webSearch.search({
      config: api.config,
      args: { query: "OpenClaw plugin SDK", count: 5 },
    });
    ```

    Callers may pass a synchronous `assertCurrent` callback with `signal`. A
    search provider that does not use guarded HTTP requests must call the execution
    context's `assertCurrent` before each external side effect. Providers must not
    replace the callback or treat its absence as permission.

    Host callers can also pass `modelSelection: { provider, model, authProfileId? }`.
    A model-backed search provider for the same provider uses that model and
    profile; other search providers keep their configured selection. An explicit
    matching credential prevents fallback to another search provider.

  </Accordion>
  <Accordion title="api.runtime.media">
    Low-level media utilities.

    ```typescript
    const webMedia = await api.runtime.media.loadWebMedia(url);
    const mime = await api.runtime.media.detectMime({ buffer });
    const kind = api.runtime.media.mediaKindFromMime("image/jpeg"); // "image"
    const isVoice = api.runtime.media.isVoiceCompatibleAudio({ fileName: filePath });
    const metadata = await api.runtime.media.getImageMetadata(buffer);
    const resized = await api.runtime.media.resizeToJpeg({ buffer, maxSide: 800, quality: 85 });
    ```

    For a local `.diff` or `.patch` file whose bytes are all UTF-8 text, `loadWebMedia` reports `contentType: "text/x-diff"`. `detectMime` does not map these extensions.

    QR helpers are exported by `openclaw/plugin-sdk/media-runtime`:

    ```typescript
    import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";

    const qr = await import("openclaw/plugin-sdk/media-runtime");
    const terminalQr = await qr.renderQrTerminal("https://openclaw.ai");
    const pngQr = await qr.renderQrPngBase64("https://openclaw.ai", {
      scale: 6, // 1-12
      marginModules: 4, // 0-16
    });
    const pngQrDataUrl = await qr.renderQrPngDataUrl("https://openclaw.ai");
    const tmpRoot = resolvePreferredOpenClawTmpDir();
    const pngQrFile = await qr.writeQrPngTempFile("https://openclaw.ai", {
      tmpRoot,
      dirPrefix: "my-plugin-qr-",
      fileName: "qr.png",
    });
    ```

  </Accordion>
</AccordionGroup>
