---
summary: "Route image understanding through local or hosted Ollama vision models"
read_when:
  - You want image description through an Ollama vision model
  - You are configuring an image-model default for Ollama
title: "Ollama vision and image description"
sidebarTitle: "Vision"
---

## Vision and image description

OpenClaw can describe images with local or hosted Ollama vision models.

```bash
ollama pull qwen2.5vl:7b
export OLLAMA_API_KEY="ollama-local"
openclaw infer image describe --file ./photo.jpg --model ollama/qwen2.5vl:7b --json
```

`--model` must be a full `<provider/model>` ref. If the call fails, OpenClaw tries
`agents.defaults.imageModel.fallbacks`. To send an image with your own prompt, use
`infer model run --file`.

To use Ollama for images in incoming messages:

```json5
{
  agents: {
    defaults: {
      imageModel: {
        primary: "ollama/qwen2.5vl:7b",
      },
    },
  },
}
```

Use the full `ollama/<model>` ref here too.

Local vision models can be slow, and can crash if Ollama allocates their full context.
Raise the timeout and cap `num_ctx`:

```json5
{
  models: {
    providers: {
      ollama: {
        models: [
          {
            id: "qwen2.5vl:7b",
            name: "qwen2.5vl:7b",
            input: ["text", "image"],
            params: { num_ctx: 2048, keep_alive: "1m" },
          },
        ],
      },
    },
  },
  tools: {
    media: {
      models: [
        {
          provider: "ollama",
          model: "qwen2.5vl:7b",
          timeoutSeconds: 300,
          capabilities: ["image"],
        },
      ],
      image: {
        timeoutSeconds: 180,
      },
    },
  },
}
```

This timeout applies to incoming images and to the `view_image` tool.

If you list models yourself in `models.providers.ollama.models`, mark vision models
with `input: ["text", "image"]`. OpenClaw rejects image requests for models that are
not marked. For discovered models, OpenClaw reads this from Ollama.
