---
summary: "Use Amazon Bedrock (Converse API) models with OpenClaw"
read_when:
  - You want to use Amazon Bedrock models with OpenClaw
  - You need AWS credential/region setup for model calls
title: "Amazon Bedrock"
---

| Property | Value                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| Provider | `amazon-bedrock`                                                                                            |
| API      | `bedrock-converse-stream`                                                                                   |
| Auth     | AWS SDK default credential chain (env vars, shared config, SSO, web identity, or instance role); no API key |
| Region   | `AWS_REGION` or `AWS_DEFAULT_REGION` (default: `us-east-1`)                                                 |

Custom provider IDs (for example, `amazon-bedrock-east1`) can use
`api: "bedrock-converse-stream"` and `auth: "aws-sdk"`. Set their region with a
`bedrock-runtime.<region>.amazonaws.com` base URL; they do not inherit the stock
provider's region.

## Install plugin

If the plugin isn't installed yet, install it on the Gateway host:

```bash
openclaw plugins install @openclaw/amazon-bedrock-provider
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Getting started

Enable **model access** for the models in your AWS account and region first.

<Tabs>
  <Tab title="Access keys / env vars">
    <Steps>
      <Step title="Set AWS credentials on the gateway host">
        ```bash
        export AWS_ACCESS_KEY_ID="EXAMPLE_AWS_ACCESS_KEY_ID"
        export AWS_SECRET_ACCESS_KEY="..."
        export AWS_REGION="us-east-1"
        # Optional:
        export AWS_SESSION_TOKEN="..."
        export AWS_PROFILE="your-profile"
        # Optional (Bedrock API key/bearer token):
        export AWS_BEARER_TOKEN_BEDROCK="..."
        ```

        These variables turn on [model discovery](#automatic-model-discovery).
      </Step>
      <Step title="Optionally add models to your config">
        ```json5
        {
          models: {
            providers: {
              "amazon-bedrock": {
                baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
                api: "bedrock-converse-stream",
                auth: "aws-sdk",
                models: [
                  {
                    id: "us.anthropic.claude-opus-4-6-v1",
                    name: "Claude Opus 4.6 (Bedrock)",
                    reasoning: true,
                    input: ["text", "image"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 200000,
                    maxTokens: 8192,
                  },
                ],
              },
            },
          },
          agents: {
            defaults: {
              model: { primary: "amazon-bedrock/us.anthropic.claude-opus-4-6-v1" },
            },
          },
        }
        ```
      </Step>
      <Step title="Verify models are available">
        ```bash
        openclaw models list
        ```
      </Step>
    </Steps>

  </Tab>

  <Tab title="EC2 instance roles (IMDS)">
    <Steps>
      <Step title="Enable discovery explicitly">
        OpenClaw cannot detect instance-role auth from environment variables, so opt in:

        ```bash
        openclaw config set plugins.entries.amazon-bedrock.config.discovery.enabled true
        openclaw config set plugins.entries.amazon-bedrock.config.discovery.region us-east-1
        ```

        Alternatively, set `AWS_PROFILE=default` and `AWS_REGION` so auto mode and status output detect AWS auth.
      </Step>
      <Step title="Verify models are discovered">
        ```bash
        openclaw models list
        ```
      </Step>
    </Steps>

    <Warning>
    The IAM role needs these permissions, or the managed policy `AmazonBedrockFullAccess`:

    - `bedrock:InvokeModel`
    - `bedrock:InvokeModelWithResponseStream`
    - `bedrock:ListFoundationModels` and `bedrock:ListInferenceProfiles` (for discovery)
    </Warning>

  </Tab>
</Tabs>

## Automatic model discovery

OpenClaw discovers Bedrock models that support **streaming** and **text output**.
Set options under `plugins.entries.amazon-bedrock.config.discovery`:

| Option                 | Default                                           | Description                                                                                                                                             |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`              | auto                                              | Auto turns on when it finds `AWS_BEARER_TOKEN_BEDROCK`, `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`, or `AWS_PROFILE`. Set `true` to force discovery. |
| `region`               | `AWS_REGION` / `AWS_DEFAULT_REGION` / `us-east-1` | Region for discovery calls.                                                                                                                             |
| `providerFilter`       | (all)                                             | Bedrock provider names, for example `["anthropic", "amazon"]`.                                                                                          |
| `refreshInterval`      | `3600`                                            | Cache duration in seconds. `0` disables caching.                                                                                                        |
| `defaultContextWindow` | `32000`                                           | Context window for models with no known limit.                                                                                                          |
| `defaultMaxTokens`     | `4096`                                            | Max output tokens for models with no known limit.                                                                                                       |

Bedrock does not report token limits, so OpenClaw includes known limits for popular
models. For any other model, set the limits in an explicit
`models.providers["amazon-bedrock"].models` entry.

A bare model ID is listed only when Bedrock supports it `ON_DEMAND`. Newer Claude,
OpenAI, and Nova 2 models appear as inference profiles (`global.`, `us.`, `eu.`, and
so on) instead. OpenClaw never rewrites a bare ID to a profile, because global and
regional profiles have different data-residency behavior. Explicit entries are never
filtered.

Discovery needs both list permissions. If a refresh fails, OpenClaw keeps the last
good list. If it fails at first startup, no models are discovered: grant both
permissions or add explicit models.

For plugin authors: the public discovery helpers return partial results by default.
Pass `discoveryMode: "strict"` to get failures instead.

## Quick setup (AWS path)

[Install the plugin](#install-plugin) first. Then create an IAM role, attach it to your
EC2 instance, and enable discovery:

```bash
# 1. Create IAM role and instance profile
aws iam create-role --role-name EC2-Bedrock-Access \
  --assume-role-policy-document '{
    "Version": "2012-10-17",
    "Statement": [{
      "Effect": "Allow",
      "Principal": {"Service": "ec2.amazonaws.com"},
      "Action": "sts:AssumeRole"
    }]
  }'

aws iam attach-role-policy --role-name EC2-Bedrock-Access \
  --policy-arn arn:aws:iam::aws:policy/AmazonBedrockFullAccess

aws iam create-instance-profile --instance-profile-name EC2-Bedrock-Access
aws iam add-role-to-instance-profile \
  --instance-profile-name EC2-Bedrock-Access \
  --role-name EC2-Bedrock-Access

# 2. Attach to your EC2 instance
aws ec2 associate-iam-instance-profile \
  --instance-id i-xxxxx \
  --iam-instance-profile Name=EC2-Bedrock-Access

# 3. On the EC2 instance, enable discovery explicitly
openclaw config set plugins.entries.amazon-bedrock.config.discovery.enabled true
openclaw config set plugins.entries.amazon-bedrock.config.discovery.region us-east-1
openclaw models list
```

## Advanced configuration

<AccordionGroup>
  <Accordion title="Inference profiles">
    Regional and global inference profiles, such as
    `us.anthropic.claude-opus-4-6-v1`, appear in `openclaw models list` with their
    model's capabilities. OpenClaw sets the request region. `global.*` profiles are
    listed first because they generally offer better capacity and automatic failover.

    For Amazon Ergo 1.0, select `amazon-bedrock/us.amazon.ergo-1.0` (US) or
    `amazon-bedrock/global.amazon.ergo-1.0` (global), not the bare model ID. Both are
    text-only and always reason at `low`, `medium`, `high`, `xhigh`, or `max`. The
    profile determines the price.

    For application inference profile ARNs, OpenClaw uses
    `bedrock:GetInferenceProfile` to find the Claude model. If that permission is
    missing, end the profile name with the model name, such as
    `US Claude Fable 5.1`, or set `params.canonicalModelId` (for example
    `claude-opus-4-8`) on the model entry.

    The same lookup decides whether other models get their earlier reasoning back
    after a tool call. The profile name doesn't count here. If the permission is
    missing, OpenClaw leaves out unsigned reasoning, so a model such as Kimi may
    repeat work. To keep it, set
    `params.canonicalModelId` to the full model ID, such as
    `moonshotai.kimi-k3.1`.

  </Accordion>

  <Accordion title="Service tier">
    Set `serviceTier` (or `service_tier`) for all models in
    `agents.defaults.params`, or per model:

    | Tier | Description |
    |------|-------------|
    | `default` | Standard Bedrock tier |
    | `flex` | Discounted processing for workloads that can tolerate longer latency |
    | `priority` | Prioritized processing for latency-sensitive workloads |
    | `reserved` | Reserved capacity for steady-state workloads |

    ```json5
    {
      agents: {
        defaults: {
          params: {
            serviceTier: "flex", // applies to all models
          },
          models: {
            "amazon-bedrock/mistral.mistral-large-3-675b-instruct": {
              params: {
                serviceTier: "priority", // per-model override
              },
            },
          },
        },
      },
    }
    ```

    Claude Fable 5, Opus 5, and Sonnet 5 support only `default`; OpenClaw warns and
    ignores other tiers for them. For other models, an unsupported tier can return a
    misleading error such as "The provided model identifier is invalid".

  </Accordion>

  <Accordion title="Claude models on Bedrock">
    Use the foundation model ID where available, or a regional or global profile such
    as `global.anthropic.claude-opus-5`.

    | Model | Example ID | Default effort | `/think off` |
    | --- | --- | --- | --- |
    | Opus 5 | `amazon-bedrock/anthropic.claude-opus-5` | `high` | Disables thinking |
    | Sonnet 5 | `us.anthropic.claude-sonnet-5` | `high` | Maps to `low` |
    | Fable 5 | `amazon-bedrock/anthropic.claude-fable-5` (`us-east-1`) or `us.anthropic.claude-fable-5` | `medium` (also Fable 5.1) | Maps to `low` |
    | Mythos 5 | `us.anthropic.claude-mythos-5` | | Maps to `low` |

    - All have a 1M-token context window, 128K output limit, and `xhigh`/`max` effort. `/think minimal` maps to `low` on Sonnet, Fable, and Mythos.
    - OpenClaw omits `temperature` for these models and for Opus 4.8 and 4.7, because Bedrock rejects it. Forced tool choice is omitted while thinking is always on.
    - Fable replies appear only when complete, so a refusal never exposes partial text.
    - Mythos 5 requires limited-access approval from AWS. For Sonnet 5 endpoints, see the [AWS model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5.html).

    <Warning>
    AWS requires an explicit `provider_data_share` data-retention opt-in before
    Fable is available. Prompts and completions are shared with Anthropic and
    retained for up to 30 days for trust and safety. Review
    [Bedrock data retention](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html)
    before enabling the model.
    </Warning>

  </Accordion>

  <Accordion title="OpenAI GPT on Bedrock Converse">
    For GPT-5.6 Sol, GPT-6 Sol, GPT-6 Luna, GPT-6.1 Sol, and GPT-6.2 Sol, add
    an explicit Bedrock model entry with `reasoning: true`. If you use an opaque application inference profile,
    set the model entry's `params.canonicalModelId` to its backing model ID,
    such as `openai.gpt-6.2-sol`.

    `/think low`, `medium`, `high`, `xhigh`, and `max` request the matching
    Bedrock effort. `/think minimal` requests `low`. `/think off` requests `none`
    on GPT-5.6 Sol, GPT-6 Sol, and GPT-6 Luna. It requests `low` on GPT-6.1 Sol
    and GPT-6.2 Sol, which require reasoning. With no thinking level set for
    `us.openai.gpt-6.2-sol`, Gateway runs use OpenClaw's `medium` default. This
    does not change `gpt-oss` or automatic model discovery.

  </Accordion>

  <Accordion title="Guardrails">
    Apply [Amazon Bedrock Guardrails](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails.html)
    to all Bedrock model calls with a `guardrail` object:

    ```json5
    {
      plugins: {
        entries: {
          "amazon-bedrock": {
            config: {
              guardrail: {
                guardrailIdentifier: "abc123", // required: guardrail ID or full ARN
                guardrailVersion: "1", // required: version number or "DRAFT"
                streamProcessingMode: "sync", // optional: "sync" or "async"
                trace: "enabled", // optional: "enabled", "disabled", or "enabled_full"
              },
            },
          },
        },
      },
    }
    ```

    Use `trace` for debugging only. The Gateway's IAM principal also needs
    `bedrock:ApplyGuardrail`.

  </Accordion>

  <Accordion title="Embeddings for memory search">
    Bedrock can provide embeddings for [memory search](/concepts/memory-search), with
    the same AWS credentials:

    ```json5
    {
      memory: {
        search: {
          provider: "bedrock",
          model: "amazon.titan-embed-text-v2:0", // default
        },
      },
    }
    ```

    See [Bedrock embedding config](/reference/memory-config#bedrock-embedding-config)
    for supported models and dimensions.

  </Accordion>
</AccordionGroup>

## Related

- [Model selection](/concepts/model-providers)
- [Bedrock Mantle](/providers/bedrock-mantle)
- [Prompt caching](/reference/prompt-caching)
- [Troubleshooting](/help/troubleshooting)
