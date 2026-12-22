---
summary: "The tool-only entry helper, its schemas, and generated manifest metadata"
title: "Plugin SDK defineToolPlugin helper"
sidebarTitle: "defineToolPlugin"
read_when:
  - You are writing a plugin that only adds agent tools
  - You need the defineToolPlugin signature and its manifest output
---

Part of the [Plugin entry points](/plugins/sdk-entrypoints) reference.

## `defineToolPlugin`

**Import:** `openclaw/plugin-sdk/tool-plugin`

For plugins that only add agent tools. It infers config and parameter types from
TypeBox schemas and wraps plain return values as tool results.
`openclaw plugins build` writes the tool names and config schema into the plugin
manifest (`contracts.tools`, `configSchema`).

```typescript
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { Type } from "typebox";

export default defineToolPlugin({
  id: "stock-quotes",
  name: "Stock Quotes",
  description: "Fetch stock quotes.",
  configSchema: Type.Object({
    apiKey: Type.Optional(Type.String({ description: "API key." })),
  }),
  tools: (tool) => [
    tool({
      name: "quote",
      label: "Quote",
      description: "Fetch a quote.",
      parameters: Type.Object({
        symbol: Type.String({ description: "Ticker symbol." }),
      }),
      outputSchema: Type.Object(
        {
          symbol: Type.String(),
          hasKey: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
      execute: async ({ symbol }, config) => ({ symbol, hasKey: Boolean(config.apiKey) }),
    }),
  ],
});
```

- `configSchema` is optional. Without it, the plugin uses a strict empty object
  schema.
- `execute` returns a string or a JSON-serializable value. The helper sends it as
  text and keeps the original value in `details`.
- `outputSchema` optionally describes that `details` value for Code Mode and Tool
  Search. Catalog calls reject an invalid schema before execution and validate
  the final value before returning it.
- For custom tool results, `openclaw/plugin-sdk/tool-results` exports
  `textResult` and `jsonResult`. `jsonResult` sends compact JSON text to the
  model and keeps the payload unchanged as `details`.
- Installed plugins still need `openclaw.plugin.json` and `package.json`
  `openclaw.extensions`. OpenClaw never runs plugin code to infer missing
  manifest data.

## Dictionary schemas and preparation validation

The same `openclaw/plugin-sdk/tool-plugin` entry point exports:

- `openRecord(description)`: an explicitly open dictionary schema that preserves
  arbitrary JSON keys through native OpenAI compatibility normalization.
- `ToolArgumentValidationError`: throw from a concrete tool's `prepareArguments`
  to report an argument-validation rejection instead of a generic preparation failure.

See [Provider-portable dictionaries and validation](/plugins/tool-plugins#provider-portable-dictionaries-and-validation)
for provider differences, diagnostic surfaces, and examples.

## Input-dependent output schemas

`outputSchema` supports action-specific Code Mode results through the versioned
`x-openclaw-input-discriminator` annotation. Build the union and mapping from the
same variants:

```typescript
const variants = Object.entries({
  list: Type.Object({ items: Type.Array(Type.String()) }),
  status: Type.Object({ ready: Type.Boolean() }),
});
const outputSchema = Type.Union(
  variants.map(([, schema]) => schema),
  {
    "x-openclaw-input-discriminator": {
      version: 1,
      inputProperty: "action",
      mapping: Object.fromEntries(variants.map(([value], index) => [value, index])),
    },
  },
);
```

Use the result as `outputSchema` in `defineToolPlugin` or `api.registerTool`.
Include success and non-throwing failure outcomes in each variant. See
[Input-dependent outputs](/tools/code-mode/output#input-dependent-outputs) for
version, hook, and validation behavior.
