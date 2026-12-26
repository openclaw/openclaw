---
summary: "Generate music via music_generate across ComfyUI, fal, Google Lyria, MiniMax, and OpenRouter workflows"
read_when:
  - Generating music or audio via the agent
  - Configuring music-generation providers and models
  - Understanding the music_generate tool parameters
title: "Music generation"
sidebarTitle: "Music generation"
---

The `music_generate` tool creates music or audio with ComfyUI, fal, Google, MiniMax, or
OpenRouter.

In chat sessions it runs in the background, and the agent posts the track when it is
ready. In direct or local runs without a session, the tool waits and returns the file.

<Note>
`music_generate` only appears when at least one music provider is available. Set an API
key (an environment variable or `models.providers.<provider>.apiKey`), or configure
`agents.defaults.mediaModels.music`.
</Note>

## Quick start

<Tabs>
  <Tab title="Shared provider-backed">
    <Steps>
      <Step title="Configure auth">
        Set an API key for at least one provider — for example
        `GEMINI_API_KEY` or `MINIMAX_API_KEY`.
      </Step>
      <Step title="Pick a default model (optional)">
        ```json5
        {
          agents: {
            defaults: {
              mediaModels: {
                music: {
                  primary: "google/lyria-3-clip-preview",
                },
              },
            },
          },
        }
        ```
      </Step>
      <Step title="Ask the agent">
        _"Generate an upbeat synthpop track about a night drive through a
        neon city."_
      </Step>
    </Steps>
  </Tab>
  <Tab title="ComfyUI workflow">
    <Steps>
      <Step title="Configure the workflow">
        Configure `plugins.entries.comfy.config.music` with a workflow
        JSON and prompt/output nodes.
      </Step>
      <Step title="Cloud auth (optional)">
        For Comfy Cloud, set `COMFY_API_KEY` or `COMFY_CLOUD_API_KEY`.
      </Step>
      <Step title="Call the tool">
        ```text
        /tool music_generate prompt="Warm ambient synth loop with soft tape texture"
        ```
      </Step>
    </Steps>
  </Tab>
</Tabs>

List available providers and example models, or check the current task:

```text
/tool music_generate action=list
/tool music_generate action=status
```

Direct generation example:

```text
/tool music_generate prompt="Dreamy lo-fi hip hop with vinyl texture and gentle rain" instrumental=true
```

## Supported providers

<!-- openclaw-plugin-inventory:music-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve music generation, and availability on your host depends on installation, configuration, and credentials.
Run `openclaw infer music providers` to see providers on this host.

| Provider id      | Plugin                                      | Availability                                                |
| ---------------- | ------------------------------------------- | ----------------------------------------------------------- |
| `comfy`          | [comfy](/plugins/reference/comfy)           | [Install separately](/plugins/reference/comfy#distribution) |
| `fal`            | [fal](/plugins/reference/fal)               | Included in OpenClaw                                        |
| `google`         | [google](/plugins/reference/google)         | Included in OpenClaw                                        |
| `minimax`        | [minimax](/plugins/reference/minimax)       | Included in OpenClaw                                        |
| `minimax-portal` | [minimax](/plugins/reference/minimax)       | Included in OpenClaw                                        |
| `openrouter`     | [openrouter](/plugins/reference/openrouter) | Included in OpenClaw                                        |

<!-- openclaw-plugin-inventory:music-end -->

MiniMax registers two provider ids sharing the same models: `minimax` for
API-key auth and `minimax-portal` for OAuth. Model refs follow the auth path
(`minimax/music-2.6` vs `minimax-portal/music-2.6`); see
[MiniMax](/providers/minimax#music-generation).

Some providers offer more models:

| Provider   | Models                                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| fal        | `fal-ai/minimax-music/v2.6` (default), `fal-ai/ace-step/prompt-to-audio`, `fal-ai/stable-audio-25/text-to-audio` |
| Google     | `lyria-3-clip-preview` (default), `lyria-3-pro-preview`, `lyria-4`                                               |
| MiniMax    | `music-2.6`, `music-2.6-free`, `music-3.0`, `music-3.0-free`, `music-cover`, `music-cover-free`                  |
| OpenRouter | `google/lyria-3-pro-preview` (default), `google/lyria-3-clip-preview`                                            |

<a id="capability-matrix" />
<a id="provider-capability-modes" />

Reference images and output options depend on the provider and model. Run
`/tool music_generate action=list` to see what each one supports.

## Tool parameters

<ParamField path="prompt" type="string" required>
  Music generation prompt. Required for `action: "generate"`.
</ParamField>
<ParamField path="action" type='"generate" | "status" | "list"' default="generate">
  `"status"` returns the current session task; `"list"` inspects providers.
</ParamField>
<ParamField path="model" type="string">
  Provider/model override (e.g. `google/lyria-3-pro-preview`,
  `comfy/workflow`).
</ParamField>
<ParamField path="lyrics" type="string">
  Optional lyrics when the provider supports explicit lyric input.
</ParamField>
<ParamField path="instrumental" type="boolean">
  Request instrumental-only output when the provider supports it.
</ParamField>
<ParamField path="image" type="string">
  Single reference image path or URL.
</ParamField>
<ParamField path="images" type="string[]">
  Multiple reference images (up to 10 on supporting providers).
</ParamField>
<ParamField path="durationSeconds" type="number">
  Target duration in seconds when the provider supports duration hints.
</ParamField>
<ParamField path="format" type='"mp3" | "wav"'>
  Output format hint when the provider supports it.
</ParamField>
<ParamField path="filename" type="string">Output filename hint.</ParamField>

<Note>
Not every provider supports every parameter. OpenClaw shortens a duration that is over the
provider's maximum, and ignores other unsupported hints with a warning. Results report the
settings that were applied, with changes in `details.normalization`.
</Note>

To set the provider timeout, use `agents.defaults.mediaModels.music.timeoutMs`. The
default is 300000 ms and the minimum is 120000 ms.

## Async behavior

While a task is queued or running, another `music_generate` call in the same chat returns
its status instead of starting a second track. An identical request within 2 minutes of
completion also reuses the finished task.

<a id="task-lifecycle" />

| State       | Meaning                                                         |
| ----------- | --------------------------------------------------------------- |
| `queued`    | Waiting for the provider to accept the task.                    |
| `running`   | The provider is working, typically for 30 seconds to 3 minutes. |
| `succeeded` | The track is ready and the agent posts it.                      |
| `failed`    | Provider error or timeout. The agent reports the error.         |

## Configuration

### Model selection

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        music: {
          primary: "google/lyria-3-clip-preview",
          fallbacks: ["fal/fal-ai/minimax-music/v2.6", "minimax/music-2.6"],
        },
      },
    },
  },
}
```

### Provider selection order

OpenClaw tries providers in this order:

1. The `model` parameter from the tool call. When set, only this model is tried.
2. `agents.defaults.mediaModels.music.primary`.
3. `agents.defaults.mediaModels.music.fallbacks`, in order.
4. Auto-detection, only when no primary or fallback model is configured: the current
   default text-model provider first, then other configured providers in provider-id order.

If a provider fails, the next one is tried. If all fail, the error includes details from
each attempt. Models that cannot use the supplied reference images are skipped.

## Provider notes

<AccordionGroup>
  <Accordion title="ComfyUI">
    Depends on your workflow graph and its prompt and output nodes. Use ComfyUI when you
    need a custom workflow. See [ComfyUI](/providers/comfy).
  </Accordion>
  <Accordion title="fal">
    Lyrics and instrumental mode work only with the MiniMax model. The ACE-Step and Stable
    Audio models take a prompt only and output wav.
  </Accordion>
  <Accordion title="Google (Lyria)">
    Use `google/lyria-4` to generate an MP3 from text and optional lyrics. Use Lyria 3 for
    reference images. `lyria-3-clip-preview` outputs mp3 only, and `lyria-3-pro-preview`
    also supports wav.
  </Accordion>
  <Accordion title="MiniMax">
    Supports a prompt, optional lyrics, instrumental mode, and mp3 output, with an API key
    (`minimax`) or OAuth (`minimax-portal`).
  </Accordion>
</AccordionGroup>

<a id="choosing-the-right-path" />
<a id="live-tests" />

## Related

- [ComfyUI](/providers/comfy)
- [Configuration reference](/gateway/config-agents#agent-defaults) — `agents.defaults.mediaModels.music` config
- [Google (Gemini)](/providers/google)
- [MiniMax](/providers/minimax)
- [Models](/concepts/models) — model configuration and failover
- [Tools overview](/tools)
- [Media overview](/tools/media-overview) — how the media tools fit together
