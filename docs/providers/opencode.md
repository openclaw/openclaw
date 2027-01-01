---
summary: "Use OpenCode Zen and Go catalogs with OpenClaw"
read_when:
  - You want OpenCode-hosted model access
  - You want to pick between the Zen and Go catalogs
title: "OpenCode"
---

OpenCode exposes two hosted catalogs in OpenClaw:

| Catalog | Prefix            | Runtime provider |
| ------- | ----------------- | ---------------- |
| **Zen** | `opencode/...`    | `opencode`       |
| **Go**  | `opencode-go/...` | `opencode-go`    |

<a id="shared-credentials" />
<a id="api-key-aliases" />

Both use the same OpenCode API key, `OPENCODE_API_KEY` (alias `OPENCODE_ZEN_API_KEY`).
Go also needs its own paid subscription.

## Getting started

<Tabs>
  <Tab title="Zen catalog">
    **Best for:** the curated OpenCode multi-model proxy (Claude, GPT, Gemini, GLM,
    DeepSeek, Kimi, MiniMax, Qwen).

    <Steps>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice opencode-zen
        ```

        Or pass the key directly:

        ```bash
        openclaw onboard --opencode-zen-api-key "$OPENCODE_API_KEY"
        ```
      </Step>
      <Step title="Set a Zen model as the default">
        ```bash
        openclaw config set agents.defaults.model.primary "opencode/gpt-5.6-sol"
        ```
      </Step>
      <Step title="Verify models are available">
        ```bash
        openclaw models list --provider opencode
        ```
      </Step>
    </Steps>

  </Tab>

  <Tab title="Go catalog">
    **Best for:** the separately subscribed Go lineup across DeepSeek, GLM, GPT,
    Grok, Hy3, Kimi, MiMo, MiniMax, and Qwen.

    <Steps>
      <Step title="Run onboarding">
        ```bash
        openclaw onboard --auth-choice opencode-go
        ```

        Or pass the key directly:

        ```bash
        openclaw onboard --opencode-go-api-key "$OPENCODE_API_KEY"
        ```
      </Step>
      <Step title="Set a Go model as the default">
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
</Tabs>

## Browser sign-in

Instead of an API key, you can sign in to an OpenCode Console workspace in your browser:

```bash
openclaw models auth login --provider opencode --method oauth
openclaw models auth login --provider opencode-go --method oauth
```

Open the link OpenClaw prints, confirm the code, and pick a workspace. Zen and Go need
separate sign-ins. Sign in to Go only if the workspace has a Go subscription.

You can also choose **OpenCode Console (browser sign-in)** or **OpenCode Go (browser
sign-in)** during `openclaw onboard`, with `/login` in chat, or on the Models page.

## Config example

```json5
{
  env: { vars: { OPENCODE_API_KEY: "sk-..." } },
  agents: { defaults: { model: { primary: "opencode/gpt-5.6-sol" } } },
}
```

## Provider catalogs

Zen and Go share a model metadata feed. For a slow feed, set `plugin-sdk.provider-catalog-live-acquisition-internal` in the [operation timeout map](/gateway/configuration-reference#operation-timeouts). A standalone refresh defaults to 15 seconds. During catalog discovery, the refresh inherits the discovery budget unless you set a shorter limit. Fetching the models available to your account is a separate request.

For a slow account model list, set `plugin.opencode.model-discovery` for Zen or `plugin.opencode-go.model-discovery` for Go. Each defaults to 5,000 ms. The list and metadata requests use the settings for the current call. A shorter overall discovery deadline still applies.

### Zen

| Property         | Value                                                                    |
| ---------------- | ------------------------------------------------------------------------ |
| Runtime provider | `opencode`                                                               |
| Example models   | `opencode/gpt-5.6-sol`, `opencode/kimi-k3`, `opencode/deepseek-v4-flash` |

Run `openclaw models list --provider opencode` for the current models. New models appear
without an OpenClaw update. Deprecated models are not listed, but existing refs to them
still resolve.

A listed model can still refuse to run:

| Error               | Meaning and fix                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `403 FreeTierError` | The model's free tier accepts only the OpenCode client. Choose another model or a paid plan with API access. Signing in again does not help. |
| `402`               | Your OpenCode account needs more credit.                                                                                                     |

Costs shown in OpenClaw are estimates from OpenCode's advertised prices. Prices you
[configure yourself](/concepts/models#hosted-catalog-updates) win.

#### Kimi K3 thinking

For `opencode/kimi-k3`, choose **Off**, **Low**, **High** (default), or **Max**. The
picker can also show [**Ultra**](/tools/thinking).

### Go

| Property         | Value                                                                               |
| ---------------- | ----------------------------------------------------------------------------------- |
| Runtime provider | `opencode-go`                                                                       |
| Example models   | `opencode-go/kimi-k3`, `opencode-go/deepseek-v4.1-flash`, `opencode-go/qwen3.8-max` |

See [OpenCode Go](/providers/opencode-go) for models and access requirements.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Getting an API key">
    Create an OpenCode account and generate an API key at
    [opencode.ai/auth](https://opencode.ai/auth). Manage billing in the OpenCode
    dashboard. During setup, OpenClaw can store one key for both Zen and Go.
  </Accordion>

  <Accordion title="Pricing and privacy">
    Billing, data retention, and training policies vary by model. Check
    [OpenCode Zen pricing and policy](https://opencode.ai/docs/zen/) before you choose
    one. Free models can be temporary.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="OpenCode Go" href="/providers/opencode-go" icon="server">
    Go models and access requirements.
  </Card>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Configuration reference" href="/gateway/configuration-reference" icon="gear">
    Full config reference for agents, models, and providers.
  </Card>
  <Card title="OpenCode plugin reference" href="/plugins/reference/opencode" icon="plug">
    Native sessions, the session catalog toggle, and plugin config keys.
  </Card>
</CardGroup>
