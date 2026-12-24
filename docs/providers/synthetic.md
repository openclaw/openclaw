---
summary: "Use Synthetic's Anthropic-compatible API in OpenClaw"
read_when:
  - You want to use Synthetic as a model provider
  - You need a Synthetic API key or base URL setup
title: "Synthetic"
---

[Synthetic](https://synthetic.new) serves models through an Anthropic-compatible
API. OpenClaw supports it with the official `@openclaw/synthetic-provider` plugin.

| Property | Value                                 |
| -------- | ------------------------------------- |
| Provider | `synthetic`                           |
| Auth     | `SYNTHETIC_API_KEY`                   |
| API      | Anthropic Messages                    |
| Base URL | `https://api.synthetic.new/anthropic` |

## Getting started

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/synthetic-provider
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Get an API key">
    Get a `SYNTHETIC_API_KEY` from your Synthetic account, or let onboarding
    prompt you for one.
  </Step>
  <Step title="Run onboarding">
    ```bash
    openclaw onboard --auth-choice synthetic-api-key
    ```
  </Step>
  <Step title="Verify the default model">
    Onboarding sets the default model to `synthetic/syn:large:text`, an alias that
    Synthetic keeps pointed at its recommended large text model. Confirm it is
    registered:

    ```bash
    openclaw models list --refresh --provider synthetic
    ```

    Earlier releases set `synthetic/hf:MiniMaxAI/MiniMax-M3`, which Synthetic no
    longer lists. If your config still uses it, switch to the current default. If you
    use a model allowlist, first add the full ref to `agents.defaults.modelPolicy.allow`,
    or to `agents.entries.*.modelPolicy.allow` if that agent has its own list.
    With `models.mode: "replace"`, first add `syn:large:text` to
    `models.providers.synthetic.models`.

    ```bash
    openclaw models set synthetic/syn:large:text
    ```

    This changes the default for agents without their own model. If an agent sets
    `agents.entries.<id>.model`, change that too. If it also lists fallbacks, set
    `agents.entries.<id>.model.primary` instead:

    ```bash
    openclaw config set agents.entries.<id>.model synthetic/syn:large:text
    ```

  </Step>
</Steps>

<Warning>
OpenClaw appends `/v1` to the base URL automatically. Use
`https://api.synthetic.new/anthropic`, not `/anthropic/v1`.
</Warning>

## Config example

```json5
{
  env: { vars: { SYNTHETIC_API_KEY: "sk-..." } },
  agents: {
    defaults: {
      model: { primary: "synthetic/syn:large:text" },
      models: { "synthetic/syn:large:text": { alias: "Synthetic" } },
    },
  },
  models: {
    mode: "merge",
    providers: {
      synthetic: {
        baseUrl: "https://api.synthetic.new/anthropic",
        apiKey: "${SYNTHETIC_API_KEY}",
        api: "anthropic-messages",
        models: [
          {
            id: "syn:large:text",
            name: "Synthetic Large Text",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 524288,
            maxTokens: 65536,
          },
        ],
      },
    },
  },
}
```

## Model discovery

With a Synthetic credential, OpenClaw lists Synthetic's current text models,
including `syn:` aliases, with their limits and prices. Prices are estimates,
not a subscription bill. See Synthetic's
[current model list](https://dev.synthetic.new/docs/api/models) for availability
and recommended aliases.

When discovery is unavailable, OpenClaw uses a built-in list. It never changes
your selected model automatically. If you override the inference base URL,
OpenClaw skips discovery so your proxy credential is not sent to Synthetic.

<Tip>
Model refs use the form `synthetic/<modelId>`. Use
`openclaw models list --provider synthetic` to inspect your configured models.
</Tip>

<AccordionGroup>
  <Accordion title="Model allowlist">
    If you enable a model allowlist (`agents.defaults.modelPolicy.allow`), add every
    Synthetic model you plan to use. Models not in the allowlist are hidden
    from the agent.
  </Accordion>

  <Accordion title="Base URL override">
    If Synthetic changes its API endpoint, override the base URL:

    ```json5
    {
      models: {
        providers: {
          synthetic: {
            baseUrl: "https://new-api.synthetic.new/anthropic",
          },
        },
      },
    }
    ```

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Provider rules, model refs, and failover behavior.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="gear">
    Full config schema including provider settings.
  </Card>
  <Card title="Synthetic" href="https://synthetic.new" icon="arrow-up-right-from-square">
    Synthetic dashboard and API docs.
  </Card>
</CardGroup>
