---
summary: "Transcribe voice notes and Talk dictation on your own llmman server"
read_when:
  - You want speech to text on your own server while a hosted model replies
  - You need to troubleshoot llmman transcription
title: "llmman speech to text"
---

[llmman](/providers/llmman) can transcribe voice notes, Talk dictation and `openclaw infer audio transcribe` with your own speech model while a hosted model writes the replies. The recording goes to your llmman server and the hosted model gets the transcript. One exception: in chat, a model marked **Audio input** [gets the sound itself](/web/control-ui/chat#send-a-recording) for WAV and MP3 files and recorded clips. For transcript only, use dictation or a model without audio input. A messaging channel, a proxy on the route and a fallback provider can still handle the recording.

You need llmman 0.1.756 or newer and `ffmpeg` on the Gateway host.

## Set up

<Steps>
  <Step title="Pull a speech model">
    ```bash
    llmman pull hf.co/nvidia/nemotron-speech-streaming-en-0.6b
    ```

    About 700 MB, English only, runs on a CPU. For other languages use `hf.co/nvidia/nemotron-3.5-asr-streaming-0.6b`.

  </Step>
  <Step title="Name the model for audio">
    ```json5
    {
      models: {
        providers: {
          llmman: { baseUrl: "http://127.0.0.1:17434/v1", models: [] },
        },
      },
      tools: {
        media: {
          models: [
            {
              provider: "llmman",
              model: "hf.co/nvidia/nemotron-speech-streaming-en-0.6b",
              capabilities: ["audio"],
            },
          ],
          audio: { enabled: true },
        },
      },
    }
    ```

    Your primary chat model stays as it is. llmman has no default speech model and is never auto-detected. Entries in `tools.media.models` replace auto-detection, so list your fallbacks there too.

  </Step>
  <Step title="Check it">
    ```bash
    openclaw infer audio transcribe --file ./memo.ogg --json
    ```

    To try a model without editing config, add `--model llmman/<model>`.

  </Step>
</Steps>

For [Talk](/nodes/talk) dictation, also set `talk.transcription.provider` to `media-understanding`.

## Remote or keyed server

Set the address and key on the provider entry:

```json5
{
  models: {
    providers: {
      llmman: {
        baseUrl: "http://gpu-box.local:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        models: [],
      },
    },
  },
}
```

- The first `baseUrl` found wins: the `tools.media.models` entry, `tools.media.audio`, then `models.providers.llmman`. The default is `http://127.0.0.1:17434/v1`.
- A loopback address needs no key. Any other address needs a real one; an `Authorization` header or the `llmman-local` placeholder does not count.
- The key is sent as a bearer token, along with any configured `headers`.
- Private and LAN addresses are allowed unless `models.providers.llmman.request.allowPrivateNetwork` is `false`.

### Address format

Speech is stricter than chat. Write `http://` or `https://`, a host, an optional port and an optional path of letters, digits, `.`, `_`, `~` and `-`. Credentials, queries, fragments, `..`, spaces, a trailing dot and short IP forms such as `127.1` are refused, and nothing is sent.

### Proxies

Uploads follow `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`. With `allowPrivateNetwork: false`, they instead connect directly to an address OpenClaw has checked, and `request.proxy` is refused. An active [network proxy](/security/network-proxy) applies as usual.

`openclaw infer audio providers` checks configuration only. It does not contact the server or resolve names.

## Models tried

Run with llmman 0.1.801 on 4 to 45 second English clips.

| Model                                             | Size   | Notes                                       |
| ------------------------------------------------- | ------ | ------------------------------------------- |
| `hf.co/nvidia/nemotron-speech-streaming-en-0.6b`  | 0.7 GB | Recommended; under 4 s on a 16-core CPU     |
| `hf.co/nvidia/nemotron-3.5-asr-streaming-0.6b`    | 0.7 GB | Takes a `language` hint; a bit less precise |
| `hf.co/ggml-org/Voxtral-Mini-3B-2507-GGUF:Q4_K_M` | 3.2 GB | Chat model; output varies between runs      |
| `gemma4:12b`                                      | 7.3 GB | Slow and unreliable on long clips           |

## Limits

- Recordings are limited by `tools.media.audio.maxBytes` (20 MB). llmman takes up to an hour of audio.
- OpenClaw converts other formats to 16 kHz mono WAV with `ffmpeg`.
- Requests use `tools.media.audio.timeoutSeconds` (60).
- `tools.media.audio.language` is sent as a hint. The English model rejects other languages.
- No prompt is sent unless you set one; the Nemotron models reject prompts.

## Troubleshooting

| Error                                | Fix                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| `llmman is not reachable`            | Start `llmman serve` or fix `baseUrl`. Behind a proxy, leave private access on. |
| `cannot use the baseUrl`             | Rewrite it in the [address format](#address-format).                            |
| `HTTP 404: model ... not found`      | `llmman pull` the model on that server.                                         |
| `sent no llmman error message`       | A proxy answered. Point `baseUrl` at llmman's `/v1`.                            |
| `HTTP 401`                           | Set `apiKey` to one of the daemon's `LLMMAN_API_KEYS`.                          |
| `will not send audio`                | Set `apiKey` or `LLMMAN_API_KEY`, or use a loopback address.                    |
| `Blocked ... special-use IP address` | Remove `allowPrivateNetwork: false` to use a local or LAN server.               |
| `needs a model`                      | Add `model` to the audio entry.                                                 |
| `ffmpeg`                             | Install `ffmpeg` on the Gateway host.                                           |

## Related

- [llmman](/providers/llmman)
- [Audio and voice notes](/nodes/audio)
