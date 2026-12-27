---
summary: "ComfyUI workflow generation and Comfy Cloud MCP OAuth setup in OpenClaw"
title: "ComfyUI"
read_when:
  - You want to use local ComfyUI workflows with OpenClaw
  - You want to use Comfy Cloud with image, video, or music workflows
  - You want to connect Comfy Cloud with account OAuth through MCP
  - You need the comfy plugin config keys
---

Use Comfy Cloud's hosted MCP server for account OAuth and Comfy's own discovery
and generation tools. Use the `comfy` plugin for workflow-driven runs through
OpenClaw's shared media tools, with an API key for cloud workflows.

## Comfy Cloud with MCP OAuth

Save the hosted server and sign in with your Comfy account:

```bash
openclaw mcp set comfy '{"url":"https://cloud.comfy.org/mcp","transport":"streamable-http","auth":"oauth"}'
openclaw mcp login comfy
openclaw mcp status --verbose
```

Open the authorization URL printed by `login` and follow the CLI instructions.
If the browser cannot reach the loopback callback, use the printed `--code`
fallback. See the [MCP OAuth workflow](/cli/mcp/transports#oauth-workflow)
for callback, refresh, and sign-in recovery details.

After authorization, ask your agent to find Comfy templates or generate media.
Generation requires an active Comfy Cloud subscription. See Comfy's
[MCP setup guide](https://docs.comfy.org/agent-tools/mcp).

This sign-in does not configure the workflow plugin below, which needs its own API key.
To sign out, run `openclaw mcp logout comfy`.

## Workflow plugin

Install the official `comfy` plugin for workflow-driven ComfyUI runs:

```bash
openclaw plugins install @openclaw/comfy-provider
```

OpenClaw does not map `size`, `aspectRatio`, `resolution`, `durationSeconds`, or TTS
controls onto your graph; set them in the workflow.

| Property     | Detail                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------ |
| Provider     | `comfy`                                                                                    |
| Model        | `comfy/workflow`                                                                           |
| Shared tools | `image_generate`, `video_generate`, `music_generate`                                       |
| Auth         | Optional `headers` for local HTTP auth; `COMFY_API_KEY` or `COMFY_CLOUD_API_KEY` for cloud |

## What it supports

- Image generation and editing, with 1 reference image for edits
- Text-to-video and image-to-video, with 1 reference image
- Music and audio generation, with an optional reference image

## Getting started

Choose between running ComfyUI on your own machine or using Comfy Cloud.

<Tabs>
  <Tab title="Local">
    **Best for:** running your own ComfyUI instance on your machine or LAN.

    <Steps>
      <Step title="Start ComfyUI locally">
        Make sure your local ComfyUI instance is running (defaults to `http://127.0.0.1:8188`).
      </Step>
      <Step title="Prepare your workflow JSON">
        Export or create a ComfyUI workflow JSON file. Note the node IDs for the prompt input node and the output node you want OpenClaw to read from.
      </Step>
      <Step title="Configure the provider">
        Set `mode: "local"` and point at your workflow file. Minimal image example:

        ```json5
        {
          plugins: {
            entries: {
              comfy: {
                config: {
                  mode: "local",
                  baseUrl: "http://127.0.0.1:8188",
                  image: {
                    workflowPath: "./workflows/flux-api.json",
                    promptNodeId: "6",
                    outputNodeId: "9",
                  },
                },
              },
            },
          },
        }
        ```
      </Step>
      <Step title="Set the default model">
        Point OpenClaw at the `comfy/workflow` model for the capability you configured:

        ```json5
        {
          agents: {
            defaults: {
              mediaModels: {
                image: {
                  primary: "comfy/workflow",
                },
              },
            },
          },
        }
        ```
      </Step>
      <Step title="Verify">
        ```bash
        openclaw models list --provider comfy
        ```
      </Step>
    </Steps>

  </Tab>

  <Tab title="Comfy Cloud">
    **Best for:** running workflows on Comfy Cloud without managing local GPU resources.

    <Steps>
      <Step title="Get an API key">
        Sign up at [comfy.org](https://comfy.org) and generate an API key from your account dashboard.
      </Step>
      <Step title="Set the API key">
        Provide your key through any of these methods:

        ```bash
        # Onboarding flag
        openclaw onboard --comfy-api-key "your-key"

        # Environment variable (preferred for daemons)
        export COMFY_API_KEY="your-key"

        # Alternative environment variable
        export COMFY_CLOUD_API_KEY="your-key"

        # Or inline in config
        openclaw config set plugins.entries.comfy.config.apiKey "your-key"
        ```
      </Step>
      <Step title="Prepare your workflow JSON">
        Export or create a ComfyUI workflow JSON file. Note the node IDs for the prompt input node and the output node.
      </Step>
      <Step title="Configure the provider">
        Set `mode: "cloud"` and point at your workflow file:

        ```json5
        {
          plugins: {
            entries: {
              comfy: {
                config: {
                  mode: "cloud",
                  image: {
                    workflowPath: "./workflows/flux-api.json",
                    promptNodeId: "6",
                    outputNodeId: "9",
                  },
                },
              },
            },
          },
        }
        ```

        <Tip>
        Cloud mode defaults `baseUrl` to `https://cloud.comfy.org`. Set `baseUrl` only for a custom cloud endpoint.
        </Tip>
      </Step>
      <Step title="Set the default model">
        ```json5
        {
          agents: {
            defaults: {
              mediaModels: {
                image: {
                  primary: "comfy/workflow",
                },
              },
            },
          },
        }
        ```
      </Step>
      <Step title="Verify">
        ```bash
        openclaw models list --provider comfy
        ```
      </Step>
    </Steps>

  </Tab>
</Tabs>

## Configuration

Comfy supports shared top-level connection settings plus per-capability workflow sections (`image`, `video`, `music`):

```json5
{
  plugins: {
    entries: {
      comfy: {
        config: {
          mode: "local",
          baseUrl: "http://127.0.0.1:8188",
          image: {
            workflowPath: "./workflows/flux-api.json",
            promptNodeId: "6",
            outputNodeId: "9",
          },
          video: {
            workflowPath: "./workflows/video-api.json",
            promptNodeId: "12",
            outputNodeId: "21",
          },
          music: {
            workflowPath: "./workflows/music-api.json",
            promptNodeId: "3",
            outputNodeId: "18",
          },
        },
      },
    },
  },
}
```

### Shared keys

| Key                   | Type                   | Description                                                                           |
| --------------------- | ---------------------- | ------------------------------------------------------------------------------------- |
| `mode`                | `"local"` or `"cloud"` | Connection mode. Defaults to `"local"`.                                               |
| `baseUrl`             | string                 | Defaults to `http://127.0.0.1:8188` for local or `https://cloud.comfy.org` for cloud. |
| `apiKey`              | string or SecretRef    | Optional cloud key, alternative to `COMFY_API_KEY` / `COMFY_CLOUD_API_KEY` env vars.  |
| `allowPrivateNetwork` | boolean                | Allow a private/LAN `baseUrl` in cloud mode or a local private-DNS FQDN.              |
| `headers`             | object                 | Extra request headers; each value accepts a string or SecretRef.                      |

Use `headers.Authorization` for a ComfyUI instance behind HTTP authentication, with
a [secret reference](/gateway/config-secrets-env#secrets) for the credential.

<Note>
In `local` mode, loopback and private IP addresses and single-label names such as `http://comfyui:8188` work without `allowPrivateNetwork`. A private-DNS name such as `https://comfy.local.example.com` needs `allowPrivateNetwork: true`.
</Note>

### Per-capability keys

These keys apply inside the `image`, `video`, or `music` sections:

| Key                          | Required | Default  | Description                                                                                                                                     |
| ---------------------------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow` or `workflowPath` | Yes      | --       | Inline workflow JSON, or path to the ComfyUI workflow JSON file.                                                                                |
| `promptNodeId`               | Yes      | --       | Node ID that receives the text prompt.                                                                                                          |
| `promptInputName`            | No       | `"text"` | Input name on the prompt node.                                                                                                                  |
| `seedNodeId`                 | No       | --       | Node ID whose input receives a fresh random seed on every submission. Omit to reuse whatever seed is baked into the workflow file on every run. |
| `seedInputName`              | No       | `"seed"` | Input name on the seed node.                                                                                                                    |
| `outputNodeId`               | No       | --       | Node ID to read output from. If omitted, all matching output nodes are used.                                                                    |
| `pollIntervalMs`             | No       | `1500`   | Polling interval in milliseconds for job completion.                                                                                            |
| `timeoutMs`                  | No       | `300000` | Timeout in milliseconds for the workflow run.                                                                                                   |

The timeout covers the whole run, including uploads and downloads. When it expires, OpenClaw stops
waiting, but ComfyUI may still finish the job.

The `image` and `video` sections also support a reference-image input node:

| Key                   | Required                             | Default   | Description                                         |
| --------------------- | ------------------------------------ | --------- | --------------------------------------------------- |
| `inputImageNodeId`    | Yes (when passing a reference image) | --        | Node ID that receives the uploaded reference image. |
| `inputImageInputName` | No                                   | `"image"` | Input name on the image node.                       |

## Workflow details

<AccordionGroup>
  <Accordion title="Image editing">
    To edit an uploaded reference image, add `inputImageNodeId` to your image config:

    ```json5
    {
      plugins: {
        entries: {
          comfy: {
            config: {
              image: {
                workflowPath: "./workflows/edit-api.json",
                promptNodeId: "6",
                inputImageNodeId: "7",
                inputImageInputName: "image",
                outputNodeId: "9",
              },
            },
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Video workflows">
    Set the default video model to `comfy/workflow`:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            video: {
              primary: "comfy/workflow",
            },
          },
        },
      },
    }
    ```

    Your workflow decides how the reference image is used. OpenClaw sends it to `inputImageNodeId`
    even when the request labels it `first_frame` or `last_frame`, so check that the workflow puts it
    where you want it.

    OpenClaw does not pass input videos into Comfy workflows.

  </Accordion>

  <Accordion title="Music workflows">
    Point the `music` config section at your audio workflow JSON and output node, then use the shared `music_generate` tool:

    ```text
    /tool music_generate prompt="Warm ambient synth loop with soft tape texture"
    ```

  </Accordion>

  <Accordion title="Top-level image config">
    Older configs with `workflowPath`, `promptNodeId`, and `outputNodeId` directly under `config` still work as the image workflow. Use the nested `image`, `video`, and `music` sections for new setups.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Image Generation" href="/tools/image-generation" icon="image">
    Image generation tool configuration and usage.
  </Card>
  <Card title="Video Generation" href="/tools/video-generation" icon="video">
    Video generation tool configuration and usage.
  </Card>
  <Card title="Music Generation" href="/tools/music-generation" icon="music">
    Music and audio generation tool setup.
  </Card>
  <Card title="Provider Directory" href="/providers/index" icon="layers">
    Overview of all providers and model refs.
  </Card>
  <Card title="Configuration reference" href="/gateway/config-agents#agent-defaults" icon="gear">
    Full config reference including agent defaults.
  </Card>
</CardGroup>
