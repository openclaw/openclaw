---
summary: "Use the OpenCode Go catalog with the shared OpenCode setup"
read_when:
  - You want the OpenCode Go catalog
  - You need the runtime model refs for Go-hosted models
title: "OpenCode Go"
---

<a id="shared-credentials" />

OpenCode Go is a separate paid subscription inside [OpenCode](/providers/opencode). It
uses the same `OPENCODE_API_KEY` as Zen, but a Zen key does not include Go access. The
plugin is bundled with OpenClaw.

| Property         | Value                                              |
| ---------------- | -------------------------------------------------- |
| Runtime provider | `opencode-go`                                      |
| Plugin           | Bundled (`opencode-go`)                            |
| Auth             | `OPENCODE_API_KEY` (alias: `OPENCODE_ZEN_API_KEY`) |
| Parent setup     | [OpenCode](/providers/opencode)                    |

## Getting started

<Tabs>
  <Tab title="Interactive">
    <Steps>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice opencode-go
        ```
      </Step>
      <Step title="Set a Go model as default">
        ```bash
        openclaw config set agents.defaults.model.primary "opencode-go/kimi-k3"
        ```
      </Step>
      <Step title="Verify models are available">
        ```bash
        openclaw models list --provider opencode-go
        ```
      </Step>
    </Steps>
  </Tab>

  <Tab title="Non-interactive">
    <Steps>
      <Step title="Pass the key directly">
        ```bash
        openclaw onboard --non-interactive --accept-risk --skip-health \
          --auth-choice opencode-go --opencode-go-api-key "$OPENCODE_API_KEY"
        ```
      </Step>
      <Step title="Verify models are available">
        ```bash
        openclaw models list --provider opencode-go
        ```
      </Step>
    </Steps>
  </Tab>
</Tabs>

## Browser sign-in

To sign in with your browser instead of an API key, run
`openclaw models auth login --provider opencode-go --method oauth` and pick a
workspace with a Go subscription. Go keeps a sign-in separate from the Zen
catalog's. See [OpenCode browser sign-in](/providers/opencode#browser-sign-in).

## Config example

```json5
{
  env: { vars: { OPENCODE_API_KEY: "YOUR_API_KEY_HERE" } }, // pragma: allowlist secret
  agents: { defaults: { model: { primary: "opencode-go/kimi-k3" } } },
}
```

## Catalog

Run `openclaw models list --provider opencode-go` for the current models, such as
`opencode-go/kimi-k3`, `opencode-go/deepseek-v4.1-flash`, and `opencode-go/qwen3.8-max`.
New models appear without an OpenClaw update.

The list does not show whether your account can use a model. Every model, including
promotional ones, needs an active Go subscription.

## Endpoint outages

If Go returns a 403 with `Upstream request failed: Endpoint is unavailable.`, the model's
endpoint is down. Your key is fine. OpenClaw uses your configured fallback models.

## Privacy

Data retention and training policies vary by model and can change. Check the
[OpenCode Go privacy table](https://opencode.ai/docs/go/#privacy) before you use one.

## Advanced configuration

<a id="routing-behavior" />

OpenClaw selects the API and endpoint for each model. You do not need any provider
configuration. If you set a custom proxy URL, OpenClaw uses it unchanged.

## Related

<CardGroup cols={2}>
  <Card title="OpenCode (parent)" href="/providers/opencode" icon="server">
    Zen setup, browser sign-in, and API keys.
  </Card>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
</CardGroup>
