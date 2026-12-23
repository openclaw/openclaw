---
summary: "Balance recall quality against speed: query modes, prompt styles, and the recall model."
read_when:
  - You are tuning recall quality against latency
  - You want a dedicated fast recall model
title: "Query modes, prompts, and models"
---

## Query modes

`config.queryMode` sets how much of the conversation recall sees. Use the
smallest mode that still handles follow-up questions well.

<a id="message" />
<a id="recent" />
<a id="full" />

| Mode      | Recall sees                                    | Use it for                                                    | Starting `timeoutMs` |
| --------- | ---------------------------------------------- | ------------------------------------------------------------- | -------------------- |
| `message` | The latest user message                        | The fastest recall, mainly for stable preferences             | 3000-5000            |
| `recent`  | The latest message and the last few turns      | Follow-up questions that depend on recent turns. The default. | 15000                |
| `full`    | The latest message and as much history as fits | Questions that need more history than `recent` keeps          | 15000 or more        |

Every mode has a 4,000-character limit. Older history is dropped first. If the
latest message alone is too long, its middle is removed. This affects only
recall; the model that answers still gets your full message.

## Prompt styles

`config.promptStyle` sets how readily recall returns a memory:

| Style             | Behavior                                                      | Default for |
| ----------------- | ------------------------------------------------------------- | ----------- |
| `balanced`        | General purpose                                               | `recent`    |
| `strict`          | Returns the least; ignores most nearby context                | `message`   |
| `contextual`      | Gives conversation history more weight                        | `full`      |
| `recall-heavy`    | Accepts weaker but plausible matches                          | -           |
| `precision-heavy` | Returns nothing unless the match is obvious                   | -           |
| `preference-only` | Favors tastes, habits, routines, and recurring personal facts | -           |

## Model fallback policy

Recall uses the first of these that resolves:

1. `config.model`
2. The current session model
3. The agent's primary model
4. `config.modelFallback`

If none resolves, recall is skipped for that turn. `modelFallback` is not used
when a resolved model returns an error. `config.modelFallbackPolicy` is
deprecated and has no effect.

### Speed recommendations

Leave `config.model` unset to use your existing provider and auth. For faster
recall, set a small, fast model such as `cerebras/gpt-oss-120b` or
`google/gemini-3-flash`. Recall only calls memory tools, so it rarely needs a
large model.

#### Cerebras setup

```json5
{
  models: {
    providers: {
      cerebras: {
        baseUrl: "https://api.cerebras.ai/v1",
        apiKey: "${CEREBRAS_API_KEY}",
        api: "openai-completions",
        models: [{ id: "gpt-oss-120b", name: "GPT OSS 120B (Cerebras)" }],
      },
    },
  },
  plugins: {
    entries: {
      "active-memory": {
        enabled: true,
        config: { model: "cerebras/gpt-oss-120b" },
      },
    },
  },
}
```

Check that your Cerebras API key can call `chat/completions` for this model.
Seeing the model in `/v1/models` is not enough.
