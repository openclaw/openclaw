---
summary: "Connect Architect Inference as a custom OpenAI-compatible provider"
title: "Architect Inference"
read_when:
  - You want to use Architect Inference with OpenClaw
  - You want to configure a per-request price cap
---

[Architect Inference](https://inference.ai.exchange) is an inference exchange
with an OpenAI-compatible endpoint. It has no plugin: configure it as a
[custom provider](/gateway/config-tools/custom-providers) with the
`openai-completions` API.

| Property    | Value                                          |
| ----------- | ---------------------------------------------- |
| Provider id | `liquid` (custom)                              |
| Auth        | Architect Inference API key with `spend` scope |
| API         | `openai-completions`                           |
| Base URL    | `https://router.inference.ai.exchange/v1`      |

## Setup

1. Sign in at [inference.ai.exchange](https://inference.ai.exchange), add
   credit to your workspace, and create an API key with the `spend` scope:

   ```bash
   export LIQUID_API_KEY="example-liquid-key-not-real"
   ```

2. Merge this into `openclaw.json`. Keep `/v1` in `baseUrl`; the client appends
   `chat/completions`.

   ```json5
   {
     models: {
       providers: {
         liquid: {
           baseUrl: "https://router.inference.ai.exchange/v1",
           api: "openai-completions",
           headers: {
             "X-Title": "OpenClaw",
             "x-liquid-cap-usd": "1.00",
           },
           models: [
             {
               id: "liquid.auto",
               name: "liquid.auto",
               input: ["text"],
               contextWindow: 128000,
               maxTokens: 8192,
             },
           ],
         },
       },
     },
   }
   ```

3. Save the key. This stores it in the shared credential store and binds the
   provider to it, so the key need not stay in the Gateway environment. If the
   command reports that the Gateway has not applied the settings, restart the
   Gateway.

   ```bash
   printf '%s\n' "$LIQUID_API_KEY" | openclaw models auth paste-api-key --provider liquid --agent main
   ```

4. Select and test the model:

   ```bash
   openclaw models set liquid/liquid.auto
   openclaw agent exec --cwd . --model liquid/liquid.auto "Reply with the word ready"
   ```

## Models

The model `id` is sent unchanged; `liquid.auto` lets the exchange pick a model
per request. List current names with
`curl https://router.inference.ai.exchange/v1/models` and add a `models` entry
for each one you want. Set `contextWindow` and `maxTokens` to that model's
limits; OpenClaw uses the context window to decide when to compact.

## Headers and spending

| Header             | Purpose                                              |
| ------------------ | ---------------------------------------------------- |
| `X-Title`          | Identifies OpenClaw on Architect Inference receipts. |
| `x-liquid-cap-usd` | Maximum charge for one request, in USD.              |

Headers go with every request to this provider, including compaction. A turn
can make several requests, so the cap is per request, not per turn; use the
key's spend limit to bound total spend. To change the cap:

```bash
openclaw config set models.providers.liquid.headers.x-liquid-cap-usd '"0.25"' --strict-json
```

## Errors and fallbacks

Normal [model failover](/concepts/model-failover) applies, including
[billing disables](/concepts/model-failover#billing-disables) for `402`. A
fallback at another provider can answer and bill you there. To stay on
Architect Inference, use only `liquid/` fallbacks or clear them:

```bash
openclaw config set agents.defaults.model.fallbacks '[]' --strict-json
```

| Symptom                          | Check                                                                     |
| -------------------------------- | ------------------------------------------------------------------------- |
| `401`                            | Save a valid key with the command above.                                  |
| `402`                            | Check workspace credit and the key's spend limit, then billing cooldowns. |
| `404`                            | Keep `/v1` at the end of `baseUrl`.                                       |
| `no_eligible_offer`              | Inspect `eligibility.excluded` in the error response.                     |
| No receipt for a successful turn | Check whether a fallback at another provider answered.                    |
