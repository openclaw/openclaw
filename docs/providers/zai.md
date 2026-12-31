---
summary: "Use Z.AI (GLM models) with OpenClaw"
read_when:
  - You want Z.AI / GLM models in OpenClaw
  - You need a simple ZAI_API_KEY setup
title: "Z.AI"
---

Z.AI is the API platform for **GLM** models. Create your API key in the
[Z.AI console](https://z.ai/manage-apikey/apikey-list).

| Property | Value                                        |
| -------- | -------------------------------------------- |
| Provider | `zai`                                        |
| Package  | `@openclaw/zai-provider`                     |
| Auth     | `ZAI_API_KEY` (legacy alias: `Z_AI_API_KEY`) |
| API      | Z.AI Chat Completions (Bearer auth)          |

## GLM models

GLM is a model family, not a separate provider. In OpenClaw, GLM models use
refs such as `zai/glm-5.4`: provider `zai`, model id `glm-5.4`.

## Getting started

Install the provider plugin first:

```bash
openclaw plugins install @openclaw/zai-provider
```

<Tabs>
  <Tab title="Auto-detect endpoint">
    **Best for:** most users. OpenClaw checks supported Z.AI endpoints with your API key and applies the correct base URL automatically.

    <Steps>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice zai-api-key
        ```
      </Step>
      <Step title="Verify the model is listed">
        ```bash
        openclaw models list --all --provider zai
        ```
      </Step>
    </Steps>

  </Tab>

  <Tab title="Explicit regional endpoint">
    **Best for:** users who want to force a specific Coding Plan or general API surface.

    <Steps>
      <Step title="Pick the right onboarding choice">
        ```bash
        # Coding Plan Global (recommended for Coding Plan users)
        openclaw onboard --auth-choice zai-coding-global

        # Coding Plan CN (China region)
        openclaw onboard --auth-choice zai-coding-cn

        # General API
        openclaw onboard --auth-choice zai-global

        # General API CN (China region)
        openclaw onboard --auth-choice zai-cn
        ```
      </Step>
      <Step title="Verify the model is listed">
        ```bash
        openclaw models list --all --provider zai
        ```
      </Step>
    </Steps>

  </Tab>
</Tabs>

### Endpoints

| Onboarding choice   | Base URL                                      | Default model |
| ------------------- | --------------------------------------------- | ------------- |
| `zai-global`        | `https://api.z.ai/api/paas/v4`                | `glm-5.2`     |
| `zai-cn`            | `https://open.bigmodel.cn/api/paas/v4`        | `glm-5.2`     |
| `zai-coding-global` | `https://api.z.ai/api/coding/paas/v4`         | `glm-5.4`     |
| `zai-coding-cn`     | `https://open.bigmodel.cn/api/coding/paas/v4` | `glm-5.4`     |

`zai-api-key` checks your key against these endpoints and picks one, Coding Plan
first. If your Coding Plan key cannot use `glm-5.4`, it selects `glm-5.1` or
`glm-4.7` instead. Use an explicit choice to force an endpoint.

The standard `zai` provider uses the OpenAI Chat Completions endpoints above.
Only the optional Claude Code CLI runtime uses Z.AI's Anthropic-compatible URL.

<a id="native-claude-agent-sdk-runtime" />

## Claude Code CLI runtime

For a Z.AI Global Coding Plan model, OpenClaw can run the Claude Code CLI
against Z.AI's Anthropic-compatible endpoint. The runtime ID is
`zai-claude-agent-sdk`, but OpenClaw launches the CLI, not the Agent SDK.
The CLI uses OpenClaw's MCP bridge, tool permissions, and resumable sessions.
Z.AI still supplies the model and credentials.

This option requires a host with the shared Claude Code backend and its bundled
Anthropic plugin. If either is unavailable, leave the runtime unset to use
standard Z.AI Chat Completions.

Choose the runtime explicitly for the model you want to run:

```json5
{
  agents: {
    defaults: {
      model: { primary: "zai/glm-4.7" },
      models: {
        "zai/glm-4.7": {
          agentRuntime: { id: "zai-claude-agent-sdk" },
        },
      },
    },
  },
}
```

The backend clears inherited `ANTHROPIC_*` routing variables and applies
`https://api.z.ai/api/anthropic` itself. It passes the selected Z.AI API key as
Claude Code's protected bearer-token input; do not add an Anthropic key or
endpoint override to this configuration. Z.AI currently documents this
Anthropic endpoint for its Global Coding Plan, so use the normal OpenAI
Chat-Completions route for regional endpoints.

## Rate limits and overloads

Z.AI serves [agent tools such as OpenClaw](https://docs.z.ai/devpack/tool/others)
on a best-effort basis. Requests can hit temporary limits at busy times,
typically around 2-6 PM Singapore time.
[Coding Plan limits](https://docs.z.ai/devpack/usage-policy) depend on your plan
tier.

| [Error code](https://docs.z.ai/api-reference/api-code) | Meaning                        |
| ------------------------------------------------------ | ------------------------------ |
| `1302`                                                 | Rate limit reached             |
| `1305`                                                 | Service temporarily overloaded |

For a temporary `429` or `1305`, wait and retry. If failures continue outside busy
times, or affect only one model or endpoint, check your configuration:

```bash
openclaw models list --all --provider zai
openclaw config get models.providers.zai.baseUrl
```

Use a Coding Plan endpoint with a Coding Plan key, and a general API endpoint
with a general API key. If the pairing is right and failures persist, check your
plan with Z.AI.

## Config example

```json5
{
  env: { vars: { ZAI_API_KEY: "sk-..." } },
  models: {
    providers: {
      zai: {
        // GLM-5.4 uses the Coding Plan endpoint.
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
      },
    },
  },
  agents: { defaults: { model: { primary: "zai/glm-5.4" } } },
}
```

## Built-in catalog

Run `openclaw models list --all --provider zai` to see the models your installed
version knows:

| Model ref                  | Notes                                                              |
| -------------------------- | ------------------------------------------------------------------ |
| `zai/glm-5.4`              | Coding Plan default; text and image input; 1,048,576-token context |
| `zai/glm-5.3`              | Flagship coding and agent model; 1,048,576-token context           |
| `zai/glm-5.3-flash`        | Multimodal text and image model; 1,048,576 context                 |
| `zai/glm-5.3-flashx`       | Fast multimodal model (200 tok/s, Standard API); 1,048,576 context |
| `zai/glm-5.3-flashx-legal` | Legal-workflow multimodal model (Standard API); 1,048,576 context  |
| `zai/glm-5.2`              | General API default; 1M context                                    |
| `zai/glm-5-turbo`          | OpenClaw-optimized text model; 200K context                        |
| `zai/glm-5v-turbo`         | Multimodal coding model; 200K context                              |
| `zai/glm-5.1`              | Deprecated; hidden unless configured; use GLM-5.2                  |

GLM-5.4 also accepts video and files, but OpenClaw sends it only text and images.

Cost estimates use Z.AI's [API pricing](https://docs.z.ai/guides/overview/pricing)
without temporary discounts. GLM-5.4 shows zero cost because it uses Coding Plan
quota. See the [subscription page](https://z.ai/subscribe) for plan pricing.

Z.AI currently routes Coding Plan requests for GLM-5.2 and GLM-5.1 to GLM-5.3.

## Video generation

The same plugin and key support the
[video generation tool](/tools/video-generation) with `zai/cogvideox-3` by default.

| Setting                   | Values                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Input                     | Text, or one PNG/JPEG image up to 5 MB, local or remote. No video references                                                          |
| Duration                  | 5 or 10 seconds                                                                                                                       |
| Size                      | `1280x720` (default), `720x1280`, `1024x1024`, `1920x1080`, `1080x1920`, `2048x1080`, `3840x2160`; other hints map to the nearest one |
| `audio`                   | Off by default; `true` enables sound                                                                                                  |
| `providerOptions.quality` | `speed` or `quality`                                                                                                                  |
| `providerOptions.fps`     | `30` or `60`                                                                                                                          |

Video always uses the general API endpoint in your configured region. With a
Coding Plan setup, you also need API access and billing for that endpoint.

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        video: { primary: "zai/cogvideox-3" },
      },
    },
  },
}
```

## Thinking levels

| Model             | Levels                       | Default | Notes                                               |
| ----------------- | ---------------------------- | ------- | --------------------------------------------------- |
| GLM-5.4           | `off`, `low`, `high`, `max`  | `max`   |                                                     |
| GLM-5.3 and Flash | `low`, `high`, `max`         | `max`   | Reasoning cannot be turned off; `off` acts as `low` |
| GLM-5.2           | `off`, `low`, `high`, `max`  | `off`   | `low` behaves as `high`                             |
| Other GLM models  | `off`, `low` (shown as `on`) | `off`   |                                                     |

If responses run out of output budget before any visible text, set thinking to
`off`.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Tool-call streaming">
    `tool_stream` is enabled by default for Z.AI tool-call streaming. To disable it:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "zai/<model>": {
              params: { tool_stream: false },
            },
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Preserved thinking">
    Z.AI can reuse earlier reasoning when OpenClaw sends it back, which increases
    prompt tokens. This is off by default. Enable it per model:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "zai/glm-5.4": {
              params: { preserveThinking: true },
            },
          },
        },
      },
    }
    ```

    It applies only while thinking is on. The key `preserve_thinking` also works.
    To set the exact provider payload yourself, use `params.extra_body.thinking`.

  </Accordion>

  <Accordion title="Image understanding">
    Image understanding uses `glm-4.6v` with your Z.AI key. No extra config is needed.

  </Accordion>

</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="gear">
    Full OpenClaw config schema, including provider and model settings.
  </Card>
</CardGroup>
