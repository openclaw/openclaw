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

OpenClaw applies this precedence:

- explicit `provider/model` refs use the owning `providers` manifest metadata
- `modelPatterns` beat `modelPrefixes`
- if one non-bundled plugin and one bundled plugin both match, the non-bundled plugin wins
- remaining ambiguity is ignored until the user or config specifies a provider

Fields:

| Field           | Type       | What it means                                                                   |
| --------------- | ---------- | ------------------------------------------------------------------------------- |
| `modelPrefixes` | `string[]` | Prefixes matched with `startsWith` against shorthand model ids.                 |
| `modelPatterns` | `string[]` | Regex sources matched against shorthand model ids after profile suffix removal. |

`modelPatterns` entries are compiled through `compileSafeRegex`, which rejects patterns containing nested repetition (for example `(a+)+$`). Patterns that fail the safety check are silently skipped, the same as syntactically invalid regex. Keep patterns simple and avoid nested quantifiers.

## modelCatalog reference

Use `modelCatalog` when OpenClaw should know provider model metadata before loading plugin runtime. This is the manifest-owned source for fixed catalog rows, publication-time metadata sources, provider aliases, suppression rules, and discovery mode. Runtime refresh still belongs in provider runtime code, but the manifest tells core when runtime is required.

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

Top-level fields:

| Field            | Type                                                     | What it means                                                                                         |
| ---------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `modelsDev`      | `Record<string, string>`                                 | Publication-time opt-in mapping from an owned OpenClaw provider id to a models.dev provider id.       |
| `providers`      | `Record<string, object>`                                 | Catalog rows for provider ids owned by this plugin. Keys should also appear in top-level `providers`. |
| `aliases`        | `Record<string, object>`                                 | Provider aliases that should resolve to an owned provider for catalog or suppression planning.        |
| `suppressions`   | `object[]`                                               | Model rows from another source that this plugin suppresses for a provider-specific reason.            |
| `discovery`      | `Record<string, "static" \| "refreshable" \| "runtime">` | `static`: read from manifest metadata. `runtime` (and the identical `refreshable`): provider runtime. |
| `runtimeAugment` | `boolean`                                                | Set to `true` only when the provider runtime must append catalog rows after manifest/config planning. |

The Gateway model-catalog worker loads a `runtimeAugment` plugin bundled with OpenClaw only when it has rows to augment: an owned provider or `aliases` key has a configured `models.providers` entry, rows in the agent's hand-authored `models.json`, a configured model ref (`<provider>/<model>`), a credential, or a saved discovered catalog, or the plugin declares a catalog provider whose `discovery` is `static` or unset. Otherwise the plugin stays unloaded until that input appears. Plugins installed separately are loaded for catalog augmentation whenever they are enabled, whether they set `runtimeAugment` or only declare `providers`.

`configuredEndpointDiscovery: ["provider-id"]` opts an owned `runtime` catalog into discovery from the operator-configured origin. Its hook must return inventory from that origin; without an override, the manifest provider URL supplies the default. Retained inventory from another origin is excluded. Static capability declarations remain scoped to their declared endpoints. Providers without this opt-in retain their existing endpoint policy, including runtime-selected account and regional endpoints.

`modelsDev` opts an owned provider into models.dev metadata hydration when the hosted catalog is published. Declare the upstream provider once per OpenClaw provider, not once per model. Omission means no models.dev hydration; there is no central provider fallback. Keys are normalized as OpenClaw provider ids and source ids are trimmed. Empty or non-string source ids and mappings for unowned providers are ignored; an alias alone does not grant ownership. A mapping does not create catalog provider rows or relax their validation.

Hydration adds eligible model ids and fills only undefined metadata. Explicit manifest values remain authoritative, including `false`; models.dev never supplies transport settings or prices. Prices still follow the provider-owned pricing policy. Opt in only when the provider defaults are appropriate for newly imported rows; providers that choose a transport per model should not opt in unless those defaults are safe. If models.dev is unreachable or its response is malformed, publication fails and the last published artifact stays intact. If only a mapped upstream provider is missing or malformed, that provider publishes its manifest rows without hydration and the run logs a warning naming it; other providers still update. Keep each mapping current when models.dev renames a provider. The publisher hydrates opted-in metadata even without `--pricing`; that flag controls price enrichment only. A dry run performs the same metadata hydration without writing the artifact.

This field is publication-time authoring metadata, not a Gateway discovery hook. It does not add runtime network calls or hot reload; the existing [hosted catalog update lifecycle](/concepts/models#hosted-catalog-updates) is unchanged.

`aliases` participates in provider ownership lookup for model-catalog planning. Alias targets must be top-level providers owned by the same plugin. When a provider-filtered list uses an alias, OpenClaw can read the owning manifest and apply alias API/base URL overrides without loading provider runtime. Aliases do not expand unfiltered catalog listings; broad lists emit the owning primary provider rows only.

`suppressions` replaces the old provider runtime `suppressBuiltInModel` hook. Suppression entries are honored only when the provider is owned by the plugin or declared as a `modelCatalog.aliases` key that targets an owned provider. Runtime suppression hooks are no longer called during model resolution.

Provider fields:

| Field                  | Type                     | What it means                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`              | `string`                 | Optional default base URL for models in this provider catalog.                                                                                                                                                                                                                                                                                                                                 |
| `alternateBaseUrls`    | `string[]`               | Optional additional provider-owned native `https://` base URLs (for example regional or plan endpoints) that serve this same catalog over the same `api`. Installed-manifest only; stripped from hosted catalog bundles.                                                                                                                                                                       |
| `api`                  | `ModelApi`               | Optional default API adapter for models in this provider catalog.                                                                                                                                                                                                                                                                                                                              |
| `headers`              | `Record<string, string>` | Optional static headers that apply to this provider catalog.                                                                                                                                                                                                                                                                                                                                   |
| `defaultUtilityModel`  | `string`                 | Optional provider-recommended small model id for short internal utility tasks (titles, progress narration). Used when `agents.defaults.utilityModel` is unset and this provider serves the agent's primary model.                                                                                                                                                                              |
| `defaultUtilityModels` | `Record<string, string>` | Optional per-vendor small model ids for a multi-vendor router whose model ids are `<vendor>/<model>`, keyed by vendor (for example `{ "openai": "openai/gpt-6-luna" }`). Used when `agents.defaults.utilityModel` is unset, this provider serves the agent's primary model, the provider declares no `defaultUtilityModel`, and the provider's current model catalog lists the declared model. |
| `family`               | `string`                 | Optional [model family](#model-family) of every model in this catalog. Declare it only when one developer makes all of them; rows inherit it unless they declare their own.                                                                                                                                                                                                                    |
| `models`               | `object[]`               | Required model rows. Rows without an `id` are ignored.                                                                                                                                                                                                                                                                                                                                         |

Manifests do not author recommendations. Catalog v2 derives each provider's
`recommendedModels` from the [curated recommended models list](/concepts/recommended-models).
Manifests that still set `recommendedModels` load unchanged; the field is ignored.

The catalog generator opts into local paired output with `--out <v1-file> --out-v2 <v2-file>`.
It validates both bundles and prepares candidate bytes and previous-file backups
before replacing either output. Paired destinations must resolve to distinct regular
files or absent targets. Output symlinks and directory aliases are resolved before
preparation; publication replaces each target in its real parent and leaves output
symlinks intact. Dangling output symlinks create their targets if the target parents
exist. Missing target parents and symlink cycles fail before either output is replaced.
The v1-only writer is unchanged.

Optional `--out-v3 <v3-file>` includes canonical model `inference` declarations,
including native-only Decision rows, in a separate v3 wire. V1/v2 retain their
released chat-only shape. All selected output paths must be distinct; validation,
size checks, and recovery preparation cover every output before publication.
The same separate-file replacement and recovery rules below apply to all selected
outputs. Keep the set unserved until publication succeeds. This does not change
the default hosted feed or the plugin execution contract.

Each file is replaced separately: this is **not** a multi-file atomic transaction.
Use a single publisher and do not serve or deploy the pair until the command succeeds.
If publication fails or the process stops between replacements, inspect the
`.catalog-pair-*` directories beside both outputs. Each contains `next.json`,
`previous.json` when the output existed, and `RECOVERY.txt` mapping both destinations
and recovery directories. Stop competing writers, compare the current outputs with
these artifacts, and explicitly restore or finish the pair before retrying. There
is no automatic rollback or replay that could overwrite another writer's replacement.
Concurrent publishers and replacement of private recovery files are unsupported;
this protocol does not promise power-loss durability. After successful publication,
cleanup failures warn with retained paths without reporting the pair as unpublished.

The generator also refuses catalogs that released clients would misread:

- An unknown key anywhere under a model's `inference` fails publication, as unknown
  row, provider, and pricing fields already do. Readers would drop it silently.
- When every auth choice a plugin declares for a provider names only non-chat
  `onboardingScopes` (such as `image-generation`), each of that provider's rows must
  set `inference.chat: false`. Every reader treats a row without `inference` as chat.
- Each output warns above 90% of the 4 MiB client limit and fails above it. With
  `--skip-oversized-v1`, an oversized v1 is not written (the served v1 stays as it
  was) and v2/v3 still publish.
- `--previous <v1-file>`, `--previous-v2 <file>` and `--previous-v3 <file>` name the
  last published file of each feed. Publication fails when a feed loses more than 5%
  of its rows or any provider against it, unless `--allow-shrink` is given. A missing
  previous file is reported and not compared.

Before deploying, `pnpm catalog:compare-released --check --candidate <next> --baseline <published>`
runs the latest, extended-stable and beta releases that read the candidate's wire
version against it. It fails when a release rejects the file or keeps fewer rows than
the publisher wrote, beyond the loss the same release already had on the published
file. `--allow-row-loss <n>` accepts an intended loss for one publish. Releases
without a reader for that version are listed as skipped.

Model fields:

| Field                  | Type                                                           | What it means                                                                        |
| ---------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `id`                   | `string`                                                       | Provider-local model id, without the `provider/` prefix.                             |
| `name`                 | `string`                                                       | Optional display name.                                                               |
| `api`                  | `ModelApi`                                                     | Optional per-model API override.                                                     |
| `baseUrl`              | `string`                                                       | Optional per-model base URL override.                                                |
| `headers`              | `Record<string, string>`                                       | Optional per-model static headers.                                                   |
| `input`                | `Array<"text" \| "image" \| "video" \| "document">`            | Modalities the model accepts. Other values are silently dropped.                     |
| `reasoning`            | `boolean`                                                      | Whether the model exposes reasoning behavior.                                        |
| `contextWindow`        | `number`                                                       | Native provider context window.                                                      |
| `contextWindows`       | `Array<{ id: string; label: string; contextWindow: number }>`  | Up to 16 selectable windows, normalized in ascending token-count order.              |
| `contextWindowDefault` | `string`                                                       | Default selectable-window id; must name an entry in `contextWindows`.                |
| `contextTokens`        | `number`                                                       | Optional effective runtime context cap when different from `contextWindow`.          |
| `maxTokens`            | `number`                                                       | Maximum output tokens when known.                                                    |
| `thinkingLevelMap`     | `Record<string, string \| null>`                               | Optional per-thinking-level model-id or param overrides.                             |
| `cost`                 | `object`                                                       | Optional USD per million token pricing, including optional `tieredPricing`.          |
| `compat`               | `object`                                                       | Optional compatibility flags matching OpenClaw model config compatibility.           |
| `upstreamModel`        | `string`                                                       | Optional `provider/model` ref of the same upstream model in another bundled catalog. |
| `family`               | `string`                                                       | Optional [model family](#model-family) of this row; overrides the provider `family`. |
| `mediaInput`           | `object`                                                       | Optional per-modality input config. `image` is the only modality.                    |
| `status`               | `"available"` \| `"preview"` \| `"deprecated"` \| `"disabled"` | Listing status. Suppress only when the row must not appear at all.                   |
| `statusReason`         | `string`                                                       | Optional reason shown with non-available status.                                     |
| `replaces`             | `string[]`                                                     | Older provider-local model ids this model supersedes.                                |
| `replacedBy`           | `string`                                                       | Replacement provider-local model id for deprecated rows.                             |
| `tags`                 | `string[]`                                                     | Stable tags used by pickers and filters.                                             |

Suppression fields:

| Field                      | Type       | What it means                                                                                                                                              |
| -------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                 | `string`   | Provider id for the upstream row to suppress. Must be owned by this plugin or declared as an owned alias.                                                  |
| `model`                    | `string`   | Provider-local model id to suppress.                                                                                                                       |
| `reason`                   | `string`   | Optional message shown when the suppressed row is requested directly.                                                                                      |
| `retirement`               | `object`   | Explicit permanent retirement metadata. Enables doctor repair; an empty object means no successor is declared.                                             |
| `retirement.replacedBy`    | `string`   | Documented provider-local successor model id, including any slashes in that id. Doctor preserves applicable account pins and repairs persisted references. |
| `when.baseUrlHosts`        | `string[]` | Optional list of effective provider base URL hosts required before the suppression applies.                                                                |
| `when.providerConfigApiIn` | `string[]` | Optional list of exact provider-config `api` values required before the suppression applies.                                                               |

Declare retirement only from affirmative provider evidence, never from a failed or empty discovery request. Scope account-route retirements with `when.baseUrlHosts`; matching those rules requires a concrete selected endpoint and leaves sibling endpoints untouched. Unconditional retirement rules do not require credentials. Malformed or empty retirement scopes are ignored rather than becoming global rules. Runtime blocks that retired route, while [`openclaw doctor --fix`](/cli/doctor) owns persistent replacement or override removal. Ordinary suppression and a model row's `deprecated` listing status do not authorize retirement repair. Manifest changes take effect after Gateway restart or the owning metadata reload.

`upstreamModel` marks a row that serves the same upstream model as a row in another bundled catalog under a different name, for example a subscription endpoint next to the vendor's API endpoint. It is authoring metadata: normalization drops it, and a contract test uses it to keep capability flags such as `compat.codeMode` from drifting between catalogs that ship the same model. Most rows need no marker, because matching ignores a leading vendor namespace and casing: `moonshotai/kimi-k3` and `zai-org/GLM-5.2` already match the first-party `kimi-k3` and `glm-5.2` rows. Reach for `upstreamModel` only when the vendor's own names genuinely differ. See [Code mode](/tools/code-mode/configuration#models-shipped-by-more-than-one-provider).

### Model family

`family` names the developer lineage of a model, using the provider id of that
developer's own catalog: `anthropic` for Claude, `openai` for GPT, `google` for
Gemini, and `moonshot` for Kimi. Every route serving the same model reports the
same family. For example, `anthropic/claude-opus-5-5`, `github-copilot/claude-opus-5.5`
and ClawRouter's `anthropic/claude-opus-5-5` are all `anthropic`. Values are lowercase,
hyphen-separated tokens of at most 64 characters; malformed values are dropped.

Declare the provider `family` only when one developer makes every model in the
catalog. A host serving several developers' models declares `family` per row,
or leaves it out. Declare only what you know: OpenClaw never infers a family from
a model id or name, and a row without one reports no family. A hosted catalog
overlay cannot add or change a family; it keeps the family of the bundled row
with the same id.

`family` is catalog metadata, not a `models.providers` config field. Onboarding
writes catalog rows into config without it, and those configured rows take the
catalog family again while they keep the catalog's route.

Like other catalog facts, the family belongs to the catalog's route. A configured
model that moves to another API or endpoint loses the catalog family, because that
endpoint may serve a different model under the same id. Shared discovery keeps the
family only when a row matches a manifest row exactly. Provider plugins can also
set `family` from their own authoritative metadata: Anthropic's native listing and
generated models carry its declared single-developer family, while GitHub Copilot
uses each model's `vendor`. This does not infer a family for opaque deployments or
other compatible hosts. The family appears on `models.list` rows and in the
[requester-admitted model catalog](/plugins/sdk-runtime/models#requester-admitted-model-catalog).

Do not put runtime-only data in `modelCatalog`. Use `static` only when manifest rows are complete enough for provider-filtered list and picker surfaces to skip registry/runtime discovery. Use `runtime` when OpenClaw must load provider runtime to know the list; the account listing is then the only source of which models exist, and manifest rows (with hosted catalog rows) only describe the models it lists. `refreshable` is accepted and behaves exactly like `runtime`.

The Gateway saves each accepted runtime listing in the agent database. After a restart or plugin reload, those rows are available before discovery runs again. A failed listing, including an ended sign-in, keeps them, and the picker marks them unavailable with the reason; a successful listing replaces them.

After a provider gains credentials, list and picker surfaces show its declared manifest rows at once only when the manifest is its list (`static` or no declaration). A `runtime` or `refreshable` provider lists its saved listing, or no models while its first listing is pending (`pendingProviders`) or after it fails; a model the listing omits is never listed, including on the Gateway's first read after start. Typed references to an unlisted model still resolve and run.

Default picker views honor that replacement rather than re-adding static fallback
rows. Explicitly configured rows and retained current selections remain listed.

Catalog refresh plans keep manual root declarations separate from generated provider inventory. A plugin owning the same provider ID does not turn a manual model into disposable cache data. Merge mode preserves those declarations and auth-only records; explicit replace mode retains its replacement contract. Generated catalogs still follow current ownership, endpoint eligibility, and authoritative replacement rules.

Generated cache reads for plugins with `activation.onStartup: false` require current authentication for at least one currently owned, endpoint-eligible provider in that catalog. Runtime readers use captured auth or a usable key from provider configuration; a retained catalog cannot authenticate itself. Explicitly authored rows remain separate. This membership rule does not delete stored data or grant request authority.

Capabilities belong to the declared API and base URL, not only the provider/model id. When model listing enriches a cached row, it uses manifest capabilities only for a matching route; a custom endpoint must supply its own limits and capabilities.

### Task-specific inference metadata

A model row can declare `inference` facts for its exact served route. Manifest
normalization and prepared catalog projection retain them. They do not register
a transport, grant execution permission, or replace existing provider runtime
contracts. Omitting the field preserves legacy catalog behavior. An explicit
declaration requires `chat`; text encoding, JSON support and generic tool-choice
flags do not establish conversational support.

`inference.decision` describes a typed task separately from chat thinking:

- `protocol`: a bounded provider-owned adapter identifier, not a URL or auth identity.
- `input`: supported text/image modalities for this task.
- `questions`: optional declared `boolean`, `choice`, `score`, `sort`, or `tags` kinds.
  Omission means unknown support; an explicit empty declaration is invalid.
  Each records probability semantics (`boolean`, `categorical`, `independent`,
  `provider-defined`, or `none`) and whether it can abstain. Optional option bounds
  include a separate image-input bound. `requiresCriteria` records whether Boolean
  questions need an explicit rubric. Independent and provider-defined estimates
  must not be normalized to sum to one; abstention must not become an argmax.
- `confidence`: optional `provider-specific` or `none`. A provider-specific
  confidence metric is distinct from a calibrated correctness probability.
- `reasoning`: supported `auto`/`off`/`on` modes, optional default/applicable
  question kinds, and whether execution metadata is returned. This does not
  imply reasoning text or set the primary model effort.
- `grounding`: web-search support and optional applicable question kinds.
  Support is not permission for extra network access or billing.
- `limits`: optional question, request-token, state-plus-question-token, encoded
  input and image bounds. Unknown values stay absent. Image metadata records
  decoded-byte limits, MIME types and remote-URL support separately.
- `billing`: `tokens`, `decision-units`, or `requests`, with source provenance
  (`provider-docs`, `provider-catalog`, or `configured`). Only token billing
  accepts `usdPerMillion.input`/`output`. An absent rate is unknown; an explicit
  zero remains zero. Subscription decision units are not converted into an
  invented marginal dollar price.

A genuinely dual-capability model may declare both tasks on the same identity.
Typed-only routes declare `chat: false`; neither capability implies the other.
Task metadata never supplies fallback models or ambient conversation content.

Malformed explicit declarations exclude the row rather than falling back to
a legacy chat interpretation. Unknown fields are discarded. A route change
replaces the entire declaration rather than blending endpoints with different
reasoning, probabilities, limits or prices. Losing declared route facts retains
`chat: false` until the new route supplies an explicit declaration. An overlay
that preserves the original transport also preserves its inference facts.

## modelIdNormalization reference

Use `modelIdNormalization` for cheap provider-owned model-id cleanup that must happen before provider runtime loads. This keeps aliases such as short model names, provider-local legacy ids, and proxy prefix rules in the owning plugin manifest instead of in core model-selection tables.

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

Provider fields:

| Field                                | Type                    | What it means                                                                             |
| ------------------------------------ | ----------------------- | ----------------------------------------------------------------------------------------- |
| `aliases`                            | `Record<string,string>` | Case-insensitive exact model-id aliases. Values are returned as written.                  |
| `stripPrefixes`                      | `string[]`              | Prefixes to remove before alias lookup, useful for legacy provider/model duplication.     |
| `prefixWhenBare`                     | `string`                | Prefix to add when the normalized model id does not already contain `/`.                  |
| `prefixWhenBareAfterAliasStartsWith` | `object[]`              | Conditional bare-id prefix rules after alias lookup, keyed by `modelPrefix` and `prefix`. |

## modelPricing reference

Use `modelPricing` when the hosted catalog publisher needs provider-specific pricing-key behavior. The publisher reads this metadata without importing provider runtime code.

A plugin can declare a policy for each id in its `providers` or `cliBackends`. Policies for other ids are ignored. A CLI backend that sends a vendor's models to that vendor can use `priceAs` to price them with the vendor's catalog rows. Its usage is then estimated at the vendor's API rates, even when the CLI is billed through a subscription plan. No separate prices are published for the CLI backend. For example, the Anthropic plugin prices its `claude-cli` backend as `anthropic`:

```json
{
  "providers": ["anthropic"],
  "cliBackends": ["claude-cli"],
  "modelPricing": {
    "providers": {
      "claude-cli": { "priceAs": "anthropic" }
    }
  }
}
```

Another example:

```json
{
  "providers": ["ollama", "openrouter"],
  "modelPricing": {
    "providers": {
      "ollama": {
        "external": false
      },
      "openrouter": {
        "openRouter": {
          "provider": "openrouter"
        },
        "modelsDev": false,
        "liteLLM": false
      }
    }
  }
}
```

Provider fields:

| Field        | Type              | What it means                                                                                   |
| ------------ | ----------------- | ----------------------------------------------------------------------------------------------- |
| `cerebras`   | `false \| object` | Explicit mapping to the public Cerebras `/public/v1/models` catalog. Never enabled implicitly.  |
| `chutes`     | `false \| object` | Explicit mapping to the public Chutes `/v1/models` catalog. Never enabled implicitly.           |
| `deepinfra`  | `false \| object` | Explicit mapping to the public DeepInfra `/models/list` catalog. Never enabled implicitly.      |
| `external`   | `boolean`         | Set `false` for local/self-hosted providers that should never use published external pricing.   |
| `priceAs`    | `string`          | Provider whose catalog rows price this provider's models when it has no price of its own.       |
| `openCode`   | `false \| object` | Explicit mapping to the public `models.opencode.ai/api.json` catalog. Never enabled implicitly. |
| `modelsDev`  | `false \| object` | models.dev price list for the provider that bills the request. Enabled by default.              |
| `openRouter` | `false \| object` | OpenRouter's own prices. They price only `openrouter/*` keys, never a vendor's models.          |
| `liteLLM`    | `false \| object` | LiteLLM publication-key mapping. `false` disables LiteLLM matching for this provider.           |
| `venice`     | `false \| object` | Explicit mapping to the public Venice `/api/v1/models` catalog. Never enabled implicitly.       |

Source fields:

| Field                      | Type               | What it means                                                                                                        |
| -------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `provider`                 | `string`           | External catalog provider id when it differs from the OpenClaw provider id, for example `z-ai` for a `zai` provider. |
| `passthroughProviderModel` | `boolean`          | Treat slash-containing model ids as `vendor/model` refs priced at the vendor's rate, for gateways that bill it.      |
| `modelIdTransforms`        | `"version-dots"[]` | Extra external catalog model-id variants. `version-dots` tries dotted version ids like `claude-opus-4.6`.            |

Prices come from whoever bills the request. A declared provider policy enables
only its declared source mappings. Without a policy, publication tries the
provider's models.dev entry, then LiteLLM. The models.dev entry is the one named
by `modelCatalog.modelsDev`, or by `modelsDev.provider`, and otherwise the
OpenClaw provider id. OpenRouter's feed describes OpenRouter's billing, including
its promotions, so it prices only OpenRouter routes.

Gateways with `passthroughProviderModel` use their own price list first when their
manifest names one, for example a `kilo` or `vercel` models.dev entry. Without a
named list, a gateway bills the vendor's rate: the vendor's own catalog row, then
the vendor's standalone price.

Each selected price is a complete schedule: base rates and context tiers are
never combined across sources. OpenRouter's native prompt-length overrides are
supported; time-based overrides are not represented as static context tiers.

For authoritative native source mappings, use:

```json
{
  "providers": ["opencode", "venice"],
  "modelPricing": {
    "providers": {
      "opencode": { "openCode": { "provider": "opencode" } },
      "venice": { "venice": { "provider": "venice" } }
    }
  }
}
```

The publisher fetches a fixed public endpoint without credentials only when its
source is declared, and publishes native prices only in explicitly mapped owner
namespaces. Cerebras, Chutes, and DeepInfra use the same shape with their respective source
and provider IDs. Lightweight plugin-owned `pricing-api.ts` artifacts share
payload parsing with runtime discovery without importing provider runtimes.

DeepInfra's top-level array uses `model_name` identity. Its numeric discount and
cached-input ratio apply to native cents-per-token prices. Pricing prose,
nonempty tables, scheduled expiry, and undocumented generic cache-write rates
are validated but omitted as unsupported schedules. Priority/flex and explicit
cache-retention multipliers do not change standard costs. Its agent projection
continues to own runtime metadata; the pricing feed does not discover chat models.

An opted-in native source owns the complete provider schedule, including missing
prices: generic sources cannot fill its gaps. A successful feed with no price for
a bundled model preserves that model's metadata, omits its cost, and emits a
publication warning. Missing pricing is not evidence of model retirement or free
usage. Explicit native zero prices remain known-free estimates. Fetch failure,
malformed response bodies or declared prices, and feeds with no usable prices
stop publication, leaving the previous hosted catalog intact. Explicit operator
rates remain unchanged. This authoring metadata adds no operator setting and does
not change the Gateway's existing refresh and restart lifecycle.

### OpenClaw Provider Index

The compiled OpenClaw Provider Index is retired. Model metadata comes from plugin manifests, provider-owned discovery, and the hosted model catalog, with configured overrides applied by model resolution. See [Model listing](/cli/models#list) for catalog sources and refresh behavior.

Provider setup uses installed manifest metadata and the official external plugin catalog. The external catalog supplies install hints and auth-choice labels for plugins that are not installed; installed plugin owners take precedence. Install hints remain in `package.json#openclaw.install`, not in a separate compiled provider index.

`openclaw doctor --fix` migrates a small, closed set of legacy top-level manifest capability keys into `contracts.*`: `speechProviders`, `mediaUnderstandingProviders`, `imageGenerationProviders`, and `tools`. None of these (or any other capability list) are read as top-level manifest fields anymore; normal manifest loading only recognizes them under `contracts`.
