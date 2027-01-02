---
summary: "Runway video generation setup in OpenClaw"
title: "Runway"
read_when:
  - You want to use Runway video generation in OpenClaw
  - You need the Runway API key/env setup
  - You want to make Runway the default video provider
---

OpenClaw includes the `runway` provider for hosted video generation, enabled by default.

| Property        | Value                                                 |
| --------------- | ----------------------------------------------------- |
| Provider id     | `runway`                                              |
| Auth env vars   | `RUNWAYML_API_SECRET` (preferred) or `RUNWAY_API_KEY` |
| Onboarding flag | `--auth-choice runway-api-key`                        |
| Direct CLI flag | `--runway-api-key <key>`                              |
| Default model   | `runway/gen4.5`                                       |

<a id="configuration" />

## Getting started

<Steps>
  <Step title="Set the API key">
    ```bash
    openclaw onboard --auth-choice runway-api-key
    ```
  </Step>
  <Step title="Set Runway as the default video provider">
    ```bash
    openclaw config set agents.defaults.mediaModels.video.primary "runway/gen4.5"
    ```
  </Step>
  <Step title="Generate a video">
    Ask the agent to generate a video. Runway will be used automatically.
  </Step>
</Steps>

## Supported modes and models

The same model id can serve more than one mode.

| Mode           | Models                                                  | Reference input         |
| -------------- | ------------------------------------------------------- | ----------------------- |
| Text-to-video  | `gen4.5` (default), `veo3.1`, `veo3.1_fast`, `veo3`     | None                    |
| Image-to-video | `gen4.5`, `gen4_turbo`, `veo3.1`, `veo3.1_fast`, `veo3` | 1 local or remote image |
| Video-to-video | `aleph2`                                                | 1 local or remote video |

Remote images and videos keep their original URLs. Large local files are sent
through [Runway's temporary uploads](https://docs.dev.runwayml.com/assets/uploads/),
which require purchased credits.

`veo3.1` and `veo3.1_fast` default to 4 seconds and accept 4, 6, or 8 seconds.
Fractional durations are rounded first. Both generate audio by default, which
affects pricing. Set `audio: false` in `video_generate` for silent video.

The older `veo3` model accepts only 8 seconds. For new requests, use a model in
[Runway's current catalog](https://docs.dev.runwayml.com/guides/models/).

| Aspect ratios                        | Allowed values                                            |
| ------------------------------------ | --------------------------------------------------------- |
| Text-to-video and Veo image-to-video | `16:9`, `9:16`                                            |
| Other image-to-video                 | `1:1`, `16:9`, `9:16`, `3:4`, `4:3`, `21:9`               |
| Aleph video edits                    | `1:1`, `16:9`, `9:16`, `3:4`, `4:3`, `21:9`, `3:2`, `2:3` |

For a square image-to-video output, use `runway/gen4.5` or `runway/gen4_turbo`.
With Veo, `video_generate` changes a square hint to a supported ratio.

Veo videos are 720p by default. For 1080p, set `size` to `1920x1080` or
`1080x1920` in `video_generate`.

Runway [retired `gen4_aleph` and `gen3a_turbo`](https://docs.dev.runwayml.com/changelog/#gen-3-alpha-turbo-and-gen-4-aleph-sunset).
Use `runway/aleph2` for video edits, or `runway/gen4.5` or `runway/gen4_turbo`
for image animation. For Aleph edits, omit the aspect ratio to keep the input
framing.

## Recovering a finished video

If Runway finishes a video but its download stalls or disconnects, the error includes
the Runway task ID. Use that ID to retrieve the completed video through the Runway API instead
of starting another generation. The failed download does not return a local file.

## Advanced configuration

Set custom headers, proxy settings, and private-network policy for Runway API
requests in `models.providers.runway.request`. Generated video downloads do not
use those credentials or private-network exceptions.

## Related

<CardGroup cols={2}>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared tool parameters, provider selection, and async behavior.
  </Card>
  <Card title="Configuration reference" href="/gateway/config-agents#agent-defaults" icon="gear">
    Agent default settings including `mediaModels.video`.
  </Card>
</CardGroup>
