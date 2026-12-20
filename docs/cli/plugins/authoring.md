---
summary: "Scaffold, build, validate, and pack an OpenClaw plugin with `openclaw plugins init`"
title: "Author plugins"
read_when:
  - You want to scaffold a tool, feature, or provider plugin
  - You need the `plugins build`, `validate`, or `pack` contract
---

This page covers the authoring commands: `plugins init`, `plugins build`,
`plugins validate`, `plugins lint`, and `plugins pack`, plus the tool, feature, and provider
scaffolds they generate.

## Author

```bash
openclaw plugins init stock-quotes --name "Stock Quotes"
cd stock-quotes
npm run plugin:build
npm run plugin:validate
```

`plugins init` creates a minimal TypeScript tool plugin by default. The first
argument is the plugin id; `--name` sets the display name. OpenClaw uses the
id for the default output directory and package naming. Scoped tool and provider
ids keep their npm scope: `@author/tools` creates `@author/openclaw-plugin-tools`.
Tool scaffolds use
`defineToolPlugin` and generate `package.json` scripts `plugin:build` and
`plugin:validate` that build then call `openclaw plugins build`/`validate`.

All three starters declare [`reload.turnHandover`](/plugins/sdk-runtime#reload-safe-plugins) so running turns can switch versions at the next model step. Remove it before adding in-memory state that later calls in the same turn need. Building an existing plugin does not opt it in.

`plugins build` imports the built entry, reads its static tool metadata, writes
`openclaw.plugin.json`, and keeps `package.json`'s `openclaw.extensions` aligned.
`plugins validate` checks that the generated manifest, package metadata, and
current entry export still agree. Pass `--json` for a machine-readable
validation result. See [Tool Plugins](/plugins/tool-plugins) for the full
authoring workflow.

Authoring metadata must be regular files containing valid UTF-8 JSON. Symlinks to
regular files are supported; pipes and other special files are rejected before reading.

`plugins init`, `build`, and `validate` report their specific input errors, such as
an existing output directory, missing entry, or malformed package metadata,
without requiring debug output. These rejected inputs still exit with code 1
before writing project files. Feature plugin IDs must start with a lowercase
letter and contain only lowercase letters, digits, or hyphens; an invalid ID
leaves the target directory untouched.

`plugins lint --root <path>` inspects a plugin and its materialized runtime
dependencies without importing plugin code or reading operator configuration.
Use `--json` for structured compatibility warnings. Findings do not block installs;
see [Runtime compatibility](/plugins/runtime-compatibility) for scope and limits.

The scaffold writes TypeScript source but generates metadata from the built
`./dist/index.js` entry, so the workflow also works with the published CLI. Use
`--entry <path>` when the entry is not the default package entry. Use
`plugins build --check` in CI to fail when generated metadata is stale without
rewriting files.

Tool and provider scaffolds compile `src/index.ts` and its imported modules into
`dist`, leaving independent test files out of the package. Feature scaffolds also
include their separate browser entry in TypeScript checks. All scaffolds pin
TypeScript 7.0.2 and set `rootDir` to `src`, keeping the compiled entry at
`dist/index.js`.

### Feature scaffold and artifacts

Use `--type feature` for a typed backend operation, agent tool, native page,
and composer replacement. Run `npm install`, `npm run build`, and
`npm run validate` in the generated project. Its browser source is declared in
`package.json.openclaw.controlUi`; `plugins build` writes immutable bundled
assets and their manifest declaration.

Plugin APIs are [experimental](/plugins/sdk-overview#api-stability). The
scaffold’s native browser UI is available by default once the plugin is enabled;
there is no Labs opt-in. Existing advanced opt-outs remain honored. See
[Enable custom plugin UI](/plugins/feature-plugins#enable-custom-plugin-ui).

`plugins validate` and `plugins pack` accept tool and feature entries, and native
entries whose `openclaw.plugin.json` is authored by hand (`definePluginEntry`,
`defineChannelPluginEntry`, or a `register(api)` function). Native entries are
checked without running `register`.

### Choose how to install a local plugin

A `.tgz` file can be a package or a self-contained artifact. Choose the workflow
before building the archive.

| Who installs it                                            | What to prepare                                                                                                                     | What to review                                                                                                                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| You run [`openclaw plugins install`](/cli/plugins/install) | A local path, supported archive, or npm tarball (`npm-pack:<path.tgz>`). Use this route if the plugin needs separate runtime files. | Review the package source, dependencies, and requested capabilities.                                                                                              |
| The system agent proposes `plugin_activate_artifact`       | A `.tgz` or `.tar.gz` from `openclaw plugins pack` with one compiled backend entry and bundled dependencies.                        | In direct chat, approve the exact archive and its capabilities. [Delegated requests](/gateway/permission-modes#delegated-setup-and-repair) follow session policy. |

A SHA-256 digest identifies the exact bytes. Even with a matching digest,
agent activation rejects an archive that declares runtime or optional
dependencies. Artifact review also rejects package scripts, `node_modules`,
and peers other than `openclaw`.

`plugins pack` validates the built project and bundles its backend dependencies.
The archive includes compiled code, UI, and declared skill directories with
their supporting files. Packing excludes `.git` and `node_modules` and leaves
out install scripts and runtime package dependencies.
Run it from the plugin directory and choose an unused output path.

```bash
openclaw plugins pack --out ./review.tgz --json
```

Check the receipt's `pluginId`, absolute `path`, and `sha256`. Give the system
agent the `activation` object from that receipt. If you rebuild the plugin,
submit the new receipt for review. OpenClaw retains the reviewed bytes for
installation. After installation, check runtime and Control UI activation
separately.

Skills must be in a dedicated subdirectory. Packing refuses package-root skill
declarations and skill resources that conflict with generated files. Move those
skills or resources to their own directory, or use the regular package-install
flow instead. Helpers using package import mappings must keep their `package.json`
inside the declared skill directory; inherited mappings are not rewritten.

The default filename is `<plugin-id>.tgz` in the project root, with `/` replaced
by `__` for scoped ids (for example, `@author__tools.tgz`). Use `--out` to choose
another path. Packing follows the package's runtime entry selection, including
`runtimeExtensions`, and bundles a declared setup entry separately. Source/runtime
entry paths are rewritten to the compiled files included in the archive.
See [Feature plugins](/plugins/feature-plugins) for activation approval, reload,
view lifecycle, and recovery.

Validation refusals, such as a missing plugin manifest or an unsupported archive
extension, print their specific reason and exit with status `1`.
If the compiler is missing, the CLI asks you to install `esbuild` in the plugin's
`devDependencies`, then run `plugins build` again.
Bundling refusals also report unsupported imports or module-relative resources
with their existing recovery guidance; rejected builds still exit with status `1`.

### Provider scaffold

```bash
openclaw plugins init acme-models --name "Acme Models" --type provider
cd acme-models
npm install
npm run build
npm test
npm run validate
```

Provider scaffolds create a generic OpenAI-compatible model provider plugin
with API-key auth plumbing, a `npm run validate` script that runs
`clawhub package validate`, ClawHub package metadata, and a manually
dispatched GitHub Actions workflow for future trusted publishing via GitHub
OIDC. Provider scaffolds do not generate skills and do not use
`openclaw plugins build`/`validate`; those commands are for the tool
scaffold's generated-metadata path.

For scoped IDs such as `@acme/demo`, the plugin keeps its scoped ID and package
name, while the generated provider ID is `acme-demo` and its default model is
`acme-demo/example-chat`. Model references reserve `/` to separate the provider
from the model.

Before publishing, replace the placeholder API base URL, model catalog, docs
route, credential text, and README copy with real provider details. Use the
generated README for first-time ClawHub publishing and trusted-publisher setup.
