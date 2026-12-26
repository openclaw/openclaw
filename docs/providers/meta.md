---
summary: "Meta setup, authentication, and Muse Wonder and Muse Spark model selection"
title: "Meta"
read_when:
  - You want to use Meta with OpenClaw
  - You need the MODEL_API_KEY env var or CLI auth choice
---

The **Meta API** uses the OpenAI-compatible **Responses API** (`POST /v1/responses`)
for the Muse Wonder and Muse Spark reasoning models. OpenClaw provides Meta as an official external
plugin.

| Property                   | Value                              |
| -------------------------- | ---------------------------------- |
| Provider id                | `meta`                             |
| Plugin                     | `@openclaw/meta-provider`          |
| Auth env var               | `MODEL_API_KEY`                    |
| Onboarding flag            | `--auth-choice meta-api-key`       |
| Direct CLI flag            | `--meta-api-key <key>`             |
| API                        | Responses API (`openai-responses`) |
| Base URL                   | `https://api.meta.ai/v1`           |
| Default model              | `meta/muse-spark-1.3`              |
| OpenClaw reasoning default | `high` (`reasoning.effort`)        |

## Getting started

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/meta-provider
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Set the API key">
    <CodeGroup>

```bash Onboarding
openclaw onboard --auth-choice meta-api-key
```

```bash Direct flag
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice meta-api-key \
  --meta-api-key "$MODEL_API_KEY"
```

```bash Env only
export MODEL_API_KEY=<key>
```

    </CodeGroup>

  </Step>
  <Step title="Verify models are available">
    ```bash
    openclaw models list --provider meta
    ```

    Select `meta/muse-wonder-1.0` for Wonder. If `MODEL_API_KEY` is unresolved, `openclaw models status --json` reports it under `auth.unusableProfiles`.

  </Step>
</Steps>

<a id="non-interactive-setup" />

Run onboarding on the Gateway host. Remote-client onboarding (`--mode remote`)
does not store provider credentials on the server.

## Built-in catalog

Prices and data-use terms come from Meta's
[pricing and rate limits](https://dev.meta.ai/docs/pricing-rate-limits/)
documentation.
Meta's [model catalog](https://dev.meta.ai/docs/models) positions Muse Wonder for
complex coding and long-running agents, and Muse Spark for lower-cost workloads.
New setups use Muse Spark 1.3. Select Wonder yourself if you want it.

| Model ref                         | Name                       | OpenClaw input | Reasoning | Context window | Input / cached input / output per 1M tokens |
| --------------------------------- | -------------------------- | -------------- | --------- | -------------- | ------------------------------------------- |
| `meta/muse-wonder-1.0`            | Muse Wonder                | text, image    | yes       | 1,048,576      | $4.00 / $0.20 / $20.00                      |
| `meta/muse-spark-1.3`             | Muse Spark 1.3             | text, image    | yes       | 1,048,576      | $1.25 / $0.15 / $4.25                       |
| `meta/muse-spark-1.3-contributor` | Muse Spark 1.3 Contributor | text, image    | yes       | 1,048,576      | $0.10 / $0.002 / $0.20                      |
| `meta/muse-spark-1.2`             | Muse Spark 1.2             | text, image    | yes       | 1,048,576      | $1.25 / $0.15 / $4.25                       |
| `meta/muse-spark-1.2-contributor` | Muse Spark 1.2 Contributor | text, image    | yes       | 1,048,576      | $0.10 / $0.002 / $0.20                      |
| `meta/muse-spark-1.1`             | Muse Spark 1.1             | text, image    | yes       | 1,048,576      | $1.25 / $0.15 / $4.25                       |

Muse Wonder has no Contributor model. **Muse Wonder Full** (`muse-wonder-full-1.0`)
is available only through the native Muse Code CLI on Power Usage and Maximum Usage
subscriptions. See
[Meta's availability table](https://dev.meta.ai/docs/models#muse-wonder-availability).

<Warning>
Meta's [pricing documentation](https://dev.meta.ai/docs/pricing-rate-limits/) and
[Terms of Service](https://dev.meta.ai/legal/terms-of-service) distinguish Standard
Services from Contributor/Discounted Services:

- Standard Services are the default. Meta says it does not train on prompts and
  completions sent to them.
- Contributor/Discounted Services let Meta use the content you send and receive. You
  must not submit sensitive, confidential, or personal information to them.

Meta's [Geographic Use Policy](https://dev.meta.ai/legal/geographic-use-policy)
limits API access in some jurisdictions. It also restricts end-user deployment of
products built with a Contributor/Discounted model.
</Warning>

- **Input:** text and images. OpenClaw does not send video, audio, or PDF input to
  these models.
- **Output cap:** 131,072 tokens, including reasoning. This is OpenClaw's limit; Meta
  does not publish an exact maximum.
- **Reasoning effort:** `minimal`, `low`, `medium`, `high` (default), `xhigh`. Muse
  Wonder and Muse Spark 1.3 Standard also accept `max`; Contributor models do not.

<Warning>
These models always reason. `/think off` and `--thinking off` use `minimal`.
</Warning>

## Manual config

```json5
{
  env: { vars: { MODEL_API_KEY: "<key>" } },
  agents: {
    defaults: {
      model: { primary: "meta/muse-wonder-1.0" },
      models: {
        "meta/muse-wonder-1.0": { alias: "Muse Wonder" },
      },
    },
  },
}
```

<Note>
If the Gateway runs as a service, put `MODEL_API_KEY` in `~/.openclaw/.env`. A key
exported in an interactive shell does not reach it.
</Note>

## Muse Code runtime

By default, `meta/*` models run on the built-in OpenClaw runtime through the
Responses API. To run them through Meta's Muse Code CLI instead, install the
`@openclaw/muse` plugin and set `agentRuntime: { id: "muse" }` on the model or
provider. See [Muse Code agent runtime](/plugins/muse).

In **Settings → Models**, choose **Connect provider → Meta → Muse Code** to sign
in and approve native permissions. This does not replace your active model.

## Related

<CardGroup cols={2}>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Thinking modes" href="/tools/thinking" icon="brain">
    Reasoning effort levels for Meta models.
  </Card>
  <Card title="Configuration reference" href="/gateway/config-agents#agent-defaults" icon="gear">
    Agent defaults and model configuration.
  </Card>
</CardGroup>
