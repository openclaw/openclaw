---
summary: "Run models, images, audio, speech, video, web search, and embeddings from the command line"
read_when:
  - Running a model, image, audio, video, web, or embedding request from a terminal or script
  - Testing whether a provider and its credentials work
title: "Inference CLI"
---

`openclaw infer` sends one request to a provider you have configured and prints the
result. Use it in scripts or to test a provider. `openclaw capability` is an alias.

## Command tree

```text
openclaw infer
  list
  inspect
  model      run | list | inspect | providers | auth login | auth logout | auth status
  image      generate | edit | describe | describe-many | providers
  audio      transcribe | providers
  tts        convert | voices | providers | personas | status | enable | disable
             | set-provider | set-persona
  video      generate | describe | providers
  music      providers
  web        search | fetch | providers
  embedding  create | providers
```

`infer list` and `infer inspect --name <capability>` print this as data.

## Common tasks

| Task                     | Command                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| Run a prompt             | `openclaw infer model run --prompt "..." --json`                                              |
| Ask about an image       | `openclaw infer model run --prompt "Describe this" --file ./image.png --model provider/model` |
| Generate an image        | `openclaw infer image generate --prompt "..." --json`                                         |
| Edit an image            | `openclaw infer image edit --file ./logo.png --prompt "..." --json`                           |
| Describe an image or URL | `openclaw infer image describe --file ./image.png --prompt "..." --json`                      |
| Transcribe audio         | `openclaw infer audio transcribe --file ./memo.m4a --json`                                    |
| Create speech            | `openclaw infer tts convert --text "..." --output ./speech.mp3 --json`                        |
| Generate a video         | `openclaw infer video generate --prompt "..." --json`                                         |
| Describe a video         | `openclaw infer video describe --file ./clip.mp4 --json`                                      |
| Search the web           | `openclaw infer web search --query "..." --json`                                              |
| Fetch a web page         | `openclaw infer web fetch --url https://example.com --json`                                   |
| Create embeddings        | `openclaw infer embedding create --text "..." --json`                                         |

## Behavior

**Choosing a model.** Use `--model <provider/model>`, always with the provider, or
`--provider` where the command has it. Without them, the configured default is used.

**Choosing an agent.** With several agents, pass `--agent <id>` to use that agent's
models and credentials. Without it, commands use
`agents.defaults.systemAgent.agentId` or the only agent.

**Gateway or local.** Commands run locally and do not need a Gateway, with these
exceptions:

- `model run` goes through a running local Gateway. `model run --local` is refused
  while that Gateway runs; stop it first. Run several local `model run` commands one
  at a time.
- `tts status` needs a running Gateway.
- While a Gateway runs, other commands can use a saved sign-in but not renew it. If
  the sign-in has expired, the command stops and tells you to use the Gateway, retry
  after its next turn, or stop it.
- `model auth login` goes through a running Gateway. `model auth logout` needs the
  Gateway stopped.

**Output files.** An existing `--output` file is replaced only after the new file is
complete. The extension can change to match the returned format, so read the path
from `outputs[].path`.

**Interrupting.** Ctrl-C cancels the request. A request that already runs in the
Gateway may continue there.

## Model

```bash
openclaw infer model run --prompt "Reply with exactly: smoke-ok" --json
openclaw infer model run --prompt-file ./prompts/judge.txt --json
openclaw infer model run --prompt-stdin --json < ./prompts/judge.txt
openclaw infer model run --prompt "Use more reasoning here" --thinking high --json
openclaw infer model run --local --model ollama/qwen2.5vl:7b --prompt "Describe this image." --file ./photo.jpg --json
openclaw infer model inspect --model gpt-6-astra --json
```

`model run` sends only your prompt, without chat history, workspace files, or tools.
For a full agent turn, use [`openclaw agent`](/cli/agent).

| Option                 | Description                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `--prompt <text>`      | The prompt. Use exactly one of the three prompt options.                                                                        |
| `--prompt-file <path>` | Read the prompt from a UTF-8 file, up to 1 MiB, inside the current directory. Links are rejected.                               |
| `--prompt-stdin`       | Read the prompt from standard input, up to 1 MiB.                                                                               |
| `--file <path>`        | Attach an image. Repeat for more. The model must accept images; through the Gateway, images are described for text-only models. |
| `--model <model>`      | Provider and model. With `--gateway`, this needs a trusted-operator credential.                                                 |
| `--thinking <level>`   | `off`, `minimal`, `low`, `medium`, `high`, `adaptive`, `xhigh`, or `max`. `adaptive` means `medium` here.                       |
| `--local`, `--gateway` | Force where the request runs.                                                                                                   |

- The command exits non-zero when the response is empty or fails, even if part of the
  text arrived.
- Through the Gateway, the CLI waits two minutes for the first output and two minutes
  between outputs. A model that does not stream must finish within two minutes. A
  timeout does not stop the model in the Gateway.
- A rate-limit error means retry later. A billing or quota error means check your
  provider account.
- For Mistral Medium 3.5 with high reasoning, do not set the temperature to `0`.
- `model list`, `model inspect`, and `model providers` show the selected agent's
  models. To choose an agent, use `infer model --agent <id> list`.

To test one account, use `--gateway --model provider/model@profile`. If that account
fails, another can answer. It was the one you asked for only if
`requestedAuthProfileIdHash` equals `authProfileIdHash` in the JSON. Failed accounts
are listed in `attempts`.

## Image

```bash
openclaw infer image generate --model openai/gpt-image-1.5 --output-format png --background transparent --prompt "simple red circle sticker on a transparent background" --json
openclaw infer image generate --model openai/gpt-image-2 --quality low --prompt "low-cost draft poster" --json
openclaw infer image edit --file ./poster.png --prompt "make this a vertical story ad" --size 2160x3840 --aspect-ratio 9:16 --resolution 4K --json
openclaw infer image describe --file https://example.com/photo.png --json
openclaw infer image describe-many --file ./before.png --file ./after.png --prompt "Compare the screenshots and list visible UI changes" --json
```

| Option                                     | Commands           | Description                                                                                                                         |
| ------------------------------------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `--size`, `--aspect-ratio`, `--resolution` | `generate`, `edit` | Shape of the image. Aspect ratios use `W:H`, for example `16:9`.                                                                    |
| `--output-format`, `--background`          | `generate`, `edit` | File format and background. For a transparent OpenAI image, use the first example above.                                            |
| `--quality <value>`                        | `generate`, `edit` | `low`, `medium`, `high`, `xhigh`, `max`, or `auto`.                                                                                 |
| `--openai-moderation low\|auto`            | `generate`, `edit` | OpenAI only. `--openai-background` is an alias for `--background`.                                                                  |
| `--count <n>`                              | `generate`, `edit` | Number of images.                                                                                                                   |
| `--output <path>`                          | `generate`, `edit` | Where to save the image.                                                                                                            |
| `--prompt <text>`                          | all                | What to create, change, or look for. Without it, `describe` uses the media model entry's `prompt`, then `tools.media.image.prompt`. |
| `--timeout-ms <ms>`                        | all                | Raise this for slow local models.                                                                                                   |

Options that a provider does not support are listed in `ignoredOverrides`.

`image providers --json` lists providers in the order they are tried: `selected` is
the first, and `available` means that it is ready to use. `video providers` and
`music providers` work the same way.

`image describe --model` tries that model first, then
`agents.defaults.imageModel.fallbacks`. Remote image URLs follow the normal
media-fetch rules.

For local vision models, see [Ollama](/providers/ollama#vision-and-image-description)
and [llmman](/providers/llmman#vision-and-image-description).

If the vision model runs on its own server or needs its own token, set `baseUrl` and
either `request.auth` (`mode: "authorization-bearer"` and `token`) or
`request.headers.Authorization` on its media model entry. You can also set `baseUrl`
and the header under `tools.media.image`. Tokens can be
[SecretRefs](/gateway/secrets).

## Audio

```bash
openclaw infer audio transcribe --file ./team-sync.m4a --language en --prompt "Focus on names and action items" --json
openclaw infer audio transcribe --file ./memo.m4a --model openai/whisper-1 --json
```

With `--model`, only that model gets the file; there is no fallback. The auth
`profile` and headers of a matching `tools.media.models` entry apply.

Local WebM and MP4 recordings need `ffprobe`, which comes with FFmpeg. Without it,
use a WAV copy.

If the transcription ran through a command-line tool, `model` in the result is the
command, not the speech model it loaded.

## TTS

```bash
openclaw infer tts convert --text "Your build is complete" --output ./build-complete.mp3 --json
openclaw infer tts convert --provider xiaomi --text "Provider-only selection" --output ./xiaomi.mp3 --json
openclaw infer tts convert --channel telegram --text "Voice-note format" --output ./voice.ogg --json
openclaw infer tts providers --json
```

- `--provider <id>` picks a provider and keeps its default model. `--voice <id>` picks
  a voice.
- `--channel <id>` only picks the audio format that suits the channel. It does not
  send anything.
- `--output` does not work with a remote Gateway.
- Use `tts voices`, `tts personas`, `tts set-provider`, and `tts set-persona` to change
  the voice settings.

## Video

```bash
openclaw infer video generate --prompt "slow drone shot over a forest lake" --resolution 768P --duration 6 --json
openclaw infer video describe --file ./clip.mp4 --model openai/gpt-5.4-mini --json
```

- `video generate` accepts `--size`, `--aspect-ratio`, `--resolution`, `--duration`
  (seconds, at least 1), `--audio`, `--watermark`, and `--timeout-ms`.
- If the file name must change to fit the result and that file already exists, the
  command stops. Choose another name.
- `video describe --model` has no fallback, like `audio transcribe`. Files over
  `tools.media.video.maxBytes` are skipped.

## Web

```bash
openclaw infer web search --query "OpenClaw docs" --json
openclaw infer web fetch --url https://docs.openclaw.ai/cli/infer --json
openclaw infer web providers --json
```

Both `search` and `fetch` accept `--provider <id>`. `search` also accepts
`--limit <n>`, and `fetch` accepts `--format <format>`. `web providers` lists the
available, configured, and selected providers.

## Embedding

```bash
openclaw infer embedding create --text "friendly lobster" --json
openclaw infer embedding create --text "customer support ticket: delayed shipment" --model openai/text-embedding-3-large --json
```

Repeat `--text` for several inputs. Without `--model` or `--provider`, the command
uses the agent's memory embedding model, or the default provider when memory search
is off or uses keywords only. An explicit `--model` always wins. With only
`--provider <id>`, a provider keeps its standalone default model, route and
dimensions when it has one, including runtime-selected defaults such as GitHub
Copilot. A custom OpenAI-compatible provider without a standalone default reuses
the selected agent's memory model, route and dimensions only when
`memory.search.provider` names that same provider. Otherwise pass
`--model <provider>/<model>` explicitly. `--provider auto` keeps the selected
adapter's standalone default model (`text-embedding-3-small` for the bundled OpenAI
adapter) and requires `--model` when that adapter has no standalone default. Text
output shows only the first eight values; use `--json` for all of them.

## JSON output

```json
{
  "ok": true,
  "capability": "image.generate",
  "transport": "local",
  "provider": "openai",
  "model": "gpt-image-2",
  "attempts": [],
  "outputs": []
}
```

| Field                             | Meaning                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------ |
| `ok`, `error`                     | Whether the request worked, and why not.                                       |
| `capability`, `provider`, `model` | What ran.                                                                      |
| `transport`                       | `local` or `gateway`.                                                          |
| `attempts`                        | Providers or accounts tried.                                                   |
| `inputs`                          | Images sent with the request.                                                  |
| `outputs`                         | Results. For media: `path`, `mimeType`, `size`, and dimensions.                |
| `ignoredOverrides`                | Options that the provider does not support.                                    |
| `usage`                           | Token counts and recorded cost for the whole run. Missing values are left out. |
| `lastCallUsage`                   | The same for the last model call only.                                         |
| `usageReport.state`               | `"unavailable"` when the provider reports no usage.                            |

## Related

- [CLI reference](/cli)
- [Models](/concepts/models)
