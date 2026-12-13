---
name: plugin-sdk-impact
description: Count Plugin SDK consumers across live ClawHub releases and bundled OpenClaw plugins before deprecation, removal, or behavior changes; supports public release-date filters.
---

# Plugin SDK impact

Compare current ClawHub releases and all bundled plugins. Static references show dependencies, not execution. Follow [SDK approval and deprecation rules](../../../src/plugin-sdk/AGENTS.md).

## Investigate

1. Verify every key against definitions and callers. Trace alternate exports, runtime paths, facades, SDK helpers and registration readers. A flat alias with no direct calls can still implement a grouped method.
2. Follow the [bundled scan procedure](references/bundled-scan.md) before generating or reusing an inventory.
3. Query each canonical key with both sources:

   ```sh
   node {baseDir}/scripts/query.mjs 'api-member:api.registerTool' \
     --bundled /tmp/openclaw-bundled-sdk-usage.json
   ```

   For release-date filters, pagination, bounded examples, or full output, read
   [query windows and complete output](references/querying.md). Date filters apply
   only to public releases; report bundled source separately and unfiltered.

4. Inspect evidence per member. An import does not prove export use. A call may not exercise the changed behavior. Count a plugin once, mixed references in both runtime and type totals. Include type-only matches for type/export removal.
5. Report key, query time, exact requested window, bundled commit, both counts and gaps, and combined impact:
   - `distinctPlugins` and `coverage` cover ClawHub only. `bundled` covers source. `combined` deduplicates exact package names, never display aliases.
   - Unnamed bundled plugins may overlap. When `combined.distinctPlugins` is null, give `distinctPluginBounds`, not its upper bound. `observedPluginIdentities` counts before uncertain overlap. Missing bundled evidence means no combined estimate.
6. For changes, include examples, indirect callers, compatibility advice and the maintainer decision: preserve, deprecate with migration or proceed under policy. Counts never authorize changes.

## Canonical keys

| Surface             | Example                                                        |
| ------------------- | -------------------------------------------------------------- |
| SDK module          | `sdk-module:openclaw/plugin-sdk/core`                          |
| Named SDK export    | `sdk-export:openclaw/plugin-sdk/core#OpenClawPluginApi`        |
| Plugin API method   | `api-member:api.registerTool`                                  |
| Host runtime member | `runtime-member:runtime.channel.reply.dispatchReplyFromConfig` |
| Named hook          | `hook:hook.before_agent_start`                                 |
| Manifest contract   | `manifest-contract:manifest.contracts.tools:example_tool`      |

Keys describe SDK identities, not local aliases. `api.runtime` members normalize
to `runtime.*`. The inventory includes supported and deprecated references;
nonempty `deprecationCodes` selects entries associated with existing warnings.
Per-plugin inspection is available at
`https://clawhub.ai/api/v1/sdk-usage/plugin?package=<encoded-name>`; follow its
`nextCursor` until null to obtain the full inventory.

## Interpret the result

| Result                                                          | Report                                                                                                                                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Observed consumers                                              | Report public, bundled, and combined counts with their separate scopes. Inspect evidence before judging a behavior change.                                                                           |
| No observed consumers, complete coverage                        | “No static references detected across N public/bundled plugin identities.” Requires both scans; excludes private non-bundled plugins and unbundled dependencies. Not proof that nobody uses the API. |
| Partial, failed, missing, incompatible, or unresolved analysis  | State observed matches, gap counts, and representative gaps. Zero matches leaves impact unknown.                                                                                                     |
| Empty corpus                                                    | No eligible plugins were observed; this provides no ecosystem assurance.                                                                                                                             |
| Unavailable endpoint, malformed result, or incomplete traversal | Impact is unknown. Preserve the error and use local evidence; never substitute zero.                                                                                                                 |

Check release, artifact and analysis versions. Preserve each match’s provenance: ClawHub `inputKind: "artifact"` or bundled `"source"`. A checkout cannot prove package contents. An old scan date alone does not invalidate immutable artifacts. Note sampling and unknown limits. Pages are live, not a snapshot. Rerun after release or visibility changes even if the helper missed them.

Zero consumers cannot dismiss a security issue. SDK and security owners decide the fix and migration exceptions.
