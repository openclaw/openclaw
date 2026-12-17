---
summary: "Use Upstage Solar models with OpenClaw"
read_when:
  - You want to use Upstage Solar Pro 4 or Solar Mini 4.5 with OpenClaw
  - You need the Upstage API key or model limits
title: "Upstage"
---

[Upstage](https://www.upstage.ai) provides hosted **Solar** models through an
OpenAI-compatible Chat Completions API. OpenClaw provides the official Upstage
plugin for that endpoint.

| Property   | Value                                                         |
| ---------- | ------------------------------------------------------------- |
| Provider   | `upstage`                                                     |
| Auth       | `UPSTAGE_API_KEY`                                             |
| API        | OpenAI-compatible Chat Completions (`openai-completions`)     |
| Base URL   | `https://api.upstage.ai/v1`                                   |
| Default    | `upstage/solar-pro-4`                                         |
| Models     | `solar-pro-4`, `solar-mini-4-5`                              |
| Context    | 524,288 tokens                                                |
| Max output | 131,072 tokens                                                |
| Input      | Text                                                          |

## Install plugin

Install the official package:

```bash
openclaw plugins install @openclaw/upstage-provider
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Getting started

<Steps>
  <Step title="Create an API key">
    Sign in to the [Upstage Console](https://console.upstage.ai) and create a key
    on the [API keys](https://console.upstage.ai/api-keys) page.
  </Step>
  <Step title="Run onboarding">
    ```bash
    openclaw onboard --auth-choice upstage-api-key
    ```
  </Step>
  <Step title="Verify the model">
    ```bash
    openclaw models list --provider upstage
    ```
  </Step>
</Steps>

Onboarding adds the hosted catalog and selects `upstage/solar-pro-4` when no
primary model is already configured.

Credential setup stores only the connection and does not copy manifest catalog
rows into saved config. With `models.mode: "replace"`, add explicit Upstage
model rows under `models.providers.upstage.models`.

### Non-interactive setup

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice upstage-api-key \
  --upstage-api-key "$UPSTAGE_API_KEY"
```

## Model catalog

| Model ref                        | Input | Context | Max output | Notes                                  |
| -------------------------------- | ----- | ------- | ---------- | -------------------------------------- |
| `upstage/solar-pro-4`            | text  | 524,288 | 131,072    | Default flagship model                 |
| `upstage/solar-mini-4-5`         | text  | 524,288 | 131,072    | Compact, cost-efficient model          |

Upstage also serves dated snapshots such as `solar-pro-4-260806` and
`solar-mini-4-5-261203`. To pin a snapshot, add a custom model row for it under
`models.providers.upstage.models`.

Contributor mode (`solar-pro-4-contributor`, 70% off list) is intentionally not
included in the built-in catalog. Upstage stores full requests and responses
from that alias for up to one year and uses them for diagnostics, evaluation,
and training (PII is masked). If you accept those terms and your organization
owner has enabled Contributor models in the Upstage Console, you can add a
custom model row for `solar-pro-4-contributor` under
`models.providers.upstage.models`.

## Reasoning behavior

Solar Pro 4 and Solar Mini 4.5 leave reasoning off by default. OpenClaw maps
`/think off` to `reasoning_effort: "none"` and sends the selected thinking level
(`minimal`, `low`, `medium`, `high`, `xhigh`, or `max`) as `reasoning_effort`.
When reasoning is enabled, Upstage returns the trace in the `reasoning` response
field, which OpenClaw displays as thinking.

## Pricing

The built-in catalog uses Upstage's list prices in USD per million tokens:

- Solar Pro 4: $0.30 input, $0.06 cached input, $1.20 output.
- Solar Mini 4.5: $0.10 input, $0.01 cached input, $0.40 output.

Promotional discounts may change effective billing; the
[Upstage pricing page](https://console.upstage.ai/docs/models) and your billing
records are authoritative.

## Troubleshooting

<AccordionGroup>
  <Accordion title="The key works in a shell but not in the Gateway">
    Daemon-managed Gateway processes do not inherit every interactive shell
    variable. Put `UPSTAGE_API_KEY` in `~/.openclaw/.env`, configure it through
    onboarding, or use an approved secret reference.
  </Accordion>

  <Accordion title="Requests fail with 401 or 429">
    `401` means the API key is invalid or missing. `429` means the account hit a
    rate limit; check the Upstage console and retry after the backoff window.
  </Accordion>

  <Accordion title="The model does not appear">
    Run `openclaw plugins list` and confirm the `upstage` plugin is enabled, then
    run `openclaw models list --provider upstage`.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Provider configuration, model refs, and failover behavior.
  </Card>
  <Card title="Upstage API docs" href="https://console.upstage.ai/docs" icon="arrow-up-right-from-square">
    Chat Completions, reasoning, and model details.
  </Card>
  <Card title="Secrets" href="/gateway/secrets" icon="key">
    Store provider credentials without embedding plaintext in config.
  </Card>
</CardGroup>
