---
summary: "Plugin SDK import subpaths, multi-extension package packs, and channel catalog and install metadata"
read_when:
  - Implementing package packs
  - You are choosing plugin SDK import subpaths for a new plugin
  - You are publishing channel catalog or install metadata
title: "Package packs and import paths"
sidebarTitle: "Packs and import paths"
---

Part of the [Plugin architecture internals](/plugins/architecture-internals) guide.

## Plugin SDK import paths

Use narrow SDK subpaths instead of the monolithic `openclaw/plugin-sdk` root
barrel when authoring new plugins. Core subpaths:

| Subpath                            | Purpose                                      |
| ---------------------------------- | -------------------------------------------- |
| `openclaw/plugin-sdk/plugin-entry` | Plugin registration primitives               |
| `openclaw/plugin-sdk/channel-core` | Channel entry/build helpers                  |
| `openclaw/plugin-sdk/core`         | Generic shared helpers and umbrella contract |

Channel plugins pick from narrow subpaths: `channel-setup`, `setup-runtime`,
`setup-tools`, `channel-pairing`, `channel-contract`, `channel-feedback`,
`channel-inbound`, `channel-outbound`, `command-auth-native`, `secret-input`,
`webhook-ingress`, `channel-targets`, and `channel-actions`. Put approval behavior in
one `approvalCapability` contract. See [Channel plugins](/plugins/sdk-channel-plugins).

Runtime and config helpers live under matching focused `*-runtime` subpaths
(`approval-runtime`, `agent-runtime`, `lazy-runtime`, `directory-runtime`,
`text-utility-runtime`, `runtime-store`, `system-event-runtime`, `heartbeat-runtime`,
`channel-activity-runtime`, etc.). For config, use `config-contracts`,
`plugin-config-runtime`, `runtime-config-snapshot`, and `config-mutation`.

<Info>
`openclaw/plugin-sdk/channel-lifecycle`, `channel-message`,
`channel-reply-pipeline`, `config-runtime`, and `infra-runtime` were removed on
September 30, 2026. Migrate to the
[focused public contracts](/plugins/sdk-migration/how-to-migrate) before
upgrading; replacement paths do not export every legacy helper or named type.
</Info>

Repo-internal entry points (per bundled plugin package root):

- `index.js` — bundled plugin entry
- `api.js` — helper/types barrel
- `runtime-api.js` — runtime-only barrel
- `setup-entry.js` — setup plugin entry

External plugins should only import `openclaw/plugin-sdk/*` subpaths. Never
import another plugin package's `src/*` from core or from another plugin.

Setup and provider-discovery callbacks use the running host's SDK, including for deferred
imports, so a packaged plugin does not need an `openclaw` dependency link for them.

Capability-specific subpaths such as `image-generation`, `media-understanding`,
and `speech` are not automatically frozen external contracts. Check the relevant SDK
reference page before you rely on them.

## Package packs

A plugin directory may include a `package.json` with `openclaw.extensions`:

```json
{
  "name": "my-pack",
  "openclaw": {
    "extensions": ["./src/safety.ts", "./src/tools.ts"],
    "setupEntry": "./src/setup-entry.ts"
  }
}
```

Each entry becomes a plugin. If the pack lists multiple extensions, the plugin
id becomes `<manifestOrPackageName>/<fileBase>` (manifest id wins when
present; otherwise the unscoped `package.json` name).

If your plugin imports npm deps, install them in that directory so
`node_modules` is available (`npm install` / `pnpm install`).

Security guardrail: every `openclaw.extensions` entry must stay inside the plugin
directory after symlink resolution. Entries that escape the package directory are
rejected.

Security note: `openclaw plugins install` installs plugin dependencies with a
project-local `npm install --omit=dev --ignore-scripts` and ignores inherited global
npm install settings. Avoid packages that require `postinstall` builds.

Optional: `openclaw.setupEntry` can point at a lightweight setup-only module.
OpenClaw loads it instead of the full entry when a channel plugin is disabled or
enabled but still unconfigured.

Bundled channels can also publish helpers that move a single-account channel config
into `channels.<id>.accounts.*` without loading the full plugin entry:

- `singleAccountKeysToMove`
- `namedAccountPromotionKeys`
- `resolveSingleAccountPromotionTarget(...)`

Matrix is the bundled example. It moves only auth/bootstrap keys into a named account
when named accounts already exist, and it can preserve a configured custom
default-account key.

When setup surfaces include gateway RPC methods, keep them on a
plugin-specific prefix. Core admin namespaces (`config.*`,
`exec.approvals.*`, `wizard.*`, `update.*`) remain reserved and always resolve
to `operator.admin`, even if a plugin requests a narrower scope.

### Channel catalog metadata

Channel plugins advertise setup/discovery metadata via `openclaw.channel` and
install hints via `openclaw.install`. Example:

```json
{
  "name": "@openclaw/nextcloud-talk",
  "openclaw": {
    "extensions": ["./index.ts"],
    "channel": {
      "id": "nextcloud-talk",
      "label": "Nextcloud Talk",
      "selectionLabel": "Nextcloud Talk (self-hosted)",
      "docsPath": "/channels/nextcloud-talk",
      "docsLabel": "nextcloud-talk",
      "blurb": "Self-hosted chat via Nextcloud Talk webhook bots.",
      "order": 65,
      "aliases": ["nc-talk", "nc"]
    },
    "install": {
      "npmSpec": "@openclaw/nextcloud-talk",
      "localPath": "<bundled-plugin-local-path>",
      "defaultChoice": "npm"
    }
  }
}
```

Other `openclaw.channel` fields:

| Field                                                              | Purpose                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `detailLabel`                                                      | Secondary label for richer catalog/status surfaces                  |
| `docsLabel`                                                        | Override link text for the docs link                                |
| `preferOver`                                                       | Lower-priority plugin/channel ids this catalog entry should outrank |
| `selectionDocsPrefix`, `selectionDocsOmitLabel`, `selectionExtras` | Selection-surface copy controls                                     |
| `markdownCapable`                                                  | Marks the channel as markdown-capable for outbound formatting       |
| `exposure.configured`                                              | `false` hides the channel from configured-channel listings          |
| `exposure.setup`                                                   | `false` hides the channel from interactive setup/configure pickers  |
| `exposure.docs`                                                    | Marks the channel as internal/private for docs navigation           |
| `quickstartAllowFrom`                                              | Opts the channel into the standard quickstart `allowFrom` flow      |
| `forceAccountBinding`                                              | Requires explicit account binding even when only one account exists |
| `preferSessionLookupForAnnounceTarget`                             | Prefers session lookup when resolving announce targets              |

OpenClaw can also merge **external channel catalogs** (for example, an MPM
registry export). Drop a JSON file at one of:

- `~/.openclaw/mpm/plugins.json`
- `~/.openclaw/mpm/catalog.json`
- `~/.openclaw/plugins/catalog.json`

Or point `OPENCLAW_PLUGIN_CATALOG_PATHS` (or `OPENCLAW_MPM_CATALOG_PATHS`) at
one or more JSON files (comma/semicolon/`PATH`-delimited). Each file should
contain `{ "entries": [ { "name": "@scope/pkg", "openclaw": { "channel": {...}, "install": {...} } } ] }`. The parser also accepts `"packages"` or `"plugins"` as legacy aliases for the `"entries"` key.

Pin official external npm entries to an exact `npmSpec` plus `expectedIntegrity`. Bare
package names and dist-tags work, but they produce source warnings. OpenClaw also warns
when:

- the npm package name does not match the catalog or package identity
- `defaultChoice` is invalid or points at a source that is not available
- integrity metadata is present without a valid npm source

Catalog entries expose these facts in the optional `installSource` field.

For an official entry, setup uses a local development path automatically only when it
belongs to the selected OpenClaw source build. You can still choose an available local
path. The capability review shows the directory that will load.

`openclaw.build.bundledDist: true` marks a catalog entry that ships in the default core
package but also has an install route.

When an official package is renamed, declare the former names in
`legacyNpmPackageNames`. A trusted update then rewrites matching npm records to the
current `npmSpec` and moves catalog lookup aliases, such as a channel id, to the primary
plugin id. Use `legacyPluginIds` when the plugin id itself changes.

Installing from a local catalog path records `source: "path"` with a workspace-relative
`sourcePath` when possible. The absolute path stays in `plugins.load.paths`.
