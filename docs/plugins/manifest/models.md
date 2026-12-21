---
summary: "Manifest model catalog, shorthand family, id normalization, and pricing fields"
read_when:
  - You own a provider plugin and must declare its models
  - You need catalog rows, aliases, or suppressions read before runtime loads
  - You are mapping provider models to a published pricing source
title: "Manifest model fields"
sidebarTitle: "Model fields"
---

Manifest fields that describe the models a provider plugin exposes: which shorthand ids it claims, the catalog rows core can read before runtime loads, model-id cleanup, and hosted pricing policy. Part of the [Plugin manifest](/plugins/manifest) reference; the [top-level field reference](/plugins/manifest#top-level-field-reference) lists every field.

## modelSupport reference

Use `modelSupport` when OpenClaw should infer your provider plugin from shorthand model ids like `gpt-6-astra` or `claude-sonnet-4.6` before plugin runtime loads.

```json
{
  "modelSupport": {
    "modelPrefixes": ["gpt-", "o1", "o3", "o4"],
    "modelPatterns": ["^computer-use-preview"]
  }
}
```

| Field           | Type       | What it means                                                                                                                                     |
| --------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelPrefixes` | `string[]` | Prefixes matched with `startsWith` against shorthand model ids.                                                                                   |
| `modelPatterns` | `string[]` | Regex sources matched after profile suffix removal. Invalid patterns and patterns with nested repetition, such as `(a+)+$`, are silently skipped. |

Precedence:

1. Explicit `provider/model` refs use the owning `providers` metadata.
2. `modelPatterns` beat `modelPrefixes`.
3. If one non-bundled and one bundled plugin both match, the non-bundled plugin wins.
4. Remaining ambiguity is ignored until the user or config specifies a provider.

## modelCatalog reference

Use `modelCatalog` for provider model metadata that OpenClaw should read before loading plugin runtime: catalog rows, aliases, suppressions, and discovery mode.

```json
{
  "providers": ["openai"],
  "modelCatalog": {
    "modelsDev": {
      "openai": "openai"
    },
    "providers": {
      "openai": {
        "baseUrl": "https://api.openai.com/v1",
        "api": "openai-responses",
        "models": [
          {
            "id": "gpt-5.4",
            "name": "GPT-5.4",
            "input": ["text", "image"],
            "reasoning": true,
            "contextWindow": 256000,
            "maxTokens": 128000,
            "cost": {
              "input": 1.25,
              "output": 10,
              "cacheRead": 0.125
            },
            "status": "available",
            "tags": ["default"]
          }
        ]
      }
    },
    "aliases": {
      "azure-openai-responses": {
        "provider": "openai",
        "api": "azure-openai-responses"
      }
    },
    "suppressions": [
      {
        "provider": "azure-openai-responses",
        "model": "gpt-5.3-codex-spark",
        "reason": "not available on Azure OpenAI Responses"
      }
    ],
    "discovery": {
      "openai": "static"
    }
  }
}
```

| Top-level field               | Type                                                     | What it means                                                                                                                                            |
| ----------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers`                   | `Record<string, object>`                                 | Catalog rows for owned provider ids. Keys should also appear in top-level `providers`.                                                                   |
| `discovery`                   | `Record<string, "static" \| "refreshable" \| "runtime">` | Where the model list comes from. See [Discovery modes](#discovery-modes).                                                                                |
| `aliases`                     | `Record<string, object>`                                 | Provider aliases that resolve to a provider owned by the same plugin, with optional API/base URL overrides. They do not add rows to unfiltered listings. |
| `suppressions`                | `object[]`                                               | Model rows from another source that this plugin hides.                                                                                                   |
| `modelsDev`                   | `Record<string, string>`                                 | Maps an owned provider id to a models.dev provider id for metadata hydration at publication.                                                             |
| `runtimeAugment`              | `boolean`                                                | Set `true` only when provider runtime must append rows after manifest/config planning.                                                                   |
| `configuredEndpointDiscovery` | `string[]`                                               | Owned `runtime` providers that discover models from the operator-configured origin. The hook must return inventory from that origin.                     |

With `runtimeAugment`, a bundled plugin loads only when it has rows to augment, such as a configured provider, model ref, or credential. A separately installed plugin loads for augmentation whenever it is enabled.

### Discovery modes

| Mode              | Model list                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `static` or unset | The manifest rows. Use it only when they are complete enough for lists and pickers.                    |
| `runtime`         | The account listing from provider runtime. Manifest and hosted rows only describe the models it lists. |
| `refreshable`     | Same as `runtime`.                                                                                     |

The Gateway saves each accepted runtime listing, so those rows are available after a restart or plugin reload. If a later listing fails, the rows stay and the picker marks them unavailable with the reason. A provider with no listing yet shows no models and appears in `pendingProviders`. Typed references to an unlisted model still resolve and run. Explicitly configured rows and current selections stay listed.

For a plugin with `activation.onStartup: false`, generated catalog rows are used only while an owned, endpoint-eligible provider has working authentication.

Capabilities belong to the declared API and base URL, not only the model id. A custom endpoint must supply its own limits and capabilities. Do not put runtime-only data in `modelCatalog`.

### Provider fields

| Field                  | Type                     | What it means                                                                                                                                                                                           |
| ---------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models`               | `object[]`               | Required model rows. Rows without an `id` are ignored.                                                                                                                                                  |
| `baseUrl`              | `string`                 | Default base URL.                                                                                                                                                                                       |
| `api`                  | `ModelApi`               | Default API adapter.                                                                                                                                                                                    |
| `headers`              | `Record<string, string>` | Static headers.                                                                                                                                                                                         |
| `defaultUtilityModel`  | `string`                 | Small model id for short internal tasks such as titles. Used when `agents.defaults.utilityModel` is unset and this provider serves the agent's primary model.                                           |
| `defaultUtilityModels` | `Record<string, string>` | The same, per vendor, for a router whose ids are `<vendor>/<model>`, such as `{ "openai": "openai/gpt-6-luna" }`. Used only without `defaultUtilityModel` and when the current catalog lists the model. |
| `family`               | `string`                 | [Model family](#model-family) of every model here. Rows inherit it unless they declare their own.                                                                                                       |

Manifests do not author recommendations: `recommendedModels` is ignored. See the [curated recommended models list](/concepts/recommended-models).

### Model fields

| Field                       | Type                                                           | What it means                                                               |
| --------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `id`                        | `string`                                                       | Provider-local model id, without the `provider/` prefix.                    |
| `name`                      | `string`                                                       | Display name.                                                               |
| `api`, `baseUrl`, `headers` |                                                                | Per-model overrides of the provider fields.                                 |
| `input`                     | `Array<"text" \| "image" \| "video" \| "document">`            | Accepted modalities. Other values are silently dropped.                     |
| `reasoning`                 | `boolean`                                                      | Whether the model exposes reasoning behavior.                               |
| `contextWindow`             | `number`                                                       | Native provider context window.                                             |
| `contextWindows`            | `Array<{ id: string; label: string; contextWindow: number }>`  | Up to 16 selectable windows, sorted by ascending token count.               |
| `contextWindowDefault`      | `string`                                                       | Default window id; must name an entry in `contextWindows`.                  |
| `contextTokens`             | `number`                                                       | Effective runtime context cap when different from `contextWindow`.          |
| `maxTokens`                 | `number`                                                       | Maximum output tokens when known.                                           |
| `thinkingLevelMap`          | `Record<string, string \| null>`                               | Per-thinking-level model-id or param overrides.                             |
| `cost`                      | `object`                                                       | USD per million tokens, including optional `tieredPricing`.                 |
| `compat`                    | `object`                                                       | Compatibility flags matching OpenClaw model config.                         |
| `inference`                 | `object`                                                       | [Task-specific inference metadata](#task-specific-inference-metadata).      |
| `upstreamModel`             | `string`                                                       | `provider/model` ref of the same upstream model in another bundled catalog. |
| `family`                    | `string`                                                       | [Model family](#model-family); overrides the provider `family`.             |
| `mediaInput`                | `object`                                                       | Per-modality input config. `image` is the only modality.                    |
| `status`                    | `"available"` \| `"preview"` \| `"deprecated"` \| `"disabled"` | Listing status. Suppress only when the row must not appear at all.          |
| `statusReason`              | `string`                                                       | Reason shown with a non-available status.                                   |
| `replaces`                  | `string[]`                                                     | Older model ids this model supersedes.                                      |
| `replacedBy`                | `string`                                                       | Replacement model id for deprecated rows.                                   |
| `tags`                      | `string[]`                                                     | Stable tags used by pickers and filters.                                    |

`upstreamModel` is authoring metadata that keeps capability flags such as `compat.codeMode` consistent between bundled catalogs. Use it only when the names genuinely differ: matching already ignores a leading vendor namespace and casing, so `moonshotai/kimi-k3` matches `kimi-k3` and `zai-org/GLM-5.2` matches `glm-5.2`. See [Code mode](/tools/code-mode/configuration#models-shipped-by-more-than-one-provider).

### Suppression fields

A suppression applies only when your plugin owns the provider or declares it as a `modelCatalog.aliases` key that targets an owned provider.

| Field                      | Type       | What it means                                                                               |
| -------------------------- | ---------- | ------------------------------------------------------------------------------------------- |
| `provider`                 | `string`   | Provider id of the row to suppress.                                                         |
| `model`                    | `string`   | Provider-local model id to suppress.                                                        |
| `reason`                   | `string`   | Message shown when the suppressed row is requested directly.                                |
| `retirement`               | `object`   | Marks a permanent retirement and enables doctor repair. An empty object means no successor. |
| `retirement.replacedBy`    | `string`   | Documented provider-local successor model id, including any slashes.                        |
| `when.baseUrlHosts`        | `string[]` | Provider base URL hosts required for the suppression to apply.                              |
| `when.providerConfigApiIn` | `string[]` | Exact provider-config `api` values required for the suppression to apply.                   |

Declare a retirement only from affirmative provider evidence, never from a failed or empty discovery request. Scope account-route retirements with `when.baseUrlHosts` so other endpoints are untouched; malformed or empty scopes are ignored. Runtime blocks the retired route, and [`openclaw doctor --fix`](/cli/doctor) replaces or removes saved references, keeping applicable account pins. Ordinary suppression and `deprecated` status do not trigger that repair. Manifest changes apply after a Gateway restart or plugin metadata reload.

### models.dev hydration

`modelsDev` opts a provider into models.dev metadata when the hosted catalog is published. It adds no runtime network calls; see [hosted catalog updates](/concepts/models#hosted-catalog-updates).

- Hydration adds eligible model ids and fills only undefined metadata. Manifest values win, including `false`. It never supplies transport settings or prices.
- Opt in only when the provider defaults suit newly imported rows. Be careful with providers that choose a transport per model.
- Empty source ids and mappings for unowned providers are ignored.
- If models.dev is unreachable or malformed, publication fails and the last published catalog stays. If only one mapped provider is missing, its manifest rows are published with a warning.

### Publish the catalog

Maintainers generate the hosted catalog files with these options:

| Option                                                                 | Effect                                                                                                                                    |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--out <v1-file>`, `--out-v2 <v2-file>`, `--out-v3 <v3-file>`          | Output files, which must be distinct. v3 adds model `inference` declarations, including Decision-only rows.                               |
| `--pricing`                                                            | Adds prices. models.dev metadata is hydrated with or without it.                                                                          |
| `--skip-oversized-v1`                                                  | Skips v1 when it exceeds the 4 MiB client limit and still publishes v2/v3. Otherwise any output over the limit fails; above 90% it warns. |
| `--previous <v1-file>`, `--previous-v2 <file>`, `--previous-v3 <file>` | Last published files. Publication fails when a feed loses a provider or more than 5% of its rows.                                         |
| `--allow-shrink`                                                       | Accepts that loss.                                                                                                                        |

Publication also fails on unknown keys in a model's `inference`, and when every auth choice for a provider names only non-chat `onboardingScopes` but a row does not set `inference.chat: false`.

<Warning>
Files are replaced one at a time, not atomically, and there is no automatic rollback. Use a single publisher, and do not serve or deploy the files until the command succeeds. If it stops partway, use the `.catalog-pair-*` directories beside the outputs: `RECOVERY.txt` maps the files, `next.json` is the candidate, and `previous.json` is the old file when one existed. Restore or finish the set before retrying.
</Warning>

Before deploying, run `pnpm catalog:compare-released --check --candidate <next> --baseline <published>`. It fails when a current latest, extended-stable, or beta release rejects the file or keeps fewer rows than expected. `--allow-row-loss <n>` accepts an intended loss for one publish.

### Model family

`family` names who develops a model, using the provider id of that developer's own catalog: `anthropic` for Claude, `openai` for GPT, `google` for Gemini, and `moonshot` for Kimi. Every route serving the same model reports the same family, so `github-copilot/claude-opus-5.5` is `anthropic`. Values are lowercase, hyphen-separated tokens of at most 64 characters; malformed values are dropped.

- Declare the provider `family` only when one developer makes every model in the catalog. Otherwise declare it per row or leave it out.
- OpenClaw never infers a family from a model id or name.
- `family` is catalog metadata, not a `models.providers` config field. A configured model moved to another API or endpoint loses it.
- Provider plugins can set it from their own authoritative metadata.

The family appears on `models.list` rows and in the [requester-admitted model catalog](/plugins/sdk-runtime/models#requester-admitted-model-catalog).

### Task-specific inference metadata

A model row can declare `inference` facts for the route it serves. They do not register a transport or grant execution permission. Rows without `inference` are treated as chat models. A declaration requires `chat`; set `chat: false` for typed-only routes. A model that supports both tasks declares both.

`inference.decision` fields:

| Field        | Meaning                                                                                                                                                                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `protocol`   | Provider-owned adapter identifier, not a URL or auth identity.                                                                                                                                                                                                                                               |
| `input`      | Supported text/image modalities for this task.                                                                                                                                                                                                                                                               |
| `questions`  | Optional `boolean`, `choice`, `score`, `sort`, or `tags` kinds. Each records probability semantics (`boolean`, `categorical`, `independent`, `provider-defined`, or `none`), whether it can abstain, optional option bounds, and `requiresCriteria`. Omitted means unknown; an empty declaration is invalid. |
| `confidence` | Optional `provider-specific` (not a calibrated probability) or `none`.                                                                                                                                                                                                                                       |
| `reasoning`  | Supported `auto`/`off`/`on` modes, optional default and question kinds, and whether execution metadata is returned.                                                                                                                                                                                          |
| `grounding`  | Web-search support and optional question kinds. Not permission for network access or billing.                                                                                                                                                                                                                |
| `limits`     | Optional question, request-token, state-plus-question-token, encoded input, and image bounds (decoded bytes, MIME types, remote-URL support).                                                                                                                                                                |
| `billing`    | `tokens`, `decision-units`, or `requests`, with source `provider-docs`, `provider-catalog`, or `configured`. Only token billing accepts `usdPerMillion.input`/`output`. A missing rate is unknown, not free.                                                                                                 |

Do not normalize `independent` or `provider-defined` estimates to sum to one, and do not turn an abstention into a best guess.

A malformed declaration excludes the row instead of treating it as chat. Unknown fields are discarded. Moving a model to another route drops its declared facts and keeps `chat: false` until the new route declares its own.

## modelIdNormalization reference

Use `modelIdNormalization` for provider-owned model-id cleanup that must happen before provider runtime loads.

```json
{
  "providers": ["anthropic", "openrouter"],
  "modelIdNormalization": {
    "providers": {
      "anthropic": {
        "aliases": {
          "sonnet-4.6": "claude-sonnet-4-6"
        }
      },
      "openrouter": {
        "prefixWhenBare": "openrouter"
      }
    }
  }
}
```

| Field                                | Type                    | What it means                                                                             |
| ------------------------------------ | ----------------------- | ----------------------------------------------------------------------------------------- |
| `aliases`                            | `Record<string,string>` | Case-insensitive exact model-id aliases. Values are returned as written.                  |
| `stripPrefixes`                      | `string[]`              | Prefixes to remove before alias lookup.                                                   |
| `prefixWhenBare`                     | `string`                | Prefix to add when the normalized id does not already contain `/`.                        |
| `prefixWhenBareAfterAliasStartsWith` | `object[]`              | Conditional bare-id prefix rules after alias lookup, keyed by `modelPrefix` and `prefix`. |

## modelPricing reference

Use `modelPricing` to control how the hosted catalog prices your provider's models. Declare a policy for each id in your `providers` or `cliBackends`; other ids are ignored.

```json
{
  "providers": ["ollama", "openrouter", "venice"],
  "cliBackends": ["claude-cli"],
  "modelPricing": {
    "providers": {
      "claude-cli": { "priceAs": "anthropic" },
      "ollama": { "external": false },
      "openrouter": {
        "openRouter": { "provider": "openrouter" },
        "modelsDev": false,
        "liteLLM": false
      },
      "venice": { "venice": { "provider": "venice" } }
    }
  }
}
```

| Field                                                   | Type              | What it means                                                                              |
| ------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------ |
| `external`                                              | `boolean`         | Set `false` for local/self-hosted providers that should never use published pricing.       |
| `priceAs`                                               | `string`          | Provider whose catalog rows price these models when this provider has no price of its own. |
| `modelsDev`                                             | `false \| object` | models.dev price list for the provider that bills the request. Enabled by default.         |
| `liteLLM`                                               | `false \| object` | LiteLLM key mapping. `false` disables it.                                                  |
| `openRouter`                                            | `false \| object` | OpenRouter's own prices, for `openrouter/*` keys only.                                     |
| `cerebras`, `chutes`, `deepinfra`, `openCode`, `venice` | `false \| object` | Explicit mapping to that vendor's public catalog. Never enabled implicitly.                |

Source fields:

| Field                      | Type               | What it means                                                                                             |
| -------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------- |
| `provider`                 | `string`           | External catalog provider id when it differs, for example `z-ai` for a `zai` provider.                    |
| `passthroughProviderModel` | `boolean`          | Treat slash-containing ids as `vendor/model` refs priced at the vendor's rate, for gateways that bill it. |
| `modelIdTransforms`        | `"version-dots"[]` | `version-dots` also tries dotted version ids like `claude-opus-4.6`.                                      |

How a price is chosen:

- A declared policy enables only its declared sources. Without a policy, publication tries the provider's models.dev entry, then LiteLLM. The models.dev entry is the one named by `modelCatalog.modelsDev` or `modelsDev.provider`, otherwise the OpenClaw provider id.
- A gateway with `passthroughProviderModel` uses its own named price list first, such as a `kilo` or `vercel` models.dev entry, then the vendor's catalog row, then the vendor's standalone price.
- With `priceAs`, usage is estimated at the vendor's API rates even when the CLI is billed through a subscription.
- Each price is a complete schedule. Base rates and context tiers are never combined across sources, and time-based overrides are not represented.
- A vendor's own catalog (`cerebras`, `chutes`, `deepinfra`, `openCode`, `venice`) covers that provider completely: generic sources do not fill its gaps. A model without a price keeps its metadata but has no cost, with a publication warning. Missing does not mean free; an explicit zero does.
- If a declared source cannot be fetched, is malformed, or has no usable prices, publication stops and the previous hosted catalog stays.
- Operator-configured rates are unchanged.

### OpenClaw Provider Index

The compiled OpenClaw Provider Index is retired. Model metadata comes from plugin manifests, provider discovery, and the hosted catalog, with configured overrides on top. See [Model listing](/cli/models#list). Install hints for external plugins come from the official plugin catalog and `package.json#openclaw.install`.

Capability lists such as `speechProviders`, `mediaUnderstandingProviders`, `imageGenerationProviders`, and `tools` are read only under `contracts`. `openclaw doctor --fix` moves these legacy top-level keys into `contracts.*`.
