---
summary: "Configure Moonshot Kimi models vs Kimi Coding (separate providers + keys)"
read_when:
  - You want Moonshot Kimi K3/K2 (Moonshot Open Platform) vs Kimi Coding setup
  - You need to understand separate endpoints, keys, and model refs
  - You want copy/paste config for either provider
title: "Moonshot AI"
---

Moonshot provides the Kimi API with OpenAI-compatible endpoints. Kimi Coding is a
separate service.

<Warning>
Moonshot and Kimi Coding are **separate providers** with separate plugins. Keys are not interchangeable, and endpoints and model refs differ (`moonshot/...` vs `kimi/...`).
</Warning>

When you configure Kimi Coding, Doctor does not treat `KIMI_API_KEY` alone as a
reason to install Moonshot for inference or web search. To use both, configure
Moonshot explicitly or set `MOONSHOT_API_KEY`. Without an explicit Kimi Coding
configuration, Doctor can still discover both plugins from `KIMI_API_KEY`.

## Built-in model catalog

[//]: # "moonshot-kimi-k2-ids:start"

| Model ref                           | Name                     | Reasoning        | Input              | Context   | Max output |
| ----------------------------------- | ------------------------ | ---------------- | ------------------ | --------- | ---------- |
| `moonshot/kimi-k3`                  | Kimi K3                  | low / high / max | text, image, video | 1,048,576 | 1,048,576  |
| `moonshot/kimi-k3.1-pro`            | Kimi K3.1 Pro            | low / high / max | text, image, video | 1,048,576 | 1,048,576  |
| `moonshot/kimi-k3.1-pro-highspeed`  | Kimi K3.1 Pro Highspeed  | low / high / max | text, image, video | 1,048,576 | 1,048,576  |
| `moonshot/kimi-k2.7-code`           | Kimi K2.7 Code           | Always on        | text, image, video | 262,144   | 262,144    |
| `moonshot/kimi-k2.7-code-highspeed` | Kimi K2.7 Code HighSpeed | Always on        | text, image, video | 262,144   | 262,144    |

[//]: # "moonshot-kimi-k2-ids:end"

Cost estimates use Moonshot's published pay-as-you-go rates. Check
[Kimi K3](https://platform.kimi.ai/docs/pricing/chat-k3) and
[Kimi K2.7 Code](https://platform.kimi.ai/docs/pricing/chat-k27-code) pricing
before making cost decisions.

All these models always reason. On the Moonshot API, OpenClaw offers only
`/think max` for K3 and K3.1 Pro. OpenClaw does not send `temperature`, `top_p`,
`n`, `presence_penalty`, or `frequency_penalty` to these models, because Moonshot
fixes them. K3.1 Pro Highspeed is a faster variant of K3.1 Pro.

See Moonshot's [Kimi K3 quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart)
and [Kimi K3.1 Pro quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart).

## Getting started

Install the plugin for your provider before onboarding.

<Tabs>
  <Tab title="Moonshot API">
    **Best for:** Kimi K3 and K2 models via the Moonshot Open Platform.

    <Steps>
      <Step title="Install the plugin">
        ```bash
        openclaw plugins install @openclaw/moonshot-provider
        ```

        Installation applies to a running Gateway automatically; otherwise it takes effect
        on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
      </Step>
      <Step title="Choose your endpoint region">
        | Auth choice            | Endpoint                       | Region        |
        | ---------------------- | ------------------------------ | ------------- |
        | `moonshot-api-key`     | `https://api.moonshot.ai/v1`   | International |
        | `moonshot-api-key-cn`  | `https://api.moonshot.cn/v1`   | China         |
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice moonshot-api-key
        ```

        Or for the China endpoint:

        ```bash
        openclaw onboard --auth-choice moonshot-api-key-cn
        ```
      </Step>
      <Step title="Confirm the Kimi K3 default">
        New setups select Kimi K3. To switch an existing setup:

        ```bash
        openclaw models set moonshot/kimi-k3
        ```
      </Step>
      <Step title="Verify models are available">
        ```bash
        openclaw models list --provider moonshot
        ```
      </Step>
    </Steps>

    ### Config example

    ```json5
    {
      env: { vars: { MOONSHOT_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: { primary: "moonshot/kimi-k3" },
          models: {
            // moonshot-kimi-k2-aliases:start
            "moonshot/kimi-k3": { alias: "Kimi K3" },
            "moonshot/kimi-k2.7-code": { alias: "Kimi K2.7 Code" },
            "moonshot/kimi-k2.7-code-highspeed": { alias: "Kimi K2.7 Code HighSpeed" },
            // moonshot-kimi-k2-aliases:end
          },
        },
      },
      models: {
        mode: "merge",
        providers: {
          moonshot: {
            baseUrl: "https://api.moonshot.ai/v1",
            apiKey: "${MOONSHOT_API_KEY}",
            api: "openai-completions",
            models: [
              // moonshot-kimi-k2-models:start
              {
                id: "kimi-k3",
                name: "Kimi K3",
                reasoning: true,
                thinkingLevelMap: {
                  off: null,
                  minimal: null,
                  low: null,
                  medium: null,
                  high: null,
                  xhigh: "max",
                  max: "max",
                },
                input: ["text", "image", "video"],
                cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
                contextWindow: 1048576,
                maxTokens: 1048576,
              },
              {
                id: "kimi-k2.7-code",
                name: "Kimi K2.7 Code",
                reasoning: true,
                input: ["text", "image", "video"],
                cost: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 },
                contextWindow: 262144,
                maxTokens: 262144,
              },
              {
                id: "kimi-k2.7-code-highspeed",
                name: "Kimi K2.7 Code HighSpeed",
                reasoning: true,
                input: ["text", "image", "video"],
                cost: { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 0 },
                contextWindow: 262144,
                maxTokens: 262144,
              },
              // moonshot-kimi-k2-models:end
            ],
          },
        },
      },
    }
    ```

  </Tab>

  <Tab title="Kimi Coding">
    **Best for:** code-focused tasks via the Kimi Coding endpoint.

    Kimi Coding uses its own API key and the `kimi/` prefix. Create keys in the
    [Kimi Code Console](https://www.kimi.com/code/console). See
    [membership pricing](https://www.kimi.com/membership/pricing) and
    [plan availability](https://www.kimi.com/code/docs/en/kimi-code/models.html).

    | Model ref | Name | Reasoning | Input | Context | Max output |
    | --- | --- | --- | --- | --- | --- |
    | `kimi/k3.2-flash` | Kimi K3.2 Flash | always on; low / high / max effort | text, image | 1,048,576 | 131,072 |
    | `kimi/k3.1-pro` | Kimi K3.1 Pro | always on; low / high / max effort | text, image | 1,048,576 | 131,072 |
    | `kimi/k3.1-pro-highspeed` | Kimi K3.1 Pro Highspeed | always on; low / high / max effort | text, image | 1,048,576 | 131,072 |
    | `kimi/k3` | Kimi K3 | adaptive; low / high / max effort | text, image | 1,048,576 | 131,072 |
    | `kimi/k3-256k` | Kimi K3 (256k) | adaptive; low / high / max effort | text, image | 262,144 | 131,072 |
    | `kimi/kimi-for-coding` | Kimi K2.8 Preview | always on; low / high / max effort | text, image | 1,048,576 | 32,768 |
    | `kimi/kimi-for-coding-highspeed` | Kimi K2.7 Code HighSpeed | always on | text, image | 262,144 | 32,768 |

    Your Kimi membership can enforce a lower context limit than the table shows.
    `kimi/k3-256k` uses less quota than `kimi/k3`. K3.2 Flash is available only
    through Kimi Coding.

    Cost estimates per million tokens:

    | Model | Input | Output | Cache read | Cache write |
    | --- | --- | --- | --- | --- |
    | Kimi K3 | $3 | $15 | $0.30 | $0 |
    | Kimi K3.2 Flash | $0.30 | $1.20 | $0.006 | $0.30 |

    The older refs `kimi/kimi-code` and `kimi/k2p5` still select
    `kimi/kimi-for-coding`, and `kimi/k3[1m]` selects `kimi/k3`.

    <Steps>
      <Step title="Install the plugin">
        ```bash
        openclaw plugins install @openclaw/kimi-provider
        ```

        Installation applies to a running Gateway automatically; otherwise it takes effect
        on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
      </Step>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice kimi-code-api-key
        ```
      </Step>
      <Step title="Set a default model">
        ```json5
        {
          agents: {
            defaults: {
              model: { primary: "kimi/kimi-for-coding" },
            },
          },
        }
        ```
      </Step>
      <Step title="Verify the model is available">
        ```bash
        openclaw models list --provider kimi
        ```
      </Step>
    </Steps>

    Only K3 offers `/think off`.
    `kimi/kimi-for-coding-highspeed` offers only `/think on`. See
    [Native thinking mode](#advanced-configuration) for the effort levels.

    ### Config example

    ```json5
    {
      env: { vars: { KIMI_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: { primary: "kimi/kimi-for-coding" },
          models: {
            "kimi/kimi-for-coding": { alias: "Kimi" },
          },
        },
      },
    }
    ```

  </Tab>
</Tabs>

## Kimi web search

The Moonshot plugin also provides **Kimi** as a `web_search` provider. Run setup
and choose **Kimi**, then the API region:

```bash
openclaw configure --section web
```

Or configure it yourself:

```json5
{
  plugins: {
    entries: {
      moonshot: {
        config: {
          webSearch: {
            apiKey: "sk-...", // or use KIMI_API_KEY / MOONSHOT_API_KEY
            baseUrl: "https://api.moonshot.ai/v1",
          },
        },
      },
    },
  },
  tools: {
    web: {
      search: {
        provider: "kimi",
      },
    },
  },
}
```

## Advanced configuration

Moonshot caches matching prompt prefixes automatically. On the Moonshot API,
OpenClaw estimates K3 cache writes at $3 and cache reads at $0.30 per million
tokens. See [Kimi context caching](https://platform.kimi.ai/docs/guide/context-caching).

<AccordionGroup>
  <Accordion title="Native thinking mode">
    **Moonshot API:** Kimi K3, K3.1 Pro, and K3.1 Pro Highspeed always reason at
    maximum effort and offer only `/think max`. Kimi K2.7 Code offers only `on`.

    **Kimi Coding:** K3, K3.1 Pro, K3.2 Flash, and `kimi/kimi-for-coding` default to
    `high`:

    | `/think` level               | Effort                |
    | ---------------------------- | --------------------- |
    | `off`                        | Thinking off (K3 only) |
    | `minimal`, `low`             | Low                   |
    | `medium`, `high`, `adaptive` | High                  |
    | `xhigh`, `max`               | Max                   |

    **Self-hosted K3** under the `kimi` provider, with model ID `kimi-k3` or
    `Kimi-K3` and `api: "openai-completions"`, offers the same levels but stays off
    by default. Whether `off` works depends on how you serve the model.

    Other Moonshot Kimi models have thinking on or off. `/think off` turns it off and
    every other level turns it on. To set it per model:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "moonshot/kimi-k2.6": {
              params: {
                thinking: { type: "disabled" },
              },
            },
          },
        },
      },
    }
    ```

    <Warning>
    When Moonshot K2 thinking is on, `tool_choice` must be `auto` or `none`. A pinned tool choice turns thinking off so the tool can run, and `tool_choice: "required"` becomes `auto`. Kimi K2.7 Code cannot turn thinking off, so a pinned choice also becomes `auto`. Kimi K3 supports all tool choices.
    </Warning>

    Kimi K2.6 also accepts `thinking.keep: "all"`, which keeps full reasoning across
    turns. OpenClaw sends it only for `moonshot/kimi-k2.6`.

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "moonshot/kimi-k2.6": {
              params: {
                thinking: { type: "enabled", keep: "all" },
              },
            },
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Endpoint and model ref reference">
    | Provider   | Model ref prefix | Endpoint                      | Auth env var        |
    | ---------- | ---------------- | ------------------------------ | ------------------- |
    | Moonshot   | `moonshot/`      | `https://api.moonshot.ai/v1`  | `MOONSHOT_API_KEY`  |
    | Moonshot CN| `moonshot/`      | `https://api.moonshot.cn/v1`  | `MOONSHOT_API_KEY`  |
    | Kimi Coding| `kimi/`          | Kimi Coding endpoint           | `KIMI_API_KEY`      |
    | Web search | N/A              | Same as Moonshot API region    | `KIMI_API_KEY` or `MOONSHOT_API_KEY` |

    You can override pricing and context metadata in `models.providers`. For search details, see [Kimi search](/tools/kimi-search).

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Web search" href="/tools/web" icon="magnifying-glass">
    Configuring web search providers including Kimi.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="gear">
    Full config schema for providers, models, and plugins.
  </Card>
  <Card title="Fireworks" href="/providers/fireworks" icon="server">
    Kimi models on Fireworks, including their thinking-off behavior.
  </Card>
  <Card title="Moonshot Open Platform" href="https://platform.moonshot.ai" icon="globe">
    Moonshot API key management and documentation.
  </Card>
</CardGroup>
