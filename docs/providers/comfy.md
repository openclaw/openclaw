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

After authorization, ask your agent to discover Comfy templates or generate media
through the MCP tools. Comfy requires an active Cloud subscription for generation.
Its [MCP setup guide](https://docs.comfy.org/agent-tools/mcp) also documents an
optional OpenClaw skill.

MCP credentials belong to the `https://cloud.comfy.org/mcp` resource. This
connection does not configure `comfy/workflow` or supply the workflow plugin's
`apiKey`. Keep native cloud workflow API-key setup separate, as described below.
To clear the stored MCP credentials while keeping the server definition, run
`openclaw mcp logout comfy`.

## Workflow plugin

Install the official `comfy` plugin for workflow-driven ComfyUI runs:

```bash
openclaw plugins install @openclaw/comfy-provider
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

The plugin is entirely workflow-driven: OpenClaw does not map generic `size`,
`aspectRatio`, `resolution`, `durationSeconds`, or TTS-style controls onto
your graph.

| Property     | Detail                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------ |
| Provider     | `comfy`                                                                                    |
| Model        | `comfy/workflow`                                                                           |
| Shared tools | `image_generate`, `video_generate`, `music_generate`                                       |
| Auth         | Optional `headers` for local HTTP auth; `COMFY_API_KEY` or `COMFY_CLOUD_API_KEY` for cloud |
| API          | ComfyUI `/prompt` / `/history` / `/view`; Comfy Cloud `/api/*`                             |

## What it supports

- Image generation and editing from a workflow JSON (edits accept up to ten ordered reference images)
- Named image models: separate workflow graphs per model ID under one connection
- Video generation from a workflow JSON, text-to-video or image-to-video (1 reference image)
- Music/audio generation through the shared `music_generate` tool, with an optional 1 reference image
- Output download from a configured node, or from all matching output nodes when none is configured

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

Use `headers.Authorization` for a ComfyUI instance behind HTTP authentication.
Prefer a [secret reference](/gateway/config-secrets-env#secrets) for credentials.
Headers apply to uploads, workflow submissions, polling, and downloads in both
modes. They override default headers case-insensitively, except `Content-Type`
on image uploads: the runtime sets the multipart boundary. An unavailable
header SecretRef fails before any request is sent. Reflected header values are
redacted from response errors.

<Note>
In `local` mode, loopback/private IP literals and single-label service names such as `http://comfyui:8188` work without `allowPrivateNetwork`. Public-looking private-DNS FQDNs such as `https://comfy.local.example.com` require `allowPrivateNetwork: true`. Private-origin trust stays scoped to the configured scheme, hostname, and port; local redirects cannot leave the configured hostname, while cloud redirects to public CDNs are checked with the default SSRF policy.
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

An explicit request timeout takes precedence over this configured default. One
timeout budget covers reference uploads, submission, polling, history, and all
output downloads, including response bodies. Timing out stops waiting locally;
it does not cancel a job already submitted to ComfyUI.

The `image` section supports reference-image input nodes. The `video` section supports a single
reference image through `inputImageNodeId` / `inputImageInputName`:

| Key                   | Required                             | Default   | Description                                         |
| --------------------- | ------------------------------------ | --------- | --------------------------------------------------- |
| `inputImageNodeId`    | Yes (when passing a reference image) | --        | Node ID that receives the uploaded reference image. |
| `inputImageInputName` | No                                   | `"image"` | Input name on the image node.                       |

### Image reference slots

The `image` section supports two ways of placing uploaded reference images into the graph:

| Key                    | Required                  | Default   | Description                                                                              |
| ---------------------- | ------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| `inputImageNodeId`     | Yes (single-slot form)    | --        | Node ID that receives the uploaded reference image (legacy single-slot form).            |
| `inputImageNodeIds`    | Yes (multiple references) | --        | Ordered array of 1-10 LoadImage node IDs; reference `N` is assigned to slot `N`.         |
| `inputImageBindings`   | No                        | --        | Array of 1-10 explicit `{nodeId, inputName?, targetNodeId?, targetInputName}` bindings.  |
| `inputImageUploadType` | No                        | `"input"` | `"input"` uploads to the persistent input folder; `"temp"` uploads to temporary storage. |

Positional slots (`inputImageNodeId` / `inputImageNodeIds`) write the uploaded file name into the
`inputImageInputName` input (default `"image"`) of each configured node. When fewer images are
supplied than configured positional slots, the remaining LoadImage slots reuse the last uploaded
reference so every downstream node keeps its required input. Duplicate slot IDs are rejected before
any upload.

Explicit bindings (`inputImageBindings`) wire each uploaded image from a source LoadImage node into
a specific consumer input, for graphs whose image inputs are not named `image` or live on nodes
other than the prompt node. A supplied reference replaces the configured edge for that target
input; targets of unsupplied bindings keep the graph's original value. Binding source and target
pairs must be distinct.

A single-reference request that uses the legacy `inputImageNodeId` inserts the uploaded name into
the node's input before submission even when the workflow does not already contain that key, so
pre-existing one-reference configs keep working unchanged.

### Upload modes

- `input` (default): files are uploaded to the ComfyUI input folder under the reference file's
  basename. When a request carries more than one reference, each upload uses a unique
  `<basename>-<suffix>` name so distinct files with the same basename do not overwrite each other;
  the server-returned name is written into the graph. Single-reference uploads keep the plain
  basename.
- `temp`: files are uploaded with unique opaque names under temporary storage and written into the
  graph with the ComfyUI `[temp]` annotation, for servers where reference files should not persist.

In cloud mode, the `subfolder` returned by the upload endpoint is organizational metadata, not a
storage path, so graph references use the bare file name. In local mode, a returned subfolder is a
real storage path and is included in the graph reference (`subfolder/name`).

### Per-model workflows

A `models` map selects a different workflow graph per model ID on the same connection:

```json5
{
  plugins: {
    entries: {
      comfy: {
        config: {
          mode: "local",
          baseUrl: "http://127.0.0.1:8188",
          image: {
            generate: {
              workflowPath: "./workflows/t2i-api.json",
              promptNodeId: "6",
              outputNodeId: "9",
            },
            edit: {
              workflowPath: "./workflows/edit-api.json",
              promptNodeId: "16",
              inputImageNodeIds: ["20", "21"],
              outputNodeId: "99",
            },
          },
          models: {
            "portrait-model": {
              workflowPath: "./workflows/portrait-api.json",
              promptNodeId: "104",
              inputImageNodeIds: ["30"],
              outputNodeId: "9",
              generate: { timeoutMs: 180000 },
              edit: { timeoutMs: 300000 },
            },
          },
        },
      },
    },
  },
}
```

Request `comfy/portrait-model` to run that model's graph instead of the default `comfy/workflow`
graph. Each model entry carries its own graph and node mapping; the `generate` and `edit`
sub-entries override individual settings (commonly `timeoutMs`) for that operation. A reference
request for a model that has neither an `edit` sub-entry nor an entry-level graph with reference
slots fails before upload. Connection and timing settings (`mode`, `baseUrl`, `headers`, `apiKey`,
`allowPrivateNetwork`, `pollIntervalMs`, `timeoutMs`, `inputImageUploadType`) inherit from the
shared and capability sections unless overridden.

### Configuration precedence

Settings resolve from the most general to the most specific layer; the innermost defined value wins
for each key:

1. Shared top-level keys (`mode`, `baseUrl`, `headers`, `apiKey`, ...)
2. Capability section (`image`, `video`, or `music`)
3. Operation sub-entry (`image.generate` / `image.edit`) — image only
4. Per-model entry (`models["<id>"]`) — image only
5. Per-model operation sub-entry (`models["<id>"].generate` / `.edit`) — image only

Graph source keys (`workflow` / `workflowPath`) are replaced atomically with their mapping keys
(`promptNodeId`, `promptInputName`, `seedNodeId`, `seedInputName`, `outputNodeId`, and the
reference-slot keys) when a layer introduces its own graph. A layer that does not define a graph
source inherits the parent graph source and its mapping, with individual mapping keys overridable.
Per-model entries never inherit another model's or the default model's graph: a named model must
define its own graph at the entry level or in an operation sub-entry.

### Model discovery

`openclaw infer image providers` lists `comfy/workflow` plus every configured named model, with
per-model edit reference limits derived from each model's configured slots. The media generation
tools' provider list additionally reports each model's available modes (`generate`, `edit`), so an
operator can tell which configured models accept reference images.

`apiKey` accepts either a literal string or a [secret reference](/gateway/config-secrets-env#secrets) object.

## Workflow details

<AccordionGroup>
  <Accordion title="Image workflows">
    Set the default image model to `comfy/workflow`:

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

    **Reference-image editing example:**

    To enable image editing with an uploaded reference image, add `inputImageNodeId` to your image config:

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

    Run an edit from the CLI. Each `--file` is an ordered reference; the first fills the first
    configured slot, the second the next, and so on:

    ```bash
    openclaw infer image edit \
      --model comfy/workflow \
      --prompt "restyle this scene with warm lighting" \
      --file ./references/photo.png \
      --file ./references/detail.png
    ```

    For multi-slot graphs, configure `inputImageNodeIds` (or `inputImageBindings`) so each
    reference lands on the intended node. For a specific named model, use its model ID instead of
    `comfy/workflow`:

    ```bash
    openclaw infer image edit \
      --model comfy/portrait-model \
      --prompt "make this a portrait" \
      --file ./references/photo.png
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

    Comfy video workflows support text-to-video and image-to-video through the configured graph.

    <Note>
    OpenClaw does not pass input videos into Comfy workflows. Only text prompts and single reference images are supported as inputs.
    </Note>

  </Accordion>

  <Accordion title="Music workflows">
    The bundled plugin registers a music-generation provider for workflow-defined audio or music outputs, surfaced through the shared `music_generate` tool. It accepts an optional reference image (up to 1):

    ```text
    /tool music_generate prompt="Warm ambient synth loop with soft tape texture"
    ```

    Use the `music` config section to point at your audio workflow JSON and output node.

  </Accordion>

  <Accordion title="Backward compatibility">
    Existing top-level image config (without the nested `image` section) still works:

    ```json5
    {
      plugins: {
        entries: {
          comfy: {
            config: {
              workflowPath: "./workflows/flux-api.json",
              promptNodeId: "6",
              outputNodeId: "9",
            },
          },
        },
      },
    }
    ```

    OpenClaw treats that legacy shape as the image workflow config. You do not need to migrate immediately, but the nested `image` / `video` / `music` sections are recommended for new setups. If you only use image generation, the legacy flat config and the new nested `image` section are functionally equivalent.

  </Accordion>

  <Accordion title="Live tests">
    Opt-in live coverage exists for the bundled plugin:

    ```bash
    OPENCLAW_LIVE_TEST=1 COMFY_LIVE_TEST=1 pnpm test:live -- extensions/comfy/comfy.live.test.ts
    ```

    The live test skips individual image, video, or music cases unless the matching Comfy workflow section is configured.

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
