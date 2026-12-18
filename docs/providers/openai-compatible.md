---
summary: "Shared setup for hosted OpenAI-compatible provider plugins: install, auth, base URL, model refs, and troubleshooting"
read_when:
  - You are setting up a hosted provider that uses an OpenAI-compatible API
  - You need the common onboarding, env var, or model ref pattern for a provider plugin
  - A provider page links here for setup steps
title: "OpenAI-compatible providers"
---

Many provider plugins call an OpenAI-compatible Chat Completions API
(`api: "openai-completions"`). They share one setup flow. Each provider page
lists only its own values (provider id, package, env var, base URL, default
model) and its quirks. To add an endpoint that has no plugin, see
[Custom providers and base URLs](/gateway/config-tools/custom-providers).

## Install the plugin

Official external providers ship as npm packages:

```bash
openclaw plugins install @openclaw/<provider>-provider
```

Installation applies to a running Gateway automatically; otherwise it takes
effect on the next startup. See
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
Bundled providers skip this step.

## Authenticate

Use the onboarding auth choice from the provider page:

```bash
openclaw onboard --auth-choice <provider>-api-key
```

For scripted or CI installs, pass the key directly:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice <provider>-api-key \
  --<provider>-api-key "$PROVIDER_API_KEY"
```

`--mode` defaults to `local`. Run onboarding on the Gateway host: remote-client
onboarding (`--mode remote`) configures only the local client connection and
does not store provider credentials on the server.

Or set the provider env var instead of onboarding:

```bash
export PROVIDER_API_KEY="<your-api-key>" # pragma: allowlist secret
```

<Warning>
If the Gateway runs as a managed service (launchd, systemd, Docker), the key
must be visible to that process. A key exported only in an interactive shell
does not reach the service. Put it in `~/.openclaw/.env` or load it through
`env.shellEnv`, then restart the Gateway. See
[Environment variables](/help/environment).
</Warning>

## Select a model

Model refs use the form `<provider>/<model-id>`. The model id is the exact,
case-sensitive id from the provider, and it can contain slashes
(`groq/openai/gpt-oss-120b`). Onboarding sets the provider's default model; to
set it yourself:

```json5
{
  agents: {
    defaults: {
      model: { primary: "<provider>/<model-id>" },
    },
  },
}
```

Each plugin ships a seed catalog of common models. The provider can accept ids
that are not in the catalog. These ids use conservative default metadata until
you add an explicit model entry (see below).

Check what your installed version knows and whether auth resolves:

```bash
openclaw models list --provider <provider>
openclaw models status --json
```

When the key is unresolved, `openclaw models status --json` reports the
credential under `auth.unusableProfiles`.

## Override the base URL or model metadata

Most setups need only the API key. Use `models.providers.<provider>` to change
the base URL or to set metadata for a model:

```json5
{
  models: {
    mode: "merge",
    providers: {
      "<provider>": {
        baseUrl: "https://api.example.com/v1",
        apiKey: "${PROVIDER_API_KEY}",
        api: "openai-completions",
        models: [
          {
            id: "<model-id>",
            name: "Display name",
            input: ["text", "image"],
            reasoning: false,
            contextWindow: 32768,
            maxTokens: 4096,
          },
        ],
      },
    },
  },
}
```

| Key           | Type                     | Default               | Description                                                                                   |
| ------------- | ------------------------ | --------------------- | --------------------------------------------------------------------------------------------- |
| `models.mode` | `"merge"` or `"replace"` | `"merge"`             | `merge` keeps the plugin catalog and applies your entries on top; `replace` uses only config. |
| `baseUrl`     | string                   | plugin value          | API root, including `/v1`.                                                                    |
| `apiKey`      | string or SecretRef      | provider auth profile | Use `${ENV_VAR}` to read from the environment.                                                |
| `api`         | string                   | plugin value          | Wire protocol; `"openai-completions"` for these providers.                                    |
| `models`      | array                    | `[]`                  | Explicit model rows. Leave empty to use catalog or discovered rows.                           |

For every provider field and the merge rules, see
[Custom providers and base URLs](/gateway/config-tools/custom-providers).

## Troubleshooting

- `401` or `403`: confirm the provider env var is visible to the Gateway
  process, or run onboarding again to store the key in the auth profile.
- Unknown model: use the exact case-sensitive id after the `<provider>/`
  prefix, as shown by `openclaw models list --provider <provider>`.
- Tool calls returned as text: choose a model that the provider documents for
  native function calling.
- Intermittent provider errors: try a different model route, or configure the
  provider as a [fallback](/concepts/model-failover) instead of the only
  primary.

## Related

- [Provider directory](/providers/index)
- [Model providers](/concepts/model-providers)
- [Custom providers and base URLs](/gateway/config-tools/custom-providers)
- [Thinking modes](/tools/thinking)
