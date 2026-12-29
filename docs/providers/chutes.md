---
summary: "Chutes setup (OAuth or API key, model discovery, aliases)"
title: "Chutes"
read_when:
  - You want to use Chutes with OpenClaw
  - You need the OAuth or API key setup path
  - You want the default model, aliases, or discovery behavior
---

[Chutes](https://chutes.ai) exposes open-source model catalogs through an
OpenAI-compatible API, with browser OAuth or API-key auth. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Chutes-specific values are below.

| Property        | Value                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------- |
| Provider id     | `chutes`                                                                                      |
| Package         | `@openclaw/chutes-provider`                                                                   |
| Auth env vars   | `CHUTES_API_KEY` ([get a key](https://chutes.ai/app/settings/api-keys)), `CHUTES_OAUTH_TOKEN` |
| Onboarding flag | `--auth-choice chutes` (OAuth) or `--auth-choice chutes-api-key`                              |
| Direct CLI flag | `--chutes-api-key <key>`                                                                      |
| API             | OpenAI-compatible                                                                             |
| Base URL        | `https://llm.chutes.ai/v1`                                                                    |
| Default model   | `chutes/zai-org/GLM-5.2-TEE`                                                                  |

## OAuth

`openclaw onboard --auth-choice chutes` opens the browser where it can and
prints the sign-in URL. It accepts the browser callback or a pasted redirect
URL, whichever comes first. Tokens auto-refresh through auth profiles.
`CHUTES_OAUTH_TOKEN` supplies an existing access token (for example in CI) and
skips the browser flow. Optional overrides:

| Variable                    | Purpose                                                         |
| --------------------------- | --------------------------------------------------------------- |
| `CHUTES_CLIENT_ID`          | OAuth client id (prompted if unset)                             |
| `CHUTES_CLIENT_SECRET`      | OAuth client secret                                             |
| `CHUTES_OAUTH_REDIRECT_URI` | Redirect URI (default `http://127.0.0.1:1456/oauth-callback`)   |
| `CHUTES_OAUTH_SCOPES`       | Space-separated scopes (default `openid profile chutes:invoke`) |

See the [Chutes OAuth docs](https://chutes.ai/docs/sign-in-with-chutes/overview)
for redirect-app requirements.

## Discovery and pricing

With Chutes auth, OpenClaw lists models from Chutes and caches the result for 5 minutes. If your
credential is rejected or the request fails, the catalog shows as unavailable.

Prices come from the [Chutes model catalog](https://llm.chutes.ai/v1/models). A missing price does
not mean a model is free.

With `models.mode: "replace"`, discovery is off and onboarding writes the bundled catalog into
config. Re-running setup keeps your model rows and prices.

## Models

Onboarding registers these aliases:

| Alias           | Target model                           |
| --------------- | -------------------------------------- |
| `chutes-pro`    | `chutes/deepseek-ai/DeepSeek-V3.2-TEE` |
| `chutes-vision` | `chutes/moonshotai/Kimi-K2.6-TEE`      |

Bundled fallback catalog:

| Model ref                              | Picker status |
| -------------------------------------- | ------------- |
| `chutes/zai-org/GLM-5.2-TEE`           | Visible       |
| `chutes/deepseek-ai/DeepSeek-V3.2-TEE` | Visible       |
| `chutes/moonshotai/Kimi-K2.6-TEE`      | Visible       |
| `chutes/Qwen/Qwen3.6-27B-TEE`          | Visible       |
| `chutes/Qwen/Qwen3.5-397B-A17B-TEE`    | Hidden        |

Hidden models stay selectable. A listed model is not proof that your
account can use it. Run `openclaw models list --all --provider chutes` for
the full list.

Chutes reports token usage only when a stream completes.

```json5
{
  agents: {
    defaults: {
      model: { primary: "chutes/zai-org/GLM-5.2-TEE" },
      models: {
        "chutes/zai-org/GLM-5.2-TEE": { alias: "Chutes GLM 5.2" },
        "chutes/deepseek-ai/DeepSeek-V3.2-TEE": { alias: "Chutes DeepSeek V3.2" },
      },
    },
  },
}
```
