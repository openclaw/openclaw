---
summary: "Use Qwen Cloud through its OpenClaw plugin"
read_when:
  - You want to use Qwen with OpenClaw
  - You have an Alibaba Cloud Token Plan subscription
title: "Qwen"
---

The official `qwen` plugin connects OpenClaw to Qwen Cloud (Alibaba DashScope) with three plan types: Coding Plan, Standard pay-as-you-go, and Token Plan.

| Property               | Value                                      |
| ---------------------- | ------------------------------------------ |
| Provider               | `qwen`                                     |
| Token Plan provider    | `qwen-token-plan`                          |
| Preferred env var      | `QWEN_API_KEY`                             |
| Token Plan env var     | `QWEN_TOKEN_PLAN_API_KEY`                  |
| Also accepted (compat) | `MODELSTUDIO_API_KEY`, `DASHSCOPE_API_KEY` |
| API style              | OpenAI-compatible                          |

<Tip>
`qwen3.7-plus` and `qwen3.6-plus` work with Coding Plan and Standard endpoints.
For `qwen3.8-max` or `qwen3.8-flash`, use **Standard (pay-as-you-go)** or **Token Plan**.
The older Coding Plan does not include these models. `qwen3.7-max` and
`qwen3.6-flash` also require Standard or Token Plan.
</Tip>

## Install plugin

```bash
openclaw plugins install @openclaw/qwen-provider
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Getting started

In **Settings → Models**, connect **Qwen Cloud** and choose the plan and region that match your key.
For command-line setup, follow the steps for your plan below.

If you supply only `QWEN_API_KEY` (or `MODELSTUDIO_API_KEY` / `DASHSCOPE_API_KEY`),
without `models.providers.qwen.baseUrl`, OpenClaw uses the Global Coding Plan
endpoint: `https://coding-intl.dashscope.aliyuncs.com/v1`. The environment variable
name does not select a plan or region. For a Standard pay-as-you-go key, run
`openclaw onboard --auth-choice qwen-standard-api-key` or set
`models.providers.qwen.baseUrl` to
`https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. Explicit endpoint
configuration takes precedence; use the matching plan and regional key.

<Tabs>
  <Tab title="Coding Plan (subscription)">
    **Best for:** subscription-based access through the Qwen Coding Plan.

    <Steps>
      <Step title="Get your API key">
        Create or copy an API key from [home.qwencloud.com/api-keys](https://home.qwencloud.com/api-keys).
      </Step>
      <Step title="Run onboarding">
        For the **Global** endpoint:

        ```bash
        openclaw onboard --auth-choice qwen-api-key
        ```

        For the **China** endpoint:

        ```bash
        openclaw onboard --auth-choice qwen-api-key-cn
        ```
      </Step>
      <Step title="Set a default model">
        ```json5
        {
          agents: {
            defaults: {
              model: { primary: "qwen/qwen3.5-plus" },
            },
          },
        }
        ```
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --provider qwen
        ```
      </Step>
    </Steps>

    <Note>
    Older `modelstudio-*` auth choices and `modelstudio/...` model refs still
    work, but use `qwen-*` and `qwen/...` for new setups. A custom
    `models.providers.modelstudio` entry with a different `api` value takes over
    the `modelstudio/...` refs.
    </Note>

  </Tab>

  <Tab title="Standard (pay-as-you-go)">
    **Best for:** pay-as-you-go access through the Standard Model Studio endpoint, including `qwen3.8-max` and `qwen3.8-flash`.

    <Steps>
      <Step title="Get your API key">
        Create or copy an API key from [home.qwencloud.com/api-keys](https://home.qwencloud.com/api-keys).
      </Step>
      <Step title="Run onboarding">
        For the **Global** endpoint:

        ```bash
        openclaw onboard --auth-choice qwen-standard-api-key
        ```

        For the **China** endpoint:

        ```bash
        openclaw onboard --auth-choice qwen-standard-api-key-cn
        ```
      </Step>
      <Step title="Set a default model">
        ```json5
        {
          agents: {
            defaults: {
              model: { primary: "qwen/qwen3.5-plus" },
            },
          },
        }
        ```
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --provider qwen
        ```
      </Step>
    </Steps>

  </Tab>

  <Tab title="Token Plan (Team Edition)">
    **Best for:** credit-based team subscription access to Qwen and supported third-party models through Alibaba Cloud Model Studio.

    <Steps>
      <Step title="Get your dedicated key">
        Assign a Token Plan seat and create its dedicated `sk-sp-...` key. Token Plan, Coding Plan, and pay-as-you-go keys are not interchangeable. See the [Global Token Plan overview](https://www.alibabacloud.com/help/en/model-studio/token-plan-overview) or [China Token Plan overview](https://help.aliyun.com/zh/model-studio/token-plan-overview).
      </Step>
      <Step title="Run onboarding">
        For the **Global / International** endpoint in Singapore:

        ```bash
        openclaw onboard --auth-choice qwen-token-plan
        ```

        For the **China** endpoint in Beijing:

        ```bash
        openclaw onboard --auth-choice qwen-token-plan-cn
        ```
      </Step>
      <Step title="Verify the provider">
        ```bash
        openclaw models list --provider qwen-token-plan
        openclaw agent --model qwen-token-plan/qwen3.7-plus --message "Reply with: token plan ready"
        ```
      </Step>
    </Steps>

    <Note>
    Alibaba's OpenClaw guide uses `bailian-token-plan` for a manual custom
    provider. That id still works, and an existing
    `models.providers.bailian-token-plan` entry keeps its own endpoint and
    models. Use `qwen-token-plan` for new configs.
    </Note>

    <Warning>
    Use Token Plan only for interactive OpenClaw sessions. Do not select it for
    cron jobs, unattended scripts, or application backends. Alibaba states that
    non-interactive use can suspend the subscription or revoke its API key.
    </Warning>

  </Tab>

</Tabs>

Qwen Portal (`qwen-oauth`) tokens do not work as Qwen Cloud or DashScope API
keys and are not converted; create a new API key and follow the steps above.

## Plan types and endpoints

| Plan                       | Region | Auth choice                | Endpoint                                                         |
| -------------------------- | ------ | -------------------------- | ---------------------------------------------------------------- |
| Coding Plan (subscription) | China  | `qwen-api-key-cn`          | `coding.dashscope.aliyuncs.com/v1`                               |
| Coding Plan (subscription) | Global | `qwen-api-key`             | `coding-intl.dashscope.aliyuncs.com/v1`                          |
| Standard (pay-as-you-go)   | China  | `qwen-standard-api-key-cn` | `dashscope.aliyuncs.com/compatible-mode/v1`                      |
| Standard (pay-as-you-go)   | Global | `qwen-standard-api-key`    | `dashscope-intl.aliyuncs.com/compatible-mode/v1`                 |
| Token Plan (Team Edition)  | China  | `qwen-token-plan-cn`       | `token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`     |
| Token Plan (Team Edition)  | Global | `qwen-token-plan`          | `token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` |

Your auth choice selects the endpoint. Override it with a custom `baseUrl` in
config. If a Coding Plan endpoint returns an "unsupported model" error, switch
to a Standard or Token Plan endpoint and its dedicated key.

<Tip>
**Manage keys:** [home.qwencloud.com/api-keys](https://home.qwencloud.com/api-keys) |
**Docs:** [docs.qwencloud.com](https://docs.qwencloud.com/developer-guides/getting-started/introduction)
</Tip>

## Built-in catalog

OpenClaw discovers models from the configured endpoint. When discovery is
unavailable, it uses the built-in list below. Coding Plan setups omit models
that the plan does not include.

| Model ref                   | Input       | Context   | Notes                   |
| --------------------------- | ----------- | --------- | ----------------------- |
| `qwen/qwen3.5-plus`         | text, image | 1,000,000 | Default model           |
| `qwen/qwen3.6-flash`        | text, image | 1,000,000 | Standard endpoints only |
| `qwen/qwen3.6-plus`         | text, image | 1,000,000 | Coding Plan + Standard  |
| `qwen/qwen3.7-max`          | text        | 1,000,000 | Standard endpoints only |
| `qwen/qwen3.7-plus`         | text, image | 1,000,000 | Coding Plan + Standard  |
| `qwen/qwen3.8-max`          | text, image | 1,000,000 | Standard endpoints only |
| `qwen/qwen3.8-flash`        | text, image | 1,000,000 | Standard endpoints only |
| `qwen/qwen3-max-2026-01-23` | text        | 262,144   | Qwen Max line           |
| `qwen/qwen3-coder-next`     | text        | 262,144   | Coding                  |
| `qwen/qwen3-coder-plus`     | text        | 1,000,000 | Coding                  |
| `qwen/MiniMax-M2.5`         | text        | 1,000,000 | Reasoning enabled       |
| `qwen/glm-5`                | text        | 202,752   | GLM                     |
| `qwen/glm-4.7`              | text        | 202,752   | GLM                     |
| `qwen/kimi-k2.5`            | text, image | 262,144   | Moonshot AI via Alibaba |

<Note>
Availability varies by endpoint and billing plan, even for models in this
table. For locally hosted models, use [Ollama](/providers/ollama) or
[LM Studio](/providers/lmstudio).
</Note>

### Token Plan catalog

The table shows Alibaba's recommended plan models. You can use other model IDs
your plan allows as custom model refs. Image-generation models are not included.

| Model ref                       | Input       | Context   |
| ------------------------------- | ----------- | --------- |
| `qwen-token-plan/qwen3.7-plus`  | text, image | 1,000,000 |
| `qwen-token-plan/qwen3.8-max`   | text, image | 1,000,000 |
| `qwen-token-plan/qwen3.8-flash` | text, image | 1,000,000 |
| `qwen-token-plan/qwen3.6-plus`  | text, image | 1,000,000 |
| `qwen-token-plan/kimi-k2.5`     | text, image | 262,144   |
| `qwen-token-plan/glm-5`         | text        | 202,752   |
| `qwen-token-plan/MiniMax-M2.5`  | text        | 196,608   |

## Thinking controls

Use [`/think`](/tools/thinking) to choose an effort your current model supports.

| Models                                                         | Levels                                                          | Default |
| -------------------------------------------------------------- | --------------------------------------------------------------- | ------- |
| `qwen4-max`                                                    | `off`, `low`, `high`, `xhigh`                                   | `high`  |
| `qwen3.8-max`, `qwen3.8-flash`                                 | `off`, `low`, `medium`, `xhigh`                                 | `xhigh` |
| `qwen3.7-max`, `qwen3.7-plus`, `qwen3.6-flash`, `qwen3.6-plus` | on or off; any level other than `off` turns thinking on         |         |
| Token Plan `kimi-k2.7-code`, `MiniMax-M2.5`                    | always on, even with `/think off`                               |         |
| Token Plan DeepSeek V4                                         | `high` (for `minimal` to `high`), `max` (for `xhigh` and `max`) |         |
| Token Plan GLM 5.2                                             | `minimal` through `max`                                         | `high`  |
| Token Plan GLM 5.1, GLM 5                                      | `minimal` through `xhigh`                                       | `high`  |

On the bundled Qwen 3.8 models, `/think max` is an alias for `/think xhigh`.
Both send `xhigh`. The menu also includes `ultra` for OpenClaw's planning and
verification mode.

OpenClaw rejects `/think high` and keeps your previous setting. If you switch
to Qwen 3.8 with `high` already saved, OpenClaw uses `medium` and keeps `high`
for when you switch back.

Integrations that pass `high` directly to the Qwen 3.8 plugin request `xhigh`.
Both Qwen 3.8 models support 131,072 output tokens.

An explicit `thinking_budget` in request parameters replaces the mapped
`reasoning_effort`, because Qwen rejects requests with both. See the
[Qwen thinking reference](https://docs.qwencloud.com/developer-guides/text-generation/thinking).

For a custom model that takes thinking controls through its chat template, set
these on the model entry:

| Key                                | Value                        | Effect                                                 |
| ---------------------------------- | ---------------------------- | ------------------------------------------------------ |
| `compat.thinkingFormat`            | `"qwen-chat-template"`       | Sends the thinking switch in the chat-template payload |
| `compat.supportedReasoningEfforts` | `["low", "medium", "xhigh"]` | Also sends the selected effort (with the map below)    |
| `compat.reasoningEffortMap`        | `{ "high": "xhigh" }`        | Maps OpenClaw levels to levels the model accepts       |

With no thinking level selected, OpenClaw sends no effort and the server's
template default applies.

## Multimodal add-ons

These work on **Standard** DashScope endpoints only, not Coding Plan:

- **Image and video understanding** via `qwen3.6-plus`. No extra config is needed.
- **Wan video generation** via `wan2.6-t2v` (default), `wan2.6-i2v`, `wan2.6-r2v`, `wan2.6-r2v-flash`, `wan2.7-r2v`

The plugin does not provide image generation, speech, embeddings, or reranking.

### Video generation

Use `QWEN_API_KEY` from a Standard endpoint. To make Qwen the default video
provider:

```json5
{
  agents: {
    defaults: {
      mediaModels: { video: { primary: "qwen/wan2.6-t2v" } },
    },
  },
}
```

With exactly one reference image and no video, `wan2.6-t2v` automatically uses
`wan2.6-i2v`. Other requests use the selected model's mode:

| Mode                         | Models                           | Reference limits                      | Max duration | Supported controls                                                   |
| ---------------------------- | -------------------------------- | ------------------------------------- | ------------ | -------------------------------------------------------------------- |
| Text-to-video                | `wan2.6-t2v`                     | n/a                                   | 15 s         | `size`, `aspectRatio`, `resolution`, `audio`, `watermark`            |
| Image-to-video               | `wan2.6-i2v`                     | 1 image                               | 15 s         | `resolution`, `audio`, `watermark`                                   |
| Reference-to-video (Wan 2.6) | `wan2.6-r2v`, `wan2.6-r2v-flash` | 5 total images/videos; up to 3 videos | 10 s         | `size`, `aspectRatio`, `resolution`, `audio`, `watermark`            |
| Reference-to-video (Wan 2.7) | `wan2.7-r2v`                     | 5 total images/videos; up to 3 videos | 10 s         | `size`, `aspectRatio`, `resolution`, `watermark`; audio is always on |

Wan 2.6 image-to-video keeps the input image's aspect ratio.

Image-to-video and Wan 2.7 reference images accept local files or remote
`http(s)` URLs. Local images can be up to 20 MB each. Reference videos and
Wan 2.6 reference-to-video images must be remote `http(s)` URLs.

<Note>
See [Video generation](/tools/video-generation) for shared tool parameters, provider selection, and failover behavior.
</Note>

## Advanced configuration

<AccordionGroup>

  <Accordion title="Video generation region routing">
    Video jobs use the DashScope host for your configured region, even when
    `models.providers.qwen.baseUrl` points at a Coding Plan host:

    - Global/Intl: `https://dashscope-intl.aliyuncs.com`
    - China: `https://dashscope.aliyuncs.com`

  </Accordion>

  <Accordion title="Environment and daemon setup">
    If the Gateway runs as a daemon (launchd/systemd), make sure `QWEN_API_KEY`
    or `QWEN_TOKEN_PLAN_API_KEY` is available to that process (for example, in
    `~/.openclaw/.env` or via `env.shellEnv`).
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="Alibaba Model Studio" href="/providers/alibaba" icon="cloud">
    Bundled Wan video generation provider on the same DashScope platform.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    General troubleshooting and FAQ.
  </Card>
</CardGroup>
