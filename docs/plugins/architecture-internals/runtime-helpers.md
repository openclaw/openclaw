---
summary: "Calling core speech, media understanding, subagent, web search, and image generation helpers from a plugin"
read_when:
  - You are calling core TTS, media understanding, subagent, or web search helpers from a plugin
  - You are registering a speech, media understanding, or web search provider
  - You need the ownership split between core orchestration and vendor behavior
title: "Core runtime helpers"
sidebarTitle: "Core runtime helpers"
---

Part of the [Plugin architecture internals](/plugins/architecture-internals) guide.

## Runtime helpers

Plugins can call selected core helpers through `api.runtime`.

### Speech

```ts
const clip = await api.runtime.tts.textToSpeech({
  text: "Hello from OpenClaw",
  cfg: api.config,
});

const result = await api.runtime.tts.textToSpeechTelephony({
  text: "Hello from OpenClaw",
  cfg: api.config,
});

const voices = await api.runtime.tts.listVoices({
  provider: "elevenlabs",
  cfg: api.config,
});
```

- Both calls use the core `tts` configuration and provider selection.
- `textToSpeech` returns the normal core TTS output for file/voice-note surfaces.
- `textToSpeechTelephony` returns a PCM audio buffer and sample rate. Resample or encode it for your telephony provider.
- `listVoices` is optional per provider. Listings can include locale, gender, and personality tags. Core passes a request deadline to the hook; provider-specific timeout settings may override it.
- Telephony needs a provider that implements `synthesizeTelephony`. Core skips the others and reports `unsupported_for_telephony`. Bundled providers that implement it: `azure-speech`, `elevenlabs`, `fish-audio-speech`, `google`, `gradium`, `inworld`, `openai`, `tts-local-cli`, and `xai`. `microsoft` does not.

Plugins can also register speech providers via `api.registerSpeechProvider(...)`.

```ts
api.registerSpeechProvider({
  id: "acme-speech",
  label: "Acme Speech",
  isConfigured: ({ config }) => Boolean(config.messages?.tts),
  synthesize: async (req) => {
    return {
      audioBuffer: Buffer.from([]),
      outputFormat: "mp3",
      fileExtension: ".mp3",
      voiceCompatible: false,
    };
  },
});
```

Keep TTS policy, fallback, and reply delivery in core. The legacy Microsoft `edge` input
is normalized to the `microsoft` provider id.

### Media understanding

Register one typed provider for image, audio, and video understanding:

```ts
api.registerMediaUnderstandingProvider({
  id: "google",
  capabilities: ["image", "audio", "video"],
  describeImage: async (req) => ({ text: "..." }),
  transcribeAudio: async (req) => ({ text: "..." }),
  describeVideo: async (req) => ({ text: "..." }),
});
```

Keep orchestration, fallback, config, and channel wiring in core, and vendor behavior in
the provider plugin. Video generation follows the same pattern with
`api.registerVideoGenerationProvider(...)` and `api.runtime.videoGeneration.*`.

Plugins can call these helpers:

```ts
const image = await api.runtime.mediaUnderstanding.describeImageFile({
  filePath: "/tmp/inbound-photo.jpg",
  cfg: api.config,
  agentDir: "/tmp/agent",
});

const video = await api.runtime.mediaUnderstanding.describeVideoFile({
  filePath: "/tmp/inbound-video.mp4",
  cfg: api.config,
});

// receiptImageBuffer is your own image bytes, not an SDK-provided value.
const extraction = await api.runtime.mediaUnderstanding.extractStructuredWithModel({
  provider: "codex",
  model: "gpt-6-astra",
  input: [
    {
      type: "image",
      buffer: receiptImageBuffer,
      fileName: "receipt.png",
      mime: "image/png",
    },
    { type: "text", text: "Use the printed fields as the source of truth." },
  ],
  instructions: "Return entities and searchable tags.",
  schemaName: "example.evidence",
  jsonSchema: {
    type: "object",
    properties: {
      entities: { type: "array", items: { type: "string" } },
      tags: { type: "array", items: { type: "string" } },
    },
  },
  cfg: api.config,
});
```

For audio transcription:

```ts
const { text } = await api.runtime.mediaUnderstanding.transcribeAudioFile({
  filePath: "/tmp/inbound-audio.ogg",
  cfg: api.config,
  // Optional when MIME cannot be inferred reliably:
  mime: "audio/ogg",
});
```

- `extractStructuredWithModel(...)` needs at least one image input. Text inputs are
  supplemental context.
- `transcribeAudioFile(...)` uses the core audio configuration (`tools.media.audio`) and
  provider fallback order. It returns `{ text: undefined }` when there is no
  transcription, for example for skipped or unsupported input.

### Subagents

Launch background subagent runs through `api.runtime.subagent`:

```ts
const result = await api.runtime.subagent.run({
  sessionKey: "agent:main:subagent:search-helper",
  message: "Expand this query into focused follow-up searches.",
  toolsAlsoAllow: ["my_plugin_progress"],
  provider: "openai",
  model: "gpt-4.1-mini",
  deliver: false,
});
```

- `provider` and `model` override one run. They do not change the session.
- An admin-scoped Gateway request can use overrides. Runs that your plugin starts outside a Gateway request need operator opt-in with `plugins.entries.<id>.subagent.allowModelOverride: true`. Otherwise a run with an override is rejected; runs without one still work.
- `plugins.entries.<id>.subagent.allowedModels` restricts overrides to specific `provider/model` targets, or `"*"` for any target.
- `toolsAlsoAllow` accepts exact, uniquely owned tool names registered by the calling plugin. Core and ambiguous names are rejected. Operator allowlists and denies still apply.
- `api.runtime.subagent.deleteSession(...)` can delete only sessions that your plugin created. Deleting other sessions requires an admin-scoped Gateway request.

### Web search

```ts
const providers = api.runtime.webSearch.listProviders({
  config: api.config,
});

const result = await api.runtime.webSearch.search({
  config: api.config,
  args: {
    query: "OpenClaw plugin runtime helpers",
    count: 5,
  },
});
```

Register a web-search provider with `api.registerWebSearchProvider(...)`. Keep provider
selection, credential resolution, and shared request semantics in core.

### `api.runtime.imageGeneration`

```ts
const result = await api.runtime.imageGeneration.generate({
  config: api.config,
  args: { prompt: "A friendly lobster mascot", size: "1024x1024" },
});

const providers = api.runtime.imageGeneration.listProviders({
  config: api.config,
});
```

- `generate(...)`: generate an image using the configured image-generation provider chain.
- `listProviders(...)`: list available image-generation providers and their capabilities.
