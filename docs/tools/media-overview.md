---
summary: "Image, video, music, speech, and media-understanding capabilities at a glance"
read_when:
  - Looking for an overview of OpenClaw's media capabilities
  - Deciding which media provider to configure
  - Understanding how async media generation works
title: "Media overview"
sidebarTitle: "Media overview"
---

OpenClaw generates images, videos, and music, understands inbound media
(images, audio, video), and speaks replies aloud with text-to-speech. All
media capabilities are tool-driven: the agent decides when to use them based
on the conversation, and each tool only appears when at least one backing
provider is configured.

Live speech uses the Talk session contract instead of the one-shot media tool
path. Talk has three modes: provider-native `realtime`, local or streaming
`stt-tts`, and `transcription` for observe-only speech capture. Those modes
share provider catalogs, event envelopes, and cancellation semantics with
telephony, meetings, browser realtime, and native push-to-talk clients.

## Capabilities

<CardGroup cols={2}>
  <Card title="Image generation" href="/tools/image-generation" icon="image">
    Create and edit images from text prompts or reference images via
    `image_generate`. Async in chat sessions — runs in the background and
    posts the result when ready.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Text-to-video, image-to-video, and video-to-video via `video_generate`.
    Async — runs in the background and posts the result when ready.
  </Card>
  <Card title="Music generation" href="/tools/music-generation" icon="music">
    Generate music or audio tracks via `music_generate`. Async in chat
    sessions on the shared media-generation task lifecycle.
  </Card>
  <Card title="Text-to-speech" href="/tools/tts" icon="microphone">
    Convert outbound replies to spoken audio via the `tts` tool plus
    `tts` config. Synchronous.
  </Card>
  <Card title="Media understanding" href="/nodes/media-understanding" icon="eye">
    Summarize inbound images, audio, and video using vision-capable model
    providers and dedicated media-understanding plugins.
  </Card>
  <Card title="Speech-to-text" href="/nodes/audio" icon="ear-listen">
    Transcribe inbound voice messages through batch STT or Voice Call
    streaming STT providers.
  </Card>
  <Card title="Media playback" href="/nodes/media-playback" icon="play">
    Play assistant audio and video inline across the Control UI and native
    apps, with managed access and portable playback renditions.
  </Card>
</CardGroup>

## Local media files

`view_image`, `pdf`, and reference inputs for `image_generate`, `music_generate`,
and `video_generate` use the task's working directory for relative paths. A task
running in a Git worktree can read media from that worktree even when the agent's
default workspace is elsewhere.

Workspace-only access follows the session's approved filesystem root, which can
include parent directories of the current working directory. Host tools can also
read the Gateway's media store, including browser screenshots and staged inbound
attachments. Paths and symlinks outside these roots are rejected. Sandboxed tools
read through the sandbox filesystem; selecting a host worktree does not grant
access outside the sandbox.

Without workspace-only access, unsandboxed media tools can also load other host
files when the current turn's tool policy allows `read`. Denying `read` keeps
these tools within their existing media, workspace, and approved attachment roots.

## Provider capability matrix

Provider tables are generated from plugin manifests and distinguish included
plugins from plugins you install separately:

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

Realtime voice means provider-native bidirectional audio for Talk `realtime` mode.
Realtime transcription is one-way audio-to-text, including Voice Call streaming STT.

## Async vs synchronous

| Capability     | Mode         | Why                                                                                                  |
| -------------- | ------------ | ---------------------------------------------------------------------------------------------------- |
| Image          | Asynchronous | Provider processing can outlive a chat turn; generated attachments use the shared completion path.   |
| Text-to-speech | Synchronous  | Provider responses return in seconds; attached to the reply audio.                                   |
| Video          | Asynchronous | Provider processing takes 30 s to several minutes; slow queues can run up to the configured timeout. |
| Music          | Asynchronous | Same provider-processing characteristic as video.                                                    |

For async tools, OpenClaw submits the request to the provider, returns a task
id immediately, and tracks the job in the media runtime. The agent continues
responding to other messages while the job runs. When the provider finishes,
OpenClaw wakes the agent with the generated media paths so it can tell the
user through the session's normal visible-reply mode: automatic final reply
delivery when configured, or `message(action="send")` when the session requires
the message tool. If the requester session is inactive or its active wake
fails, and some generated media is still missing from the completion reply,
OpenClaw sends a direct fallback with only the missing media, without duplicate
sends on retries. Media
already delivered by the completion reply is not posted again.

If completion delivery cannot be confirmed and the original session still exists,
OpenClaw tries to retain the generated media references in that session's history.
Completion stays bound to the original session and storage location; a replacement
session never receives it. Transient queue admission failures use a bounded retry.
If both queue admission and history storage remain unavailable, the completion
ends with a diagnostic and process-local media references; durable recovery is
not guaranteed. The local history notice does not resend media to the channel.

## Speech-to-text and Voice Call

Every configured provider whose plugin supports audio transcription can
transcribe inbound audio through the batch `tools.media.audio` path. The
[media-understanding provider matrix](/nodes/media-understanding#provider-support-matrix)
lists the bundled ones; `openclaw capability audio providers` lists the ones
on a host. Channel plugins that preflight a
voice note for mention gating or command parsing mark the transcribed
attachment on the inbound context, so the shared media-understanding pass
reuses that transcript instead of making a second STT call for the same
audio.

Plugins declaring realtime transcription can stream live audio to text without
waiting for a completed recording. See [Realtime transcription](#realtime-transcription).

For live user conversations, prefer [Talk mode](/nodes/talk). Batch audio
attachments stay on the media path; browser realtime, native push-to-talk,
telephony, and meeting audio should use Talk events and the session-scoped
catalogs returned by the Gateway.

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
