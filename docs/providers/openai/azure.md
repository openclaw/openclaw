---
summary: "Point the bundled openai provider at an Azure OpenAI resource"
read_when:
  - You are routing image generation through Azure OpenAI
  - You need the Azure API version, deployment naming, or region rules
title: "Azure OpenAI endpoints"
sidebarTitle: "Azure endpoints"
---

## Azure OpenAI endpoints

The bundled `openai` provider can generate images through an Azure OpenAI resource.
Realtime voice on Azure has its own settings; see
[Voice and speech](/providers/openai/voice-and-speech).

### Configuration

Point `models.providers.openai.baseUrl` at your Azure resource and set `apiKey` to the
Azure OpenAI key, not an OpenAI Platform key:

```json5
{
  models: {
    providers: {
      openai: {
        baseUrl: "https://<your-resource>.openai.azure.com",
        apiKey: "<azure-openai-api-key>",
      },
    },
  },
}
```

OpenClaw uses Azure's image API for these hosts:

- `*.openai.azure.com`
- `*.services.ai.azure.com`
- `*.cognitiveservices.azure.com`

The configured `apiKey` wins over `OPENAI_API_KEY`. Azure image requests time out after
600 seconds; a per-call `timeoutMs` overrides this.

### API version

Set `AZURE_OPENAI_API_VERSION` to choose an Azure API version for images. The default is
`2024-12-01-preview`.

```bash
export AZURE_OPENAI_API_VERSION="2024-12-01-preview"
```

### Model names are deployment names

For Azure image requests, use the **deployment name** from the Azure portal, not the
OpenAI model id. For a deployment called `gpt-image-2-prod`:

```
/tool image_generate model=openai/gpt-image-2-prod prompt="A clean poster" size=1024x1024 count=1
```

### Regional availability

Azure offers image generation only in some regions, for example `eastus2`,
`swedencentral`, `polandcentral`, `westus3`, and `uaenorth`. Check Microsoft's current
list and confirm that your region has the model.

### Parameter differences

Azure can reject image options that OpenAI accepts, such as some `background` values on
`gpt-image-2`. If a request fails with a validation error, check which parameters your
deployment and API version support.

<Note>
Setting `openai.baseUrl` changes image generation only. For chat on Azure, use
onboarding or a separate Azure provider such as `azure-openai-responses/*`.
</Note>
