---
summary: "Use Amazon Bedrock Mantle OpenAI-compatible and Claude Messages models with OpenClaw"
read_when:
  - You want to use Bedrock Mantle hosted OSS models with OpenClaw
  - You need the Mantle OpenAI-compatible endpoint for GPT-OSS, Qwen, Kimi, or GLM
  - You want to use Claude Opus 5, Sonnet 5, or Mythos 5 through Amazon Bedrock Mantle
title: "Amazon Bedrock Mantle"
---

The official **Amazon Bedrock Mantle** plugin connects to AWS's Mantle endpoint.
Mantle hosts open-source and third-party models (GPT-OSS, Qwen, Kimi, GLM, and
similar), numbered OpenAI GPT models, and Anthropic Claude models.

| Property       | Value                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| Provider ID    | `amazon-bedrock-mantle`                                                                                          |
| API            | `openai-completions` for OSS models, `openai-responses` for numbered GPT models, `anthropic-messages` for Claude |
| Auth           | Explicit `AWS_BEARER_TOKEN_BEDROCK` or IAM credential-chain bearer-token generation                              |
| Default region | `us-east-1` (override with `AWS_REGION` or `AWS_DEFAULT_REGION`)                                                 |

## Install plugin

If the plugin isn't installed yet, install it on the Gateway host:

```bash
openclaw plugins install @openclaw/amazon-bedrock-mantle-provider
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Getting started

<Tabs>
  <Tab title="Explicit bearer token">
    **Best for:** environments where you already have a Mantle bearer token.

    <Steps>
      <Step title="Set the bearer token on the gateway host">
        ```bash
        export AWS_BEARER_TOKEN_BEDROCK="..."
        export AWS_REGION="us-west-2" # optional, defaults to us-east-1
        ```
      </Step>
      <Step title="Verify models are discovered">
        ```bash
        openclaw models list
        ```

        Discovered models appear under the `amazon-bedrock-mantle` provider.
      </Step>
    </Steps>

  </Tab>

  <Tab title="IAM credentials">
    **Best for:** using AWS SDK-compatible credentials (shared config, SSO, web identity, instance or task roles).

    <Steps>
      <Step title="Configure AWS credentials on the gateway host">
        Any AWS SDK-compatible auth source works:

        ```bash
        export AWS_PROFILE="default"
        export AWS_REGION="us-west-2"
        ```
      </Step>
      <Step title="Verify models are discovered">
        ```bash
        openclaw models list
        ```

        OpenClaw generates a Mantle bearer token from these credentials and refreshes it.
      </Step>
    </Steps>

  </Tab>
</Tabs>

## Automatic model discovery

OpenClaw lists the models from your region's Mantle endpoint and picks the right API
for each one. Results are cached for 1 hour.

If a refresh fails, OpenClaw keeps the last good list. Restore access to the endpoint,
then refresh again.

For plugin authors: the public discovery helpers return stale or `null` results on
failure by default. Pass `discoveryMode: "strict"` to get failures instead.

To turn off discovery and IAM token generation but keep the plugin enabled:

```bash
openclaw config set plugins.entries.amazon-bedrock-mantle.config.discovery.enabled false
```

<Note>
The standard [Amazon Bedrock](/providers/bedrock) provider uses the same `AWS_BEARER_TOKEN_BEDROCK`.
</Note>

### Supported regions

`us-east-1`, `us-east-2`, `us-west-2`, `ap-northeast-1`,
`ap-south-1`, `ap-southeast-3`, `eu-central-1`, `eu-west-1`, `eu-west-2`,
`eu-south-1`, `eu-north-1`, `sa-east-1`.

## Manual configuration

If you prefer explicit config instead of auto-discovery:

```json5
{
  models: {
    providers: {
      "amazon-bedrock-mantle": {
        baseUrl: "https://bedrock-mantle.us-east-1.api.aws/v1",
        api: "openai-completions",
        auth: "api-key",
        apiKey: "env:AWS_BEARER_TOKEN_BEDROCK",
        models: [
          {
            id: "gpt-oss-120b",
            name: "GPT-OSS 120B",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32000,
            maxTokens: 4096,
          },
        ],
      },
    },
  },
}
```

A non-empty `models` list replaces the discovered models, including the Claude models
below. Omit `models` to keep the automatic catalog.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Claude models">
    When discovery finds at least one model, OpenClaw also lists these Claude models:

    | Model ref | Default effort | `/think off` |
    | --- | --- | --- |
    | `amazon-bedrock-mantle/anthropic.claude-opus-5` | `high` | Disables thinking |
    | `amazon-bedrock-mantle/anthropic.claude-sonnet-5` | `high` | Maps to `low` |
    | `amazon-bedrock-mantle/anthropic.claude-mythos-5` (limited access) | `high` | Maps to `low` |
    | `amazon-bedrock-mantle/anthropic.claude-mythos-preview` | `high` | Maps to `low` |
    | `amazon-bedrock-mantle/anthropic.claude-opus-4-7` | No reasoning | |

    - Opus 5 and Mythos 5 have a 1M-token context window and a 128K output limit. Opus 5 costs `$5/$25` per million input/output tokens and accepts images.
    - Opus 5 supports `/think xhigh` and `/think max`. Mythos Preview maps them to `high`.
    - Claude Opus 5.5 defaults to `medium` and requires adaptive thinking when configured for the Anthropic Messages API.
    - `temperature` works only on Mythos Preview.

  </Accordion>

  <Accordion title="Relationship to Amazon Bedrock provider">
    Bedrock Mantle is separate from the standard [Amazon Bedrock](/providers/bedrock)
    provider, which uses the native Bedrock Converse API.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Amazon Bedrock" href="/providers/bedrock" icon="cloud">
    Native Bedrock provider for Anthropic Claude, Titan, and other models.
  </Card>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="OAuth and auth" href="/gateway/authentication" icon="key">
    Auth details and credential reuse rules.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    Common issues and how to resolve them.
  </Card>
</CardGroup>
