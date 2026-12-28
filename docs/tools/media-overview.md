---
summary: "Image, video, music, speech, and media-understanding capabilities at a glance"
read_when:
  - Looking for an overview of OpenClaw's media capabilities
  - Deciding which media provider to configure
  - Understanding how async media generation works
title: "Media overview"
sidebarTitle: "Media overview"
---

OpenClaw generates images, videos, and music, understands inbound media, and speaks
replies aloud. The agent decides when to use each tool. A tool appears only when at
least one provider for it is configured.

For live voice conversations, use [Talk mode](/nodes/talk).

## Capabilities

<CardGroup cols={2}>
  <Card title="Image generation" href="/tools/image-generation" icon="image">
    Create and edit images from text prompts or reference images with
    `image_generate`.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Text-to-video, image-to-video, and video-to-video with `video_generate`.
  </Card>
  <Card title="Music generation" href="/tools/music-generation" icon="music">
    Generate music or audio tracks with `music_generate`.
  </Card>
  <Card title="Text-to-speech" href="/tools/tts" icon="microphone">
    Convert replies to spoken audio with the `tts` tool or `tts` config.
  </Card>
  <Card title="Media understanding" href="/nodes/media-understanding" icon="eye">
    Summarize inbound images, audio, and video.
  </Card>
  <Card title="Speech-to-text" href="/nodes/audio" icon="ear-listen">
    Transcribe inbound voice messages and Voice Call audio.
  </Card>
  <Card title="Media playback" href="/nodes/media-playback" icon="play">
    Play audio and video inline in the Control UI and native apps.
  </Card>
</CardGroup>

## Look at a video attachment

`video_view` lets the reply model look at or listen to part of a video someone sent, such as "what happens at second 3?". It is off until you allow it by name:

```json5
{ tools: { alsoAllow: ["video_view"] } }
```

It needs a model on `openai-responses` or `openai-chatgpt-responses` with image input, and `ffmpeg` and `ffprobe` on the Gateway host. Each call returns up to 8 frames, or 30 seconds of sound for models that also have audio input. OpenClaw decodes that part locally and sends it to the reply model's provider. Frames stay in the conversation like other images. Sound is sent only in the current turn. Videos in quoted messages are not available, nor are videos sent before you upgraded to a version with this tool.

## Local media files

`view_image`, `pdf`, and reference inputs for `image_generate`, `music_generate`, and
`video_generate` resolve relative paths from the task's working directory, including a
Git worktree.

| Session                             | Readable files                                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Workspace-only access               | The session's approved root, plus the Gateway's media store (browser screenshots, inbound attachments). Other paths are rejected. |
| Sandboxed                           | The sandbox filesystem only                                                                                                       |
| Unsandboxed, without workspace-only | Also other host files, when tool policy allows `read`                                                                             |

## Provider capability matrix

These pages list the providers for each capability:

- [Image generation](/tools/image-generation#supported-providers)
- [Video generation](/tools/video-generation#supported-providers)
- [Music generation](/tools/music-generation#supported-providers)
- [Text-to-speech](/tools/tts/quickstart#supported-providers)
- [Media understanding and batch transcription](/nodes/media-understanding#provider-support-matrix)

### Realtime transcription

<!-- openclaw-plugin-inventory:realtime-transcription-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve realtime transcription, and availability on your host depends on installation, configuration, and credentials.

| Provider id  | Plugin                                      | Availability                                                  |
| ------------ | ------------------------------------------- | ------------------------------------------------------------- |
| `deepgram`   | [deepgram](/plugins/reference/deepgram)     | Included in OpenClaw                                          |
| `elevenlabs` | [elevenlabs](/plugins/reference/elevenlabs) | Included in OpenClaw                                          |
| `google`     | [google](/plugins/reference/google)         | Included in OpenClaw                                          |
| `mistral`    | [mistral](/plugins/reference/mistral)       | [Install separately](/plugins/reference/mistral#distribution) |
| `openai`     | [openai](/plugins/reference/openai)         | Included in OpenClaw                                          |
| `xai`        | [xai](/plugins/reference/xai)               | Included in OpenClaw                                          |

<!-- openclaw-plugin-inventory:realtime-transcription-end -->

### Realtime voice

<!-- openclaw-plugin-inventory:realtime-voice-start -->

<!-- Generated from plugin manifests. Run `pnpm plugins:inventory:gen` to rebuild. -->

These repository plugins serve realtime voice, and availability on your host depends on installation, configuration, and credentials.

| Provider id          | Plugin                              | Availability         |
| -------------------- | ----------------------------------- | -------------------- |
| `google`             | [google](/plugins/reference/google) | Included in OpenClaw |
| `grok-voice`         | [xai](/plugins/reference/xai)       | Included in OpenClaw |
| `openai`             | [openai](/plugins/reference/openai) | Included in OpenClaw |
| `vllm-omni-duplex`   | [vllm](/plugins/reference/vllm)     | Included in OpenClaw |
| `xai`                | [xai](/plugins/reference/xai)       | Included in OpenClaw |
| `xai-realtime-voice` | [xai](/plugins/reference/xai)       | Included in OpenClaw |

<!-- openclaw-plugin-inventory:realtime-voice-end -->

Realtime voice is two-way audio for Talk `realtime` mode. Realtime transcription is
one-way audio-to-text.

## Async vs synchronous

Image, video, and music generation run in the background in chat sessions. The tool
returns a task id, and the agent keeps responding to other messages. When the provider
finishes, the agent posts the result. If the agent cannot reply, OpenClaw sends the media
directly. Video can take from 30 seconds to several minutes.

Text-to-speech is synchronous and attaches audio to the reply.

## Speech-to-text and Voice Call

Any configured provider that supports audio transcription can transcribe voice messages
through `tools.media.audio`. To list the providers on your host, run
`openclaw capability audio providers`. See the
[provider matrix](/nodes/media-understanding#provider-support-matrix).

For live audio, use a [realtime transcription](#realtime-transcription) provider or
[Talk mode](/nodes/talk).

## Provider mappings (how vendors split across surfaces)

See the [Plugin inventory](/plugins/plugin-inventory) for each plugin's declared capabilities.

## Related

- [Image generation](/tools/image-generation)
- [Video generation](/tools/video-generation)
- [Music generation](/tools/music-generation)
- [Text-to-speech](/tools/tts)
- [Media playback](/nodes/media-playback)
- [Media understanding](/nodes/media-understanding)
- [Audio nodes](/nodes/audio)
- [Talk mode](/nodes/talk)
