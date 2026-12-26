---
summary: "Use Vydra image, video, and speech in OpenClaw"
read_when:
  - You want Vydra media generation in OpenClaw
  - You need Vydra API key setup guidance
title: "Vydra"
---

The official Vydra plugin adds:

- Image generation via `vydra/grok-imagine`
- Video generation via `vydra/veo3` (text-to-video) and `vydra/kling` (motion control)
- Speech synthesis via Vydra's ElevenLabs-backed TTS route

| Property        | Value                                              |
| --------------- | -------------------------------------------------- |
| Provider id     | `vydra`                                            |
| Plugin          | `@openclaw/vydra-provider`                         |
| Auth env var    | `VYDRA_API_KEY`                                    |
| Onboarding flag | `--auth-choice vydra-api-key`                      |
| Direct CLI flag | `--vydra-api-key <key>`                            |
| Base URL        | `https://www.vydra.ai/api/v1` (use the `www` host) |

## Setup

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/vydra-provider
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Run interactive onboarding">
    ```bash
    openclaw onboard --auth-choice vydra-api-key
    ```

    Or set the env var directly:

    ```bash
    export VYDRA_API_KEY="vydra_live_..."
    ```

  </Step>
</Steps>

## Capabilities

<AccordionGroup>
  <Accordion title="Image generation">
    `vydra/grok-imagine` is the only image model. To make it the default:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            image: {
              primary: "vydra/grok-imagine",
            },
          },
        },
      },
    }
    ```

    Vydra generates one image per request from text only. It cannot edit images. See [Image generation](/tools/image-generation) for shared tool parameters.

  </Accordion>

  <Accordion title="Video generation">
    - `vydra/veo3` generates video from text. It does not accept reference images or videos.
    - `vydra/kling` applies the motion from a video to a character image. It requires one of each.

    To make Vydra the default video provider:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            video: {
              primary: "vydra/veo3",
            },
          },
        },
      },
    }
    ```

    - `vydra/kling` needs remote HTTPS URLs for the image and the motion video. Local files are not uploaded. See the [Kling API](https://www.vydra.ai/docs/models/kling).
    - Aspect ratio, resolution, watermark, and generated-audio options are not sent to Vydra.

    See [Video generation](/tools/video-generation) for shared tool parameters.

  </Accordion>

  <Accordion title="Speech synthesis">
    Set Vydra as the speech provider:

    ```json5
    {
      tts: {
        provider: "vydra",
        providers: {
          vydra: {
            apiKey: "${VYDRA_API_KEY}",
            voiceId: "21m00Tcm4TlvDq8ikWAM",
          },
        },
      },
    }
    ```

    The model defaults to `elevenlabs/tts`. The voice above ("Rachel") is the default and the only listed voice. Output is MP3.

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Provider directory" href="/providers/index" icon="list">
    Browse all available providers.
  </Card>
  <Card title="Image generation" href="/tools/image-generation" icon="image">
    Shared image tool parameters and provider selection.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="Configuration reference" href="/gateway/config-agents#agent-defaults" icon="gear">
    Agent defaults and model configuration.
  </Card>
</CardGroup>
