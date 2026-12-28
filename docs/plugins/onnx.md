---
summary: "Run typed decisions locally with verified ONNX classifiers"
title: "Local ONNX decision models"
read_when:
  - You want a local decision model without a hosted API
  - You are installing or checking ONNX model artifacts
---

# Local ONNX decision models

The installable **ONNX** plugin runs classifiers on the Gateway host's CPU. It
does not send state or questions to a remote service. Download classifiers with the command below.

See [Decision models](/concepts/decision-models) for the model role, rubric
examples, and provider-neutral plugin API.

## Local embeddings

Turn on **Settings → Labs → Local embeddings** to prepare a model for comparing text by meaning. OpenClaw installs or enables ONNX and downloads [hs-embed-1](https://huggingface.co/hindsight-ai/hs-embed-1/tree/241c31fa81801ed1fedc5370a008b89d8ccba025) on the computer running OpenClaw. The model and tokenizer need about 187 MB in addition to the plugin.

**Model ready** means the model passed a local check with sample text. This preview reads no conversations and leaves search, Knowledge and memory unchanged. The check runs in a separate process that exits as soon as it finishes. It briefly uses extra memory alongside any decision models you have loaded. Turning the switch off stops preparation when the change takes effect. Downloaded files stay available for reuse. The plugin stays available for decision models.

If automatic reload is off, changing the switch in Labs restarts the Gateway. Wait for OpenClaw to reconnect. If you change the setting from the command line, select **Apply changes** or restart the Gateway.

If ONNX is missing or disabled, install or enable it in **Plugins**. If an older ONNX plugin only supports classifiers, stop the Gateway, run `openclaw plugins update onnx` for a managed install, then start the Gateway again. For a linked plugin, update its source instead. Once the matching plugin is active, retry **Local embeddings** in Labs.

If preparation fails, check disk space, access to Hugging Face and the [ONNX requirements](#setup). Turn the switch off and on again to retry.

If OpenClaw cannot access the model, ask the administrator to check that the account running OpenClaw can read the saved files and write to `~/.openclaw/models/onnx/hs-embed-1` or the configured model directory. Once access is restored, turn **Local embeddings** off and on again.

If the saved model fails its check, turn off **Local embeddings**. Move the `hs-embed-1` folder out of `~/.openclaw/models/onnx/` on the computer running OpenClaw. If you changed the state directory or `modelDir`, use your ONNX model directory instead. Keep the old folder for inspection. Turn the switch back on to download and check a fresh copy.

<a id="current-development-checkout" />
<a id="packaged-installation" />

## Setup

Install the plugin, then download and test a model:

```sh
openclaw plugins install @openclaw/onnx
openclaw onnx models
openclaw onnx download gliclass-edge-v3.0
openclaw onnx probe gliclass-edge-v3.0
```

Inference needs the optional `onnxruntime-node` package. If ONNX can’t start,
check that the computer running OpenClaw is on the [supported platforms list](https://onnxruntime.ai/docs/get-started/with-javascript/node.html).
On a supported computer, reinstall the ONNX plugin with optional dependencies enabled,
then turn **Local embeddings** off and on again.

### Configuration

Select the role globally or for one agent:

```json5
{
  agents: {
    defaults: { decisionModel: "onnx/gliclass-edge-v3.0" },
  },
  plugins: {
    entries: {
      onnx: {
        enabled: true,
        config: { threads: 2, maxLoadedModels: 2 },
      },
    },
  },
}
```

| Key               | Type    | Default                  | Purpose                                      |
| ----------------- | ------- | ------------------------ | -------------------------------------------- |
| `modelDir`        | string  | `<stateDir>/models/onnx` | Directory for model files, grouped by model. |
| `threads`         | integer | `2`                      | CPU threads for inference, from 1 to 8.      |
| `maxLoadedModels` | integer | `2`                      | Decision models kept in memory, from 1 to 5. |

The `download`, `verify`, and `probe` commands also accept `--model-dir <path>`.

Downloads use fixed repository revisions, sizes, and SHA256 hashes. A mismatched
existing file is refused, not overwritten. Run `openclaw onnx verify <model>` to
check an installation.

## Models

| Model ID                        | Source                                         | Preparation  |
| ------------------------------- | ---------------------------------------------- | ------------ |
| `deberta-v3-base-zeroshot-v2.0` | Moritz Laurer's official ONNX export           | `download`   |
| `gliclass-base-v3.0`            | Knowledgator model, cnmoro ONNX conversion     | `download`   |
| `gliclass-edge-v3.0`            | Knowledgator model, cnmoro ONNX conversion     | `download`   |
| `gliclass-instruct-base-v1.0`   | Knowledgator model                             | Local export |
| `gliclass-instruct-edge-v1.0`   | Knowledgator model                             | Local export |
| `gliner2.5-base-v1`             | Fastino model, nicolasembleton ONNX conversion | `download`   |
| `gliner2.5-small-v1`            | Fastino model, nicolasembleton ONNX conversion | `download`   |

The downloadable models use FP32 graphs. For licenses and conversion sources, see
[GLiClass](https://github.com/Knowledgator/GLiClass),
[GLiNER2](https://github.com/fastino-ai/GLiNER2), and
[DeBERTa](https://huggingface.co/MoritzLaurer/deberta-v3-base-zeroshot-v2.0).

For Instruct models, run the installed plugin's `dist/scripts/export-gliclass-instruct.mjs`
helper with Node.js. When upgrading an existing export script, replace
`python export-gliclass-instruct.py` with `node export-gliclass-instruct.mjs` and keep
the same arguments. Supply the exact local checkpoint revision printed by `openclaw onnx models`:

```sh
node export-gliclass-instruct.mjs --model edge \
  --source /path/to/checkpoint \
  --output /path/to/models/gliclass-instruct-edge-v1.0
openclaw onnx verify gliclass-instruct-edge-v1.0 --model-dir /path/to/models
```

The helper verifies the checkpoint and four tokenizer/config files. It reconstructs
the pinned FP32 graph locally and writes the graph, tokenizer, and `model.json` to
a new directory. If publication stops before `model.json` appears, rerun with a fresh
output directory. OpenClaw checks a local export against its own manifest.
Few-shot example sections are not supported by this export.

## Question semantics

These models classify text against a rubric. JSON state and rubric entries are
converted to text. Use descriptive criteria rather than opaque IDs.

No API key is required. Text and JSON batches support Boolean, Choice, and Score.
Image, Sort, Tags, and explicit reasoning modes other than `auto` are unsupported.

- **Choice:** the label with the highest probability wins.
- **Score:** classifies the ordered criterion levels, then returns their expected zero-based index.
- **Boolean:** needs meaningful descriptions in both `criteria.true` and `criteria.false`.
  Bare Boolean questions are unsupported.

Probabilities are model estimates, not calibrated guarantees. Validate the rubric
on representative examples before relying on its decisions.

A batch can hold up to 32 questions, 64 labels per question, and 1 MiB of compiled
input. Each encoded input, including its rubric, must fit 512 tokens. Oversized
input is rejected, not truncated. Do not use the model's reserved label, separator,
or example markers. For GLiNER2.5, also avoid parentheses in rubrics; they are fine
in ordinary state text.

<a id="lifecycle-and-runtime" />

## Loading and deadlines

Up to `maxLoadedModels` selected models load at startup. When the limit is reached,
loading another model removes the least recently used one. If agents use several
models, raise `maxLoadedModels` when memory permits.

A decision has at most 30 seconds, and consumers can request less. Loading a large
model for the first time can exceed that on slow machines; select a smaller model
if it does. GPU and WASM execution are not supported.

## Related

- [Decision models](/concepts/decision-models)
- [Decision model API](/plugins/sdk-overview/capabilities#prepared-decision-execution-contract-version-2)
