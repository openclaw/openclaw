---
summary: "Use MiniMax models in OpenClaw"
read_when:
  - You want MiniMax models in OpenClaw
  - You need MiniMax setup guidance
title: "MiniMax"
---

The bundled `minimax` plugin registers two chat providers plus six capabilities: image generation, music generation, video generation, image understanding, speech (T2A v2), and web search.

| Provider ID      | Auth    | Capabilities                                                                                        |
| ---------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `minimax`        | API key | Text, image generation, music generation, video generation, image understanding, speech, web search |
| `minimax-portal` | OAuth   | Text, image generation, music generation, video generation, image understanding, speech             |

<Tip>
Referral link for MiniMax Coding Plan (10% off): [MiniMax Coding Plan](https://platform.minimax.io/subscribe/coding-plan?code=DbXJTRClnb&source=link)
</Tip>

## Built-in catalog

| Model                        | Type             | Description                                                                    |
| ---------------------------- | ---------------- | ------------------------------------------------------------------------------ |
| `MiniMax-M3`                 | Chat (reasoning) | Default hosted reasoning model                                                 |
| `MiniMax-M4`                 | Chat (reasoning) | Adjustable effort, 1M context                                                  |
| `MiniMax-M3.1-Flash`         | Chat (reasoning) | Adjustable effort, 1M context                                                  |
| `MiniMax-M3.1-Flash-Preview` | Chat (reasoning) | Legacy Preview id for saved configurations                                     |
| `MiniMax-VL-01`              | Vision           | Image understanding model                                                      |
| `image-01`                   | Image generation | Text-to-image and image-to-image editing                                       |
| `MiniMax-H3-Image`           | Image generation | Text-to-image and multi-image editing                                          |
| `MiniMax-H3-Image-Highspeed` | Image generation | Faster H3 tier with the same parameters                                        |
| `music-2.6`                  | Music generation | Default music model                                                            |
| `music-3.0`                  | Music generation | MiniMax Music 3.0 model                                                        |
| `music-3.0-free`             | Music generation | MiniMax Music 3.0 free-tier model id                                           |
| `MiniMax-Hailuo-2.3`         | Video generation | Default V1 video model (text-to-video and single-image flows)                  |
| `MiniMax-H3`                 | Video generation | V2 text, first/last-frame, and multimodal reference video (`768P`/`2K`, 4–15s) |
| `MiniMax-H3-Highspeed`       | Video generation | Faster V2 H3 tier (`480P`/`768P`, 4–15s)                                       |
| `MiniMax-H3-Lite`            | Video generation | Lightweight V2 H3 tier (`480P`/`768P`, 4–15s)                                  |
| `MiniMax-H3-Max`             | Video generation | High-fidelity V2 H3 tier (`480P`/`768P`, 5–15s)                                |

Model refs follow the auth path: `minimax/<model>` for API-key setups, `minimax-portal/<model>` for OAuth setups.

`MiniMax-M4` is available as `minimax/MiniMax-M4` or `minimax-portal/MiniMax-M4`. OpenClaw supports text and image input with a 1,000,000-token context window. OpenClaw caps bundled M4 requests at 131,072 output tokens; smaller account limits take precedence. MiniMax's [text-chat reference](https://platform.minimax.io/docs/api-reference/text-chat-anthropic) recommends 131,072 output tokens and documents a 262,144 maximum; disabled capabilities reported by the account also take precedence.

For international pay-as-you-go requests, OpenClaw estimates M4 usage at [MiniMax's published USD rates](https://platform.minimax.io/docs/pricing/overview): $0.80 input, $3.10 output, and $0.05 cache read per million tokens. A separate cache-write rate is not published. Unknown buckets and routes (including China and subscription credentials) retain token counts without implying a zero-dollar charge.

`MiniMax-M3.1-Flash` supports text and image input with a 1,000,000-token context window. It is available with pay-as-you-go API keys as well as Token Plan and MiniMax Code. Its bundled cost fields use MiniMax's published per-token pricing: $0.15 input, $0.60 output, and $0.015 cache read per 1M tokens. `MiniMax-M3` remains the default model.

`MiniMax-M3.1-Flash-Preview` remains recognized for saved configurations, with the same M3.1 capabilities and effort handling. Its legacy Token Plan cost fields remain zero because no per-token Preview pricing was published; this does not mean the service is free. Provider-side availability of the Preview id can change; select `MiniMax-M3.1-Flash` for new configurations.

MiniMax M4, M3.1 Flash, and M3 are preferred [Code Mode](/tools/code-mode) models on both API-key and OAuth routes. With no global Code Mode setting, the automatic tier can engage it; explicit agent or model settings still take precedence.

## Getting started

<Tabs>
  <Tab title="OAuth (Coding Plan)">
    **Best for:** quick setup with MiniMax Coding Plan via OAuth, no API key required.

    <Tabs>
      <Tab title="International">
        <Steps>
          <Step title="Run onboarding">
            ```bash
            openclaw onboard --auth-choice minimax-global-oauth
            ```

            Resulting provider base URL: `api.minimax.io`.
          </Step>
          <Step title="Verify the model is available">
            ```bash
            openclaw models list --provider minimax-portal
            ```
          </Step>
        </Steps>
      </Tab>
      <Tab title="China">
        <Steps>
          <Step title="Run onboarding">
            ```bash
            openclaw onboard --auth-choice minimax-cn-oauth
            ```

            Resulting provider base URL: `api.minimaxi.com`.
          </Step>
          <Step title="Verify the model is available">
            ```bash
            openclaw models list --provider minimax-portal
            ```
          </Step>
        </Steps>
      </Tab>
    </Tabs>

    <Note>
    OAuth setups use the `minimax-portal` provider id. Model refs follow the form `minimax-portal/MiniMax-M3`.
    </Note>

    OpenClaw refreshes expired OAuth access tokens at the regional MiniMax account endpoint that issued them. It refuses the refresh, and asks you to run `openclaw models auth login --provider minimax-portal` again, when the saved sign-in predates refresh support (it does not record its region) or when `models.providers.minimax-portal.baseUrl` now points to the other region.

  </Tab>

  <Tab title="API key">
    **Best for:** hosted MiniMax with Anthropic-compatible API.

    <Tabs>
      <Tab title="International">
        <Steps>
          <Step title="Run onboarding">
            ```bash
            openclaw onboard --auth-choice minimax-global-api
            ```

            This configures `api.minimax.io` as the base URL.
          </Step>
          <Step title="Verify the model is available">
            ```bash
            openclaw models list --provider minimax
            ```
          </Step>
        </Steps>
      </Tab>
      <Tab title="China">
        <Steps>
          <Step title="Run onboarding">
            ```bash
            openclaw onboard --auth-choice minimax-cn-api
            ```

            This configures `api.minimaxi.com` as the base URL.
          </Step>
          <Step title="Verify the model is available">
            ```bash
            openclaw models list --provider minimax
            ```
          </Step>
        </Steps>
      </Tab>
    </Tabs>

    ### Config example

    ```json5
    {
      env: { vars: { MINIMAX_API_KEY: "sk-..." } },
      agents: { defaults: { model: { primary: "minimax/MiniMax-M3" } } },
      models: {
        mode: "merge",
        providers: {
          minimax: {
            baseUrl: "https://api.minimax.io/anthropic",
            apiKey: "${MINIMAX_API_KEY}",
            api: "anthropic-messages",
            models: [
              {
                id: "MiniMax-M3",
                name: "MiniMax M3",
                reasoning: true,
                input: ["text", "image"],
                compat: { codeMode: "preferred" },
                cost: { input: 0.6, output: 2.4, cacheRead: 0.12, cacheWrite: 0 },
                contextWindow: 1000000,
                maxTokens: 131072,
              },
            ],
          },
        },
      },
    }
    ```

    <Warning>
    MiniMax M2.x can emit `reasoning_content` in OpenAI-style streaming deltas on the Anthropic-compatible path, which can expose reasoning in visible output. OpenClaw sends `thinking: { type: "disabled" }` by default when the payload has no `thinking` field, but [MiniMax documents that M2.x accepts and ignores this setting](https://platform.minimax.io/docs/api-reference/text-anthropic-api#thinking-control). The `off` default does not guarantee that upstream reasoning or reasoning output is suppressed. See [Thinking defaults](/providers/minimax#advanced-configuration) below for model-specific behavior.
    </Warning>

    <Note>
    API-key setups use the `minimax` provider id. Model refs follow the form `minimax/MiniMax-M3`.
    </Note>

  </Tab>
</Tabs>

## Configure via `openclaw configure`

<Steps>
  <Step title="Launch the wizard">
    ```bash
    openclaw configure
    ```
  </Step>
  <Step title="Select Model/auth">
    Choose **Model/auth** from the menu.
  </Step>
  <Step title="Choose a MiniMax auth option">
    | Auth choice            | Description                        |
    | ----------------------- | ----------------------------------- |
    | `minimax-global-oauth` | International OAuth (Coding Plan)  |
    | `minimax-cn-oauth`     | China OAuth (Coding Plan)          |
    | `minimax-global-api`   | International API key              |
    | `minimax-cn-api`       | China API key                      |
  </Step>
  <Step title="Pick your default model">
    Select your default model when prompted.
  </Step>
</Steps>

## Capabilities

### Image generation

The MiniMax plugin registers `image-01`, `MiniMax-H3-Image` and `MiniMax-H3-Image-Highspeed` for the `image_generate` tool on both `minimax` and `minimax-portal`, reusing the same `MINIMAX_API_KEY` or OAuth auth as the text models.

- `image-01`: `/v1/image_generation`, up to 9 output images, 1 reference image per edit, aspect ratios `1:1`, `16:9`, `4:3`, `3:2`, `2:3`, `3:4`, `9:16`, `21:9`
- H3 models: `/v1/images/generations` and `/v1/images/edits`, up to 10 output images (`maxCount`), up to 16 reference images per edit, `outputFormat` (`png`, `jpeg`, or `webp`, default `jpeg`), and either explicit `size` (`WIDTHxHEIGHT`, 655,360–20,000,000 pixels, aspect ratio `1:3`–`3:1`, mutually exclusive with `aspectRatio`/`resolution`) or any integer `aspectRatio` from `1:3` to `3:1` (or `auto`) with `resolution` `1K`, `2K`, or `4K` (default `4K`, sent as MiniMax `area`). Aggregate `b64_json` output is capped at 20,000,000 pixels for `png` and 80,000,000 pixels for `jpeg`/`webp`
- H3 requests without a configured timeout wait up to 610 seconds, because a 4K image can take minutes

```json5
{
  agents: {
    defaults: {
      mediaModels: { image: { primary: "minimax/MiniMax-H3-Image" } },
    },
  },
}
```

Image generation always uses MiniMax's dedicated image endpoints (`/v1/image_generation` for `image-01`, `/v1/images/generations` and `/v1/images/edits` for `MiniMax-H3-Image`) and ignores `models.providers.minimax.baseUrl`, since that field configures the chat/Anthropic-compatible base URL instead. Set `MINIMAX_API_HOST=https://api.minimaxi.com` to route image generation through the CN endpoint; the default global endpoint is `https://api.minimax.io`.

<Note>
See [Image Generation](/tools/image-generation) for shared tool parameters, provider selection, and failover behavior.
</Note>

### Text-to-speech

The bundled `minimax` plugin registers MiniMax T2A v2 as a speech provider for `tts`.

- Default TTS model: `speech-2.8-hd`
- Default voice: `English_expressive_narrator`
- Bundled model ids: `speech-2.8-hd`, `speech-2.8-turbo`, `speech-2.6-hd`, `speech-2.6-turbo`, `speech-02-hd`, `speech-02-turbo`, `speech-01-hd`, `speech-01-turbo`
- Auth resolution order: `tts.providers.minimax.apiKey`, then `minimax-portal` OAuth/token auth profiles, then Token Plan environment keys (`MINIMAX_OAUTH_TOKEN`, `MINIMAX_CODE_PLAN_KEY`, `MINIMAX_CODING_API_KEY`), then `MINIMAX_API_KEY`
- If no TTS host is configured, OpenClaw reuses the configured `minimax-portal` OAuth host and strips Anthropic-compatible path suffixes such as `/anthropic`
- Normal audio attachments stay MP3. Voice-note targets (Feishu, Telegram, and other channels that request a voice-note-compatible attachment) are transcoded from MiniMax MP3 to 48kHz Opus with `ffmpeg`, because e.g. the Feishu/Lark file API only accepts `file_type: "opus"` for native audio messages
- MiniMax T2A accepts fractional `speed` and `vol`, but `pitch` is sent as an integer; OpenClaw truncates fractional `pitch` values before the API request

| Setting                         | Env var                | Default                       | Description                      |
| ------------------------------- | ---------------------- | ----------------------------- | -------------------------------- |
| `tts.providers.minimax.baseUrl` | `MINIMAX_API_HOST`     | `https://api.minimax.io`      | MiniMax T2A API host.            |
| `tts.providers.minimax.model`   | `MINIMAX_TTS_MODEL`    | `speech-2.8-hd`               | TTS model id.                    |
| `tts.providers.minimax.voiceId` | `MINIMAX_TTS_VOICE_ID` | `English_expressive_narrator` | Voice id used for speech output. |
| `tts.providers.minimax.speed`   |                        | `1.0`                         | Playback speed, `0.5..2.0`.      |
| `tts.providers.minimax.vol`     |                        | `1.0`                         | Volume, `(0, 10]`.               |
| `tts.providers.minimax.pitch`   |                        | `0`                           | Integer pitch shift, `-12..12`.  |

### Music generation

The bundled MiniMax plugin registers music generation through the shared `music_generate` tool for both `minimax` and `minimax-portal`.

Music and video generation use the origin of the selected provider's `baseUrl`, dropping chat path suffixes such as `/anthropic`. An omitted or blank URL uses `https://api.minimax.io`; an invalid nonempty URL fails before a request is sent instead of silently switching hosts.

- Default music model: `minimax/music-2.6` (OAuth: `minimax-portal/music-2.6`)
- Also supports `music-2.6-free`, `music-3.0`, `music-3.0-free`, `music-cover`, and `music-cover-free`
- Prompt controls: `lyrics`, `instrumental`
- Output format: `mp3`
- Session-backed runs detach through the shared task/status flow, including `action: "status"`

<Note>
As of August 20, 2026, MiniMax restricts paid Music API access to existing paying users and has discontinued the free tier (`-free` model ids remain listed for compatibility).
</Note>

```json5
{
  agents: {
    defaults: {
      mediaModels: { music: { primary: "minimax/music-2.6" } },
    },
  },
}
```

<Note>
See [Music Generation](/tools/music-generation) for shared tool parameters, provider selection, and failover behavior.
</Note>

### Video generation

The bundled MiniMax plugin registers video generation through the shared `video_generate` tool for both `minimax` and `minimax-portal`.

- Default video model: `minimax/MiniMax-Hailuo-2.3` (OAuth: `minimax-portal/MiniMax-Hailuo-2.3`)
- V1 models (`/v1/video_generation`): `MiniMax-Hailuo-2.3`, `MiniMax-Hailuo-2.3-Fast`, `MiniMax-Hailuo-02`, `I2V-01-Director`, `I2V-01-live`, and `I2V-01`
  - Modes: text-to-video and single-image reference flows
  - Supports `resolution` (`768P` or `1080P` on Hailuo 2.3/02 models) and `duration` (`6` or `10` seconds on Hailuo 2.3/02); `aspectRatio` is not supported and is ignored
- V2 H3 models (`/v2/video_generation`): `MiniMax-H3`, `MiniMax-H3-Highspeed`, `MiniMax-H3-Lite`, and `MiniMax-H3-Max`
  - Modes: text-to-video, first/last-frame image-to-video (1–2 images, including lone `first_frame`, lone `last_frame`, or both), and multimodal reference-to-video (up to 9 images, 3 videos, and 3 audios; 12 total references; `first_frame`/`last_frame` cannot be mixed with `reference_*` roles)
  - Supports `resolution` (`768P` or `2K` on `MiniMax-H3`; `480P` or `768P` on `MiniMax-H3-Highspeed`, `MiniMax-H3-Lite`, and `MiniMax-H3-Max`), `duration` (`4`–`15` seconds; `5`–`15` seconds on `MiniMax-H3-Max`), and `aspectRatio` (`16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`; defaults to `16:9` for text-to-video, `adaptive` for reference-to-video except `16:9` on `MiniMax-H3-Lite`, and omitted for first/last-frame image-to-video)

```json5
{
  agents: {
    defaults: {
      mediaModels: { video: { primary: "minimax/MiniMax-Hailuo-2.3" } },
    },
  },
}
```

<Note>
See [Video Generation](/tools/video-generation) for shared tool parameters, provider selection, and failover behavior.
</Note>

### Image understanding

The MiniMax plugin registers image understanding separately from the text catalog:

| Provider ID      | Default image model | PDF text extraction |
| ---------------- | ------------------- | ------------------- |
| `minimax`        | `MiniMax-VL-01`     | `MiniMax-M3`        |
| `minimax-portal` | `MiniMax-VL-01`     | `MiniMax-M3`        |

That is why automatic media routing can use MiniMax image understanding even when the bundled text-provider catalog also includes M3 image-capable chat refs. PDF understanding uses `MiniMax-M3` for text extraction only; MiniMax does not register a PDF-to-image conversion path.

### Web search

The MiniMax plugin also registers `web_search` through the MiniMax Token Plan search API (`/v1/coding_plan/search`).

- Provider id: `minimax`
- Structured results: titles, URLs, snippets, related queries
- Preferred env var: `MINIMAX_CODE_PLAN_KEY`
- Accepted env aliases: `MINIMAX_CODING_API_KEY`, `MINIMAX_OAUTH_TOKEN`
- Compatibility fallback: `MINIMAX_API_KEY` when it already points at a token-plan credential
- Region reuse: `plugins.entries.minimax.config.webSearch.region`, then `MINIMAX_API_HOST`, then MiniMax provider base URLs
- Search stays on provider id `minimax`; OAuth CN/global setup can steer region indirectly through `models.providers.minimax-portal.baseUrl` and can provide bearer auth through `MINIMAX_OAUTH_TOKEN`

Config lives under `plugins.entries.minimax.config.webSearch.*`.

<Note>
See [MiniMax Search](/tools/minimax-search) for full web search configuration and usage.
</Note>

## Advanced configuration

<AccordionGroup>
  <Accordion title="Configuration options">
    | Option | Description |
    | --- | --- |
    | `models.providers.minimax.baseUrl` | Prefer `https://api.minimax.io/anthropic` (Anthropic-compatible); `https://api.minimax.io/v1` is optional for OpenAI-compatible payloads |
    | `models.providers.minimax.api` | Prefer `anthropic-messages`; `openai-completions` is optional for OpenAI-compatible payloads |
    | `models.providers.minimax.apiKey` | MiniMax API key (`MINIMAX_API_KEY`) |
    | `models.providers.minimax.models` | Define `id`, `name`, `reasoning`, `contextWindow`, `maxTokens`, `cost` |
    | `agents.defaults.models` | Per-model aliases, parameters, and metadata |
    | `agents.defaults.modelPolicy.allow` | Optional explicit model allowlist |
    | `models.mode` | Keep `merge` if you want to add MiniMax alongside built-ins |
  </Accordion>

  <Accordion title="Thinking defaults">
    On `api: "anthropic-messages"` for `minimax` and `minimax-portal`, OpenClaw injects `thinking: { type: "disabled" }` for MiniMax M2.x models when the payload has no `thinking` field. This sets the outbound request only; it does not filter response reasoning. [MiniMax's Thinking Control table](https://platform.minimax.io/docs/api-reference/text-anthropic-api#thinking-control) says M2.x accepts but ignores `disabled` and keeps thinking enabled. The M2.x `off` default is an OpenClaw request-level setting, so upstream reasoning, reasoning tokens, and `reasoning_content` output may still occur.

    MiniMax-M3 is exempt: M3 returns an empty `content` array with `stop_reason: "end_turn"` when thinking is disabled, so OpenClaw removes the implicit disabled default for M3 and, when a thinking level is set, forces `thinking: { type: "adaptive" }` instead.

    `MiniMax-M4`, `MiniMax-M3.1-Flash`, and the legacy `MiniMax-M3.1-Flash-Preview` id require adaptive thinking. OpenClaw sends the selected level as `output_config.effort`; `/think low` through `/think max` select their five supported efforts. The default is `max`, and `off` is not offered because MiniMax rejects disabled thinking with HTTP 400. See [MiniMax's Anthropic API contract](https://platform.minimax.io/docs/api-reference/text-anthropic-api).

    Available thinking levels per model family:

    | Model family   | Levels                                   | Default    |
    | -------------- | ----------------------------------------- | ---------- |
    | `MiniMax-M3`   | `off`, `adaptive`                        | `adaptive` |
    | `MiniMax-M4`, `MiniMax-M3.1-Flash` | `low`, `medium`, `high`, `xhigh`, `max` | `max` |
    | `MiniMax-M2.x` | `off`, `minimal`, `low`, `medium`, `high` | `off`      |

  </Accordion>

  <Accordion title="Fast mode">
    `/fast on` or `params.fastMode: true` rewrites `MiniMax-M2.7` to `MiniMax-M2.7-highspeed` on the Anthropic-compatible stream path (`api: "anthropic-messages"`, provider `minimax` or `minimax-portal`).
  </Accordion>

  <Accordion title="Fallback example">
    **Best for:** keep your strongest latest-generation model as primary, fail over to MiniMax M3. Example below uses Opus as a concrete primary; swap to your preferred latest-gen primary model.

    ```json5
    {
      env: { vars: { MINIMAX_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          models: {
            "anthropic/claude-opus-4-6": { alias: "primary" },
            "minimax/MiniMax-M3": { alias: "minimax" },
          },
          model: {
            primary: "anthropic/claude-opus-4-6",
            fallbacks: ["minimax/MiniMax-M3"],
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Coding Plan usage details">
    - Coding Plan usage API: `https://api.minimaxi.com/v1/token_plan/remains` or `https://api.minimax.io/v1/token_plan/remains` (requires a coding plan key).
    - Usage polling derives the host from `models.providers.minimax-portal.baseUrl` or `models.providers.minimax.baseUrl` when configured, so global setups using `https://api.minimax.io/anthropic` poll `api.minimax.io`. Missing or malformed base URLs keep the CN fallback for compatibility.
    - OpenClaw normalizes MiniMax coding-plan usage to the same `% left` display used by other providers. MiniMax's raw `usage_percent` / `usagePercent` fields are remaining quota, not consumed quota, so OpenClaw inverts them. Count-based fields win when present.
    - When the API returns `model_remains`, OpenClaw prefers the chat-model entry, derives the window label from `start_time` / `end_time` when needed, and includes the selected model name in the plan label so coding-plan windows are easier to distinguish.
    - Usage snapshots treat `minimax`, `minimax-cn`, `minimax-portal`, and `minimax-portal-cn` as the same MiniMax quota surface, and prefer stored MiniMax OAuth before falling back to Coding Plan key env vars.

  </Accordion>
</AccordionGroup>

## Notes

- Default chat model: `MiniMax-M3`. Alternate chat model: `MiniMax-M3.1-Flash`. MiniMax retired the M2 generation (M2 through M2.7); requests to those ids return 404, and OpenClaw no longer lists them even though MiniMax's `/models` still does
- Image understanding uses the plugin-owned `MiniMax-VL-01` media provider
- Update pricing values in `models.json` if you need exact cost tracking
- Use `openclaw models list` to confirm the current provider id, then switch with `openclaw models set minimax/MiniMax-M3` or `openclaw models set minimax-portal/MiniMax-M3`

<Note>
See [Model providers](/concepts/model-providers) for provider rules.
</Note>

## Troubleshooting

<AccordionGroup>
  <Accordion title='"Unknown model: minimax/MiniMax-M3"'>
    This usually means the **MiniMax provider is not configured** (no matching provider entry and no MiniMax auth profile/env key found). Fix by:

    - Running `openclaw configure` and selecting a **MiniMax** auth option, or
    - Adding the matching `models.providers.minimax` or `models.providers.minimax-portal` block manually, or
    - Setting `MINIMAX_API_KEY`, `MINIMAX_OAUTH_TOKEN`, or a MiniMax auth profile so the matching provider can be injected.

    Make sure the model id is **case-sensitive**:

    - API-key path: `minimax/MiniMax-M3` or `minimax/MiniMax-M3.1-Flash`
    - OAuth path: `minimax-portal/MiniMax-M3` or `minimax-portal/MiniMax-M3.1-Flash`

    Then recheck with:

    ```bash
    openclaw models list
    ```

  </Accordion>
</AccordionGroup>

<Note>
More help: [Troubleshooting](/help/troubleshooting) and [FAQ](/help/faq).
</Note>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Image generation" href="/tools/image-generation" icon="image">
    Shared image tool parameters and provider selection.
  </Card>
  <Card title="Music generation" href="/tools/music-generation" icon="music">
    Shared music tool parameters and provider selection.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="MiniMax Search" href="/tools/minimax-search" icon="magnifying-glass">
    Web search configuration via MiniMax Token Plan.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    General troubleshooting and FAQ.
  </Card>
</CardGroup>
