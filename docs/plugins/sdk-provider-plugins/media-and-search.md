---
summary: "Embedding, image and video generation, web fetch, and web search provider capabilities"
read_when:
  - You are registering an embedding provider for memory or search
  - You are adding image, video, or music generation to a provider plugin
  - You are wiring a web fetch or web search provider
title: "Provider media and search"
sidebarTitle: "Media and search"
---

Embedding, generation, and web capabilities a provider plugin can register
alongside text inference. Register each one inside `register(api)` next to
your existing `api.registerProvider(...)` call. Part of the [Building provider
plugins](/plugins/sdk-provider-plugins) guide.

Bundled adapters can create deferred promises with `createDeferred` from the
private `openclaw/plugin-sdk/concurrency-runtime` subpath. It returns `promise`,
`resolve`, and `reject`.

Speech providers can parse inline directives with `createSpeechDirectiveParser`
from `openclaw/plugin-sdk/speech-provider`. Map each override field to its policy
key and accepted token aliases. Optional field callbacks add your own validation
and warnings. Return only the changed fields; use `currentOverrides` only to
merge a nested value such as voice settings.

## Media and search capabilities

<Tabs>
  <Tab title="Embeddings">
    ```typescript
    // fetchAcmeEmbedding is your plugin's own vendor API call, not an SDK export.
    api.registerEmbeddingProvider({
      id: "acme-ai",
      defaultModel: "acme-embed",
      transport: "remote",
      authProviderId: "acme-ai",
      create: async ({ model }) => ({
        provider: {
          id: "acme-ai",
          model,
          dimensions: 1536,
          embed: async (input) => {
            const text = typeof input === "string" ? input : input.text;
            return fetchAcmeEmbedding(text);
          },
          embedBatch: async (inputs) =>
            Promise.all(
              inputs.map((input) =>
                fetchAcmeEmbedding(typeof input === "string" ? input : input.text),
              ),
            ),
        },
      }),
    });
    ```

    Declare the same id in `contracts.embeddingProviders`. Optional `aliases`
    on the adapter add lookup ids; declare those in the manifest too. Exact
    provider ids take precedence over aliases, and the created provider must
    report the canonical id.

    If a model embeds images or audio into the same space as text, return them
    from `mediaModalities({ model })` (for example `["image", "audio"]`), and
    send `inline-data` parts of `EmbeddingInput` in the request. `model` is the
    configured model, not a local file path. Local adapters can use the optional
    second argument, `{ config, local, allowPartial }`, to check the selected
    file and the effective partial-mode setting before starting a service.
    Without a preflight list, offline `memory status` uses normal file and
    modality checks for registered adapters, including the first new file.
    If your runtime restricts formats, declare `mediaMimeTypes(modalities)`
    for preflight. Offline counts for unverified formats can be unknown.
    Run `memory status --deep` to verify eligibility. When available,
    `runtime.inlineMedia.mimeTypes` replaces the preflight list rather than
    extending it. An empty list accepts no formats. Providers must validate
    actual inputs.

    Set `runtime.inlineMedia.preservesTextEmbeddings` to `true` only if
    enabling media leaves the text model, preprocessing, dimensions and
    embedding space unchanged. Existing text vectors must remain valid for
    both text and media queries. Otherwise omit the flag or return `false`.
    The flag permits reuse only when the host verifies the old index identity
    and an additive media-only scope change; it never overrides a forced
    rebuild or a model, text scope or chunking change.

    Omitting media capability means text only. Memory rejects unsupported
    modalities unless the user sets `memory.search.multimodal.allowPartial`.
    The adapter receives only supported, requested `mediaModalities` at creation. The
    `supportsMultimodalEmbeddings({ model })` boolean is deprecated; `true`
    counts as image and audio.

    OpenAI-compatible endpoints can use `createRemoteEmbeddingProvider`
    from `openclaw/plugin-sdk/memory-core-host-engine-embeddings`. Its optional
    `buildRequestFields(kind)` callback returns extra JSON fields for
    `"query"` or `"document"` requests, such as `dimensions` or `input_type`.
    The factory sets `model` and `input` itself.

    Clients from `resolveRemoteEmbeddingClient` resolve OAuth authorization before
    each request. API keys and explicit authorization headers stay static. Pass
    the client's optional `resolveRequestHeaders` callback through batch helpers
    too. It receives `{ forceRefresh, signal }` and returns request headers.
    `withRemoteHttpResponse` passes the actual headers as the second `onResponse`
    argument so you can redact errors. If your handler throws a provider HTTP
    error for `401 token_expired`, the helper refreshes the headers and retries
    that request once. Use a replayable upload body, such as the batch helper's
    `FormData`.

    Use `resolveEmbeddingProviderSsrFPolicy` from the same subpath to apply the
    shared provider network policy. Pass the embedding provider ID, API, effective
    base URL, and configured `request.allowPrivateNetwork` value. Reuse the
    returned policy for embedding, batch upload, status, and download requests.

    | Optional field | Where | Effect |
    | --- | --- | --- |
    | `maxInputsPerRequest` | Created provider instance | Caps inputs per inline embedding request. Set it only when the endpoint documents a limit for that model, such as [2048 for OpenAI](https://developers.openai.com/api/reference/resources/embeddings/methods/create) or 64 for Zhipu [embedding-3](https://docs.bigmodel.cn/cn/guide/models/embedding/embedding-3). |
    | `inlineIndexConcurrency` | Returned `runtime` | Caps how many files memory indexes at once. Default: 4. Use 1 for local servers that answer in arrival order, so searches do not queue behind indexing. |

    Both take a positive safe integer; invalid values are ignored. Neither
    affects provider batch jobs. `createRemoteEmbeddingProvider` also accepts
    `maxInputsPerRequest`.

    `embed` and `embedBatch` accept an optional `onUsage` call option. Call it
    once per successful upstream request, before resolving, with
    `{ promptTokens, totalTokens }`, or `undefined` when the response has no valid
    counts. The shared remote factory reports OpenAI-style usage for you.

    When the user sets `memory.search.queryInstruction` or a
    `memory.search.inputFormat` prefix, memory applies it to the text first and
    sets a call option: `queryInstructionApplied` for queries, or
    `documentFormatApplied` for documents and batch options. When the flag is set,
    embed the text as supplied and skip your own template, even if the configured
    prefix is empty.

    If your provider accepts model aliases, expose
    `normalizeModel(options): string`. It must be synchronous, use configuration
    only, and return an already-normalized model unchanged. Reuse it in `create`.
    Return an empty string only when the model stays unknown until discovery, not
    for an invalid explicit model.

    Use `resolveIndexModel(model, provider)` when the wire ID needs a one-time
    transformation, such as stripping the first `box/` from `box/box/embed`. Reuse
    the same transformation in `create`, without network access. If configuration
    alone gives the complete identity, `resolveIndexIdentity(options)` takes
    precedence and supplies the model, `cacheKeyData`, and equivalent aliases.

  </Tab>
  <Tab title="Image and video generation">
    Image providers with more than one native protocol can declare
    `capabilitiesByModel`. An exact model entry controls that model's modes,
    geometry, and output formats; other models use the provider-wide
    `capabilities`. It does not replace catalog or credential checks.

    For Google GenerateContent images, use `buildGoogleImageGenerationBody` and
    `parseGoogleImageGenerationResponse` from
    `openclaw/plugin-sdk/image-generation`. The parser accepts an optional Base64
    normalization callback.

    OpenAI-compatible image adapters can use `createOpenAiCompatibleImageGenerationProvider`
    from `openclaw/plugin-sdk/image-generation`. Adapters with custom request handling can
    use `inlineOpenAiCompatibleImageUrls` before `parseOpenAiCompatibleImageResponse`.
    It limits downloads by `maxDownloads`, `maxBytes`, and the remaining time from
    `timeoutMs`. It trusts only the origin of `providerUrl`, checks every redirect,
    and never forwards provider credentials. Set `allowPrivateNetwork` only from
    explicit operator permission, never because the endpoint looks local.

    Capabilities are declared per mode. Image and music providers declare
    `generate` and `edit`. Video providers declare `generate`, `imageToVideo`, and
    `videoToVideo`. Flat fields such as `maxInputImages` or `maxDurationSeconds`
    do not advertise a transform mode.

    Bundled providers can use `normalizeVideoGenerationDuration({ durationSeconds })`
    from the private `openclaw/plugin-sdk/video-generation` subpath. It rounds the
    duration, rejects results outside 1–9007199254740991 seconds, and returns
    `undefined` when omitted.
    Pass `supportedDurationSeconds` to select the nearest allowed value (the longer
    one on ties); an empty list returns the rounded value. Without it, the helper
    uses the provider's capabilities. `selectSupportedVideoDuration` does only the
    selection.

    Set `supportsDuration: false` on a video mode that cannot honor a duration.
    OpenClaw then omits `durationSeconds` and reports it in `ignoredOverrides`.

    ```typescript
    api.registerImageGenerationProvider({
      id: "acme-ai",
      label: "Acme Images",
      capabilities: {
        generate: { maxCount: 4, supportsSize: true },
        edit: { enabled: false },
      },
      generateImage: async (req) => ({
        images: [
          {
            buffer: await generateAcmeImageBytes(req),
            mimeType: "image/png",
            fileName: "acme-image.png",
          },
        ],
      }),
    });

    api.registerVideoGenerationProvider({
      id: "acme-ai",
      label: "Acme Video",
      defaultTimeoutMs: 600_000,
      models: ["acme-video", "acme-image-video"],
      capabilities: {
        generate: { maxVideos: 1, maxDurationSeconds: 10, supportsResolution: true },
        imageToVideo: {
          enabled: true,
          maxVideos: 1,
          maxInputImages: 1,
          supportedImageRoles: ["first_frame"],
          maxInputImagesByModel: { "acme/reference-to-video": 9 },
          maxDurationSeconds: 5,
        },
        videoToVideo: { enabled: false },
      },
      catalogByModel: {
        "acme-image-video": {
          label: "Acme Image-to-Video",
          modes: ["imageToVideo"],
          capabilities: {
            imageToVideo: {
              enabled: true,
              maxVideos: 1,
              maxInputImages: 1,
              supportedImageRoles: ["first_frame"],
              resolutions: ["480P", "720P", "1080P"],
              supportsResolution: true,
            },
            videoToVideo: { enabled: false },
          },
        },
      },
      generateVideo: async (req) => ({
        videos: [
          {
            url: await generateAcmeVideoUrl(req),
            mimeType: "video/mp4",
          },
        ],
      }),
    });
    ```

    Declare `supportedImageRoles` on video modes so OpenClaw can skip
    unsupported roles before the provider call. List only roles your request sends. Use
    `resolveModelCapabilities` when support varies by model. An empty list means no
    roles; without the field, all roles pass through. Still validate role
    combinations in your provider.

    `generateAcmeImageBytes` and `generateAcmeVideoUrl` stand in for your provider
    calls. Videos may return a hosted URL, non-empty encoded bytes, or both. Empty
    result arrays and empty buffers count as failures, unless the video also has a
    usable URL.

    `capabilities` is required on both provider types. `edit`, `imageToVideo`, and
    `videoToVideo` always need an explicit `enabled` flag.

    Use `catalogByModel` when a model's modes or capabilities differ from the
    provider defaults. It keeps `video_generate action=list` and model catalogs
    accurate. Enforce the same limits at request time in `resolveModelCapabilities`
    and `generateVideo`. Set `label` to a readable name for catalog rows and errors.
    When you reject visual references yourself, use
    `formatUnsupportedVideoReferenceInputError` from
    `openclaw/plugin-sdk/video-generation` for the standard wording.

    The following [private-local helpers](/plugins/sdk-subpaths#compatibility-and-private-local-helpers)
    are supported only for bundled and separately published official plugins:

    | Helper | `openclaw/plugin-sdk/` subpath | Use |
    | --- | --- | --- |
    | `pollProviderOperation` | `provider-http` | Poll an asynchronous job. Supply the request, completion and failure checks, and wait function. Polls until `deadline`; `maxAttempts` applies when there is no finite deadline. |
    | `pollProviderOperationJson` | `provider-http` | Same, with standard HTTP JSON requests. |
    | `createProviderOperationTimeoutError(deadline)` | `provider-http` | Report an expired deadline from a custom body reader in the standard format. |
    | `readGeneratedVideoAsset` | `media-generation-runtime` | Read a response under a byte cap and derive its MIME type and filename. `validateBinaryResponse` rejects non-video responses. `overflowUrl` is delivered only when the body exceeds the cap. You release the response. |
    | `downloadGeneratedVideoAsset` | `media-generation-runtime` | Same, and also handles the fetch, deadline, and cleanup. `dispatcherPolicy` keeps the configured transport. Do not pass task headers or private-network trust. |

  </Tab>
  <Tab title="Web fetch and search">
    ```typescript
    api.registerWebFetchProvider({
      id: "acme-ai-fetch",
      label: "Acme Fetch",
      hint: "Fetch pages through Acme's rendering backend.",
      envVars: ["ACME_FETCH_API_KEY"],
      placeholder: "acme-...",
      signupUrl: "https://acme.example.com/fetch",
      credentialPath: "plugins.entries.acme.config.webFetch.apiKey",
      getCredentialValue: (fetchConfig) => fetchConfig?.acme?.apiKey,
      setCredentialValue: (fetchConfigTarget, value) => {
        const acme = (fetchConfigTarget.acme ??= {});
        acme.apiKey = value;
      },
      createTool: () => ({
        description: "Fetch a page through Acme Fetch.",
        parameters: {},
        execute: async (args) => ({ content: [] }),
      }),
    });

    api.registerWebSearchProvider({
      id: "acme-ai-search",
      label: "Acme Search",
      hint: "Search the web through Acme's search backend.",
      envVars: ["ACME_SEARCH_API_KEY"],
      placeholder: "acme-...",
      signupUrl: "https://acme.example.com/search",
      credentialPath: "plugins.entries.acme.config.webSearch.apiKey",
      getCredentialValue: (searchConfig) => searchConfig?.acme?.apiKey,
      setCredentialValue: (searchConfigTarget, value) => {
        const acme = (searchConfigTarget.acme ??= {});
        acme.apiKey = value;
      },
      createTool: () => ({
        description: "Search the web through Acme Search.",
        parameters: {},
        execute: async (args) => ({ content: [] }),
      }),
    });
    ```

    Both provider types share the same credential-wiring shape:
    `hint`, `envVars`, `placeholder`, `signupUrl`, `credentialPath`,
    `getCredentialValue`, `setCredentialValue`, and `createTool` are all
    required.

    During automatic web fetch fallback, `context.sourceMaxChars` is the most
    extracted text the host needs. Return it unwrapped in `text` and set
    `truncated` if the body is incomplete. The host wraps it and enforces
    `maxChars`. When your provider is called directly, it owns wrapping and limits.

    For OpenAI Responses hosted search, implement the model provider's
    [`resolveNativeWebSearch` policy hook](/plugins/sdk-provider-plugins/runtime-hooks#policy-artifact-hooks)
    instead of registering a search tool. Its context includes the selected `api`,
    `baseUrl`, and secret-free `modelParams`. Proxy providers must confirm support
    for both the model and that exact route. Agent and sandbox tool policy applies
    first.

    In `wrapStreamFn`, use `createOpenAIHostedWebSearchWrapper` from
    `openclaw/plugin-sdk/provider-stream-shared` with the same eligibility check.
    It replaces the managed `web_search` function with the hosted one and raises
    `minimal` reasoning to `low`, which search requires.

    Search tools limited to ten results can spread
    `WEB_SEARCH_QUERY_COUNT_PROPERTIES` from
    `openclaw/plugin-sdk/provider-web-search-contract` (or its config-only
    companion) into their schema's `properties`.

    Set `configPath`, relative to your plugin config, to choose which fields the
    Search settings page shows. It defaults to `["webSearch"]`; use `null` when the
    provider has no inline settings.

    With `openclaw/plugin-sdk/provider-web-search`, resolve
    `resolveSearchCacheTtlMs(searchConfig)` once per execution and pass it to both
    `readCachedSearchPayload(cacheKey, ttlMs)` and
    `writeCachedSearchPayload(cacheKey, payload, ttlMs)`. A zero TTL bypasses the
    cache. Reads return a payload marked `cached: true`, or `undefined` on a miss.

    Both tool definitions accept `execute(args, context?)`, where the optional
    context carries `signal?: AbortSignal`. Forward it to network requests and to
    `resolveCitationRedirectUrl(url, signal)`, and check it after asynchronous
    work. A failed or timed-out citation redirect keeps the original URL.

  </Tab>
</Tabs>
