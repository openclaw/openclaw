---
summary: "Connect OpenUncensored as a custom OpenAI-compatible provider for uncensored and abliterated open-weight models"
title: "OpenUncensored"
read_when:
  - You want to use uncensored or abliterated open-weight models with OpenClaw
  - You need OpenUncensored model ids, limits, or thinking settings
---

[OpenUncensored](https://openuncensored.com) serves uncensored and abliterated
open-weight models, such as DeepSeek, GLM, Kimi, and Qwen, through an
OpenAI-compatible API. It has no plugin: configure it as a
[custom provider](/gateway/config-tools/custom-providers) with the
`openai-completions` API. OpenUncensored's
[terms](https://openuncensored.com/terms) apply to every request.

| Property    | Value                                                                                 |
| ----------- | ------------------------------------------------------------------------------------- |
| Provider id | `openuncensored` (custom)                                                             |
| Auth        | Prepaid API key from [openuncensored.com/credits](https://openuncensored.com/credits) |
| API         | `openai-completions`                                                                  |
| Base URL    | `https://api.openuncensored.com/v1`                                                   |

## Setup

1. Buy a prepaid key on the [credits page](https://openuncensored.com/credits).
   No account is needed. Save the key, because the page shows it once:

   ```bash
   export OPENUNCENSORED_API_KEY="example-openuncensored-key-not-real"
   ```

2. Merge this into `openclaw.json`. Keep `/v1` in `baseUrl`; the client appends
   `chat/completions`.

   ```json5
   {
     models: {
       providers: {
         openuncensored: {
           baseUrl: "https://api.openuncensored.com/v1",
           api: "openai-completions",
           models: [
             {
               id: "deepseek-v4.1-flash-1214-uncensored",
               name: "DeepSeek V4.1 Flash 1214 Uncensored",
               reasoning: true,
               input: ["text", "image"],
               contextWindow: 1000000,
               maxTokens: 32768,
               compat: {
                 supportsUsageInStreaming: true,
                 supportedReasoningEfforts: ["none", "low", "high", "max"],
                 reasoningEffortMap: { off: "none" },
               },
             },
             {
               id: "glm-5.3-flash-uncensored",
               name: "GLM 5.3 Flash Uncensored",
               reasoning: true,
               input: ["text"],
               contextWindow: 1000000,
               maxTokens: 32768,
               compat: {
                 supportsUsageInStreaming: true,
                 supportedReasoningEfforts: ["low", "high", "max"],
               },
             },
             {
               id: "kimi-k3.1-pro-uncensored",
               name: "Kimi K3.1 Pro Uncensored",
               reasoning: true,
               input: ["text", "image"],
               contextWindow: 1000000,
               maxTokens: 32768,
               compat: {
                 supportsUsageInStreaming: true,
                 supportedReasoningEfforts: ["none", "low", "high", "max"],
                 reasoningEffortMap: { off: "none" },
               },
             },
           ],
         },
       },
     },
   }
   ```

3. Save the key. This stores it in the shared credential store and binds the
   provider to it. If the command reports that the Gateway has not applied the
   settings, restart the Gateway.

   ```bash
   printf '%s\n' "$OPENUNCENSORED_API_KEY" | openclaw models auth paste-api-key --provider openuncensored
   ```

   With more than one agent, add `--agent <id>`. `openclaw agents list` shows the
   ids.

4. Select and test the model:

   ```bash
   openclaw models set openuncensored/deepseek-v4.1-flash-1214-uncensored
   openclaw agent exec --json --cwd . --model openuncensored/deepseek-v4.1-flash-1214-uncensored "Reply with the word ready"
   ```

   In the result, check that `provider` is `openuncensored` and `model` is the id
   you set. Other values mean that a configured fallback answered.

## Models

List current ids with `curl https://api.openuncensored.com/v1/models`; no key is
needed. Add a `models` entry for each one you want. Set `contextWindow` to its
`context_length`, and add `image` to `input` only when its `input_modalities`
include `image`. OpenClaw uses the context window to decide when to compact.

The example omits `cost`: each reply reports its billed amount, and OpenClaw
records that. Rates are on the [models page](https://openuncensored.com/models).
To check the credit left on a key without putting the key in curl's arguments:

```bash
printf 'Authorization: Bearer %s\n' "$OPENUNCENSORED_API_KEY" |
  curl --header @- https://api.openuncensored.com/v1/credits
```

## Thinking and usage

DeepSeek V4.1 Flash 1214 Uncensored and Kimi K3.1 Pro Uncensored accept `none`, so
the `off: "none"` mapping makes `/think off` disable their thinking. GLM 5.3 Flash
Uncensored cannot turn thinking off completely; use `low` for the shortest thinking.
See [Custom OpenAI-compatible endpoints](/tools/thinking#custom-openai-compatible-endpoints).

`compat.supportsUsageInStreaming: true` requests token usage on streamed replies.
Without it, streamed turns record no tokens.

## Errors and fallbacks

Normal [model failover](/concepts/model-failover) applies, including
[billing disables](/concepts/model-failover#billing-disables) for `402`.

| Symptom                 | Check                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `401`                   | Save a valid key with the command above.                                                       |
| `402`                   | The key is out of credit. Top it up on the [credits page](https://openuncensored.com/credits). |
| `404`                   | Keep `/v1` at the end of `baseUrl`, and use an exact id from `/v1/models`.                     |
| `429`                   | Wait and retry. A key allows at most 32 requests at once.                                      |
| Reasoning but no answer | Raise `maxTokens` on the model entry or lower the thinking level.                              |
