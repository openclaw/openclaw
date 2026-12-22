---
summary: "Vercel AI Gateway setup (auth + model selection)"
title: "Vercel AI gateway"
read_when:
  - You want to use Vercel AI Gateway with OpenClaw
  - You need the API key env var or CLI auth choice
---

The [Vercel AI Gateway](https://vercel.com/ai-gateway) provides a unified API to
access hundreds of models through a single endpoint.

| Property      | Value                                  |
| ------------- | -------------------------------------- |
| Provider      | `vercel-ai-gateway`                    |
| Package       | `@openclaw/vercel-ai-gateway-provider` |
| Auth          | `AI_GATEWAY_API_KEY`                   |
| API           | Anthropic Messages compatible          |
| Base URL      | `https://ai-gateway.vercel.sh`         |
| Model catalog | Auto-discovered via `/v1/models`       |

## Getting started

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/vercel-ai-gateway-provider
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Set the API key">
    ```bash
    openclaw onboard --auth-choice ai-gateway-api-key
    ```
  </Step>
  <Step title="Check the default model">
    Onboarding sets the default to the first
    [recommended model](/concepts/recommended-models) that your key can use.
    To choose another, set any model from the list below:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "vercel-ai-gateway/<model-id>" },
        },
      },
    }
    ```

  </Step>
  <Step title="Verify the model is available">
    ```bash
    openclaw models list --provider vercel-ai-gateway
    ```
  </Step>
</Steps>

## Non-interactive example

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice ai-gateway-api-key \
  --ai-gateway-api-key "$AI_GATEWAY_API_KEY"
```

## Token Pass

To use a [Vercel Token Pass](https://vercel.com/docs/ai-gateway/token-pass) key,
enter it with the same auth choice. The model list then shows only the models
that key can use.

## Model ID shorthand

You can omit the `anthropic/` prefix for Claude models:

| Shorthand                           | Full model ref                                |
| ----------------------------------- | --------------------------------------------- |
| `vercel-ai-gateway/claude-opus-4.6` | `vercel-ai-gateway/anthropic/claude-opus-4.6` |
| `vercel-ai-gateway/opus-4.6`        | `vercel-ai-gateway/anthropic/claude-opus-4-6` |

## Advanced configuration

<AccordionGroup>
  <Accordion title="Environment variable for daemon processes">
    If the OpenClaw Gateway runs as a daemon (launchd/systemd), set
    `AI_GATEWAY_API_KEY` in `~/.openclaw/.env` or through `env.shellEnv`. A key
    exported only in an interactive shell is not visible to the daemon.

  </Accordion>

  <Accordion title="Provider routing">
    The prefix in the model ref selects the upstream provider. For example,
    `vercel-ai-gateway/openai/gpt-5.5` goes to OpenAI. One `AI_GATEWAY_API_KEY`
    covers all upstream providers.
  </Accordion>
  <Accordion title="Text-to-speech">
    The plugin registers AI Gateway as a [text-to-speech](/tools/tts) provider.
    Replies are synthesized through AI Gateway's native speech endpoint with the
    same API key used for chat. The default model is `openai/tts-1`; any AI
    Gateway speech model works, for example `elevenlabs/eleven-v3`,
    `google/gemini-3.8-flash-tts`, or `microsoft/mai-voice-2.1-flash`:

    ```json5
    {
      tts: {
        provider: "vercel-ai-gateway",
        providers: {
          "vercel-ai-gateway": { model: "openai/tts-1-hd", speakerVoice: "nova" },
        },
      },
    }
    ```

    Voice ids are upstream-specific and AI Gateway has no voice listing
    endpoint, so set `speakerVoice` to a voice the chosen model supports.
    Voice-note targets get Ogg/Opus: OpenClaw transcodes other formats with
    `ffmpeg`. See the [field reference](/tools/tts/field-reference#vercel-ai-gateway).

  </Accordion>
  <Accordion title="Thinking levels">
    `anthropic/...` models use the Claude thinking levels, with the adaptive
    default for Claude 4.6. `openai/...` models `gpt-5.2` and newer, and Codex
    variants from `gpt-5.1-codex`, also offer `/think xhigh`. Other models use the
    standard levels unless their catalog lists more.
  </Accordion>
  <Accordion title="App attribution">
    Requests to `ai-gateway.vercel.sh` carry `HTTP-Referer: https://openclaw.ai`
    and `X-Title: OpenClaw`. Requests through a custom proxy `baseUrl` do not.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    General troubleshooting and FAQ.
  </Card>
</CardGroup>
