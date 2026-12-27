# OpenRouter

Access models from multiple providers through an OpenRouter account. Alongside
chat models, the plugin supports audio transcription, speech output, and image,
music, and video generation through OpenClaw's media features.

## Get started

Sign in or add an API key:

```bash
openclaw models auth login --provider openrouter
```

The Gateway also accepts `OPENROUTER_API_KEY`. Browse chat models with
`openclaw models list --provider openrouter`, then choose your agent's model.
Media and speech settings can select different models from chat.

For live web-grounded typed decisions, set `agents.defaults.decisionModel` to
`openrouter/parallel/decisions-fast` (or its `:free` route when available).
Parallel Decisions Fast accepts text/JSON and Boolean, choice, or score questions;
it is a decision-only model, not a conversational or tool-calling model.

Tool use, inputs, and output formats depend on the selected model and upstream
provider. See the [OpenRouter guide](https://docs.openclaw.ai/providers/openrouter)
for setup and routing options.

## Timeouts

To change a built-in wait, set the corresponding key under the top-level
`timeouts` object to a positive number of milliseconds.

| Key                                     | Default (ms) | Operation                                           |
| --------------------------------------- | -----------: | --------------------------------------------------- |
| `plugin.openrouter.image-generation`    |       180000 | Image request                                       |
| `plugin.openrouter.music-generation`    |       180000 | Music stream, including reading its response        |
| `plugin.openrouter.video-http`          |        60000 | Each video submission, status request, or download  |
| `plugin.openrouter.video-poll`          |       600000 | Total wait for a submitted video to finish polling  |
| `plugin.openrouter.media-model-catalog` |        60000 | Fetching image or video model capabilities          |
| `plugin.openrouter.speech-synthesis`    |       120000 | Speech synthesis when no TTS or call timeout is set |
| `plugin.openrouter.oauth-key-exchange`  |        30000 | Exchanging the OAuth code, not the sign-in window   |

Explicit call or feature timeouts take precedence. A supplied video generation
budget covers submission, polling, and download together; without it, the video
HTTP and polling settings apply independently.
