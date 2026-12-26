---
summary: "Use hosted Jev or a local System One server for typed decisions"
title: "TypeSafe AI"
read_when:
  - Configuring a typed decision model
  - Using TypeSafe with the decision evaluation tool
  - Running Kev locally through the System One API
---

# TypeSafe AI

The official external `typesafe` plugin connects OpenClaw's optional decision
model role to TypeSafe AI's hosted Jev models, or to a System One server you run,
such as [Kev](https://github.com/jaredpalmer/kev). Its models appear in the separate
**Decision** picker, never in the conversational model picker.

Installing or enabling the plugin does not select a decision model. See
[Decision models](/concepts/decision-models) for the model role, other backends,
and rubric examples.

## Install

```sh
openclaw plugins install @openclaw/typesafe
```

To install from ClawHub instead, use `clawhub:@openclaw/typesafe`.

## Enable and configure

For hosted Jev, create a protected credential in Settings → Secrets, then reference it from the
plugin configuration. Merge this example into your existing configuration, and keep
any other entries in `plugins.allow`.

```json5
{
  plugins: {
    allow: ["typesafe"],
    entries: {
      typesafe: {
        enabled: true,
        config: {
          apiKey: { source: "store", provider: "default", id: "TYPESAFE_API_KEY" },
        },
      },
    },
  },
  agents: {
    ownership: "explicit",
    defaults: { decisionModel: "typesafe/jev-latest" },
    entries: {
      research: { decisionModel: "typesafe/jev-1.13.0" },
    },
  },
}
```

| Model ID               | Picker name | Points to                                                  |
| ---------------------- | ----------- | ---------------------------------------------------------- |
| `typesafe/jev-latest`  | Jev         | Moving alias. `jev-1.13.0` as of October 16, 2026.         |
| `typesafe/jev-preview` | Jev Preview | Moving alias. `jev-1.14.0` as of October 16, 2026.         |
| `typesafe/jev-1.13.0`  | Jev 1.13.0  | Pinned. Use it when your thresholds depend on one version. |

An unset agent override inherits `agents.defaults.decisionModel`. An empty override
turns decisions off for that agent. With no global selection, decisions are off.

If the credential is missing or unavailable, decisions are unavailable. After changing a
credential, use the normal [secret refresh flow](/gateway/secrets).

<Warning>
Selecting a decision model lets enabled features and tools send their evidence to the
configured endpoint. Hosted Jev requests incur TypeSafe's normal usage charges.
</Warning>

### Hosted model facts

[TypeSafe's published values](https://docs.typesafe.ai/models) for `jev-1.13.0`, checked October 16, 2026:

| Fact                 | Published value                                    |
| -------------------- | -------------------------------------------------- |
| Input price          | $0.042 per million tokens                          |
| Output price         | Free                                               |
| Per-request context  | 64,000 tokens: state plus all questions            |
| Per-question context | 32,000 tokens: state plus each individual question |

OpenClaw's cost estimate for this version uses these prices. Your TypeSafe bill is authoritative.
The moving aliases, custom endpoints, and local Kev have no price estimate.

TypeSafe also has an opt-in `TypeSafe-Danger-Zone-Long-Context: true` request header that raises both
context limits to 262k tokens at the same token rate. It is slower and less accurate. Set it through
the provider or model headers, or `request.headers`.

## Local System One server

### Run Kev

[Kev](https://github.com/jaredpalmer/kev) is an Apache-2.0 family of decision
models that serves the System One API from a Python process. It supports Apple
Silicon and CUDA. Kev-0.6B uses less memory. Kev-8B uses more memory and time for
better decisions.

This example runs Kev-4B on a Mac. It needs Python 3.12+ and
[uv](https://docs.astral.sh/uv/). The first start also downloads the base model weights:

```sh
git clone https://github.com/jaredpalmer/kev.git
cd kev
git checkout 5f78968927069eaacc3b2bdb688586989b3933ac
uv sync --frozen --extra serve
uv run python - <<'PY'
from huggingface_hub import snapshot_download

snapshot_download(
    "jaredpalmer/kev-4b",
    revision="c4bfa11b0dc07691884f2d97f1c4c4c05c92e416",
    local_dir="models/kev-4b-qwen3",
)
PY
KEV_DTYPE=bf16 uv run --extra serve python -m kev.serve \
  --run models/kev-4b-qwen3 --port 8009
```

In a second terminal, check which checkpoint the server loaded:

```sh
curl --fail http://127.0.0.1:8009/v1/models
```

See Kev's [serving instructions](https://github.com/jaredpalmer/kev#quick-start)
for other checkpoints and hardware requirements.

### Connect OpenClaw

Start your System One server, then set `baseUrl` to its loopback
origin and select `typesafe/kev-latest`:

```json5
{
  plugins: {
    allow: ["typesafe"],
    entries: {
      typesafe: {
        enabled: true,
        config: { baseUrl: "http://127.0.0.1:8009" },
      },
    },
  },
  agents: {
    defaults: { decisionModel: "typesafe/kev-latest" },
  },
}
```

- Omit `apiKey`. It is never sent to the local server.
- The endpoint applies to every request from this plugin, even when the selected model is named Jev.
- `kev-latest` requires a configured endpoint and is never sent to hosted TypeSafe.
- `baseUrl` accepts HTTP or HTTPS on `localhost`, `127.0.0.1`, or `[::1]`, with an optional port. Leave out `/v1`, credentials, query, and fragment. For another host, use the [custom endpoint](#custom-endpoint-and-provider-request-settings) settings.
- Kev runs one checkpoint per server process. The model ID in OpenClaw does not load or switch weights.
- OpenClaw does not download weights or start the server. If the server is down, decisions are unavailable; OpenClaw does not switch to hosted Jev.

Kev answers one request at a time, so batch independent questions about the same state in one call.
OpenClaw allows four concurrent decision requests per provider and returns `overloaded` beyond that.
Canceling a request does not stop inference that Kev already started.

## Custom endpoint and provider request settings

To use a self-hosted System One server or an HTTPS reverse proxy on another host, configure
`models.providers.typesafe`:

```json5
{
  plugins: {
    allow: ["typesafe"],
    entries: { typesafe: { enabled: true } },
  },
  models: {
    providers: {
      typesafe: {
        baseUrl: "https://decision.example.com/v1",
        // Optional: omit when this server does not require authentication.
        apiKey: { source: "store", provider: "default", id: "SYSTEM_ONE_TOKEN" },
        models: [],
      },
    },
  },
  agents: {
    defaults: { decisionModel: "typesafe/kev-latest" },
  },
}
```

The provider `baseUrl` is the API root. OpenClaw appends `/systemone`, and adds `/v1` when you give only
an origin. Do not include URL credentials, a query, or a fragment. Redirects are rejected.

| Key under `models.providers.typesafe`   | Effect                                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                                | Credential for this endpoint. Omit it when the server needs none.                                                                   |
| `headers`, `authHeader`, `request.auth` | Custom headers and authentication. Empty or unavailable credentials fail the request.                                               |
| `request.proxy`, `request.tls`          | Proxy, private CA, and client TLS settings. Certificate verification cannot be turned off.                                          |
| `request.allowPrivateNetwork`           | Unset: the configured origin may be a LAN or tailnet address. `false`: blocks that. `true`: also allows other private destinations. |
| `timeoutSeconds`                        | Request timeout, within the 30-second decision limit.                                                                               |

See [custom provider network policy](/concepts/model-providers/custom-providers#local-proxies-lm-studio-vllm-litellm-etc)
for the private-network rules.

<Warning>
Evaluation state, questions, and rubrics are user content, and they leave the Gateway host when the
endpoint is remote. Configure only a server you trust with that content. Use HTTPS outside loopback.
</Warning>

When `models.providers.typesafe` exists, it replaces the plugin's own route: `plugins.entries.typesafe.config.apiKey`
is not used, and a missing secret makes decisions unavailable instead of falling back to hosted TypeSafe.

Set `decisionModel` to the model ID your server expects. OpenClaw sends the part after `typesafe/` unchanged, so
a router may reject `kev-latest` if it has no route with that name. Keep `models: []`; it does not add chat models.

## Decision contract

Plugins call the provider-neutral
[decision runtime](/plugins/sdk-overview/capabilities#decision-models-contract-version-1).
Its question types map to TypeSafe like this:

| OpenClaw | TypeSafe | Result                                                       |
| -------- | -------- | ------------------------------------------------------------ |
| Choice   | Choice   | Reported label and probability estimates                     |
| Score    | Score    | Reported fractional zero-based rubric position and estimates |
| Boolean  | Noul     | Probability of true, preserved from 0 to 1                   |

Choice supports 2–255 alternatives. Score supports 2–10 rubric levels.
Unsupported input is rejected before it is sent.

Reported probabilities can be rounded, so they may not add up to exactly one. They are
not an accuracy guarantee or permission to act.

A decision can take at most 30 seconds, and a shorter caller or plugin timeout still applies.
Failed requests are not retried.

## Experimental image decisions

Hosted Jev accepts one PNG or JPEG image, with optional text. Local Kev, custom
endpoints, and other model IDs are text-only.

Pass this shape to `decision_evaluate`, replacing the placeholder
with the base64 bytes of a real PNG:

```json
{
  "contractVersion": 2,
  "state": {
    "type": "image",
    "dataUri": "data:image/png;base64,<PNG_BYTES>",
    "text": "Inspect the delivery area."
  },
  "questions": {
    "package": { "type": "boolean", "instructions": "Is a package visible?" }
  }
}
```

- The decoded image can be up to **4 MiB**, and TypeSafe requires **280–1568 pixels on each side**.
- Images must be still. WebP, remote image URLs, and images inside instructions or criteria are not supported.
- TypeSafe rejects invalid images; it does not resize them.

This is an experimental TypeSafe API and may change. See the
[TypeSafe image documentation](https://docs.typesafe.ai/images) before use.
Only send images you are authorized to share with the hosted service.

## Agent evaluation tool

Agents with a decision model get the `decision_evaluate` tool automatically, subject to normal
[tool policy](/tools). It always uses the agent's `decisionModel`; a call cannot choose another
model. See the [tool contract](/concepts/decision-models#agent-evaluation-tool) for its request
and results.

The plugin's `timeoutMs` setting defaults to 30,000 ms.

| Result              | Cause                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `unsupported-input` | HTTP 400, 413, or a [422 validation response](https://docs.typesafe.ai/api#errors). Correct the question or state. |
| Unavailable         | Credential, rate-limit, or network failure. Fix the credential or try again later.                                 |
| `overloaded`        | Four decision requests are already running for this provider.                                                      |

<a id="existing-external-installation" />

## Replace a prototype installation

The official package uses the same `typesafe` plugin ID as earlier development checkouts. Keep your
`plugins.entries.typesafe` settings, credential, and `decisionModel` selections. Use
[plugin management](/plugins/manage-plugins) to replace the old installation, and remove its path
from `plugins.load.paths` if it would override the installed package.

## Related

- [Decision models](/concepts/decision-models)
- [Secrets management](/gateway/secrets)
- [Manage plugins](/plugins/manage-plugins)
