---
summary: "Scaffold, build, validate, and pack an OpenClaw plugin with `openclaw plugins init`"
title: "Author plugins"
read_when:
  - You want to scaffold a tool, feature, or provider plugin
  - You need the `plugins build`, `validate`, or `pack` contract
---

Create, build, check, and pack your own plugin.

## Author

```bash
openclaw plugins init stock-quotes --name "Stock Quotes"
cd stock-quotes
npm install
npm run validate
```

The first argument is the plugin id. `--name` sets the display name. `--type` selects the starter:

| `--type`         | Creates                                                                            |
| ---------------- | ---------------------------------------------------------------------------------- |
| `tool` (default) | A minimal TypeScript tool plugin. See [Tool Plugins](/plugins/tool-plugins).       |
| `feature`        | A backend operation, agent tool, native Control UI page, and composer replacement. |
| `provider`       | An OpenAI-compatible model provider with API-key auth.                             |

Feature plugin ids start with a lowercase letter and use only lowercase letters, digits, and hyphens.
Tool and provider ids can have an npm scope: `@author/tools` creates the package
`@author/openclaw-plugin-tools`.

All three starters include `assets/icon.png` in the npm package file list. Add a PNG
at that path (up to 512 KiB, preferably 512×512). The generated README shows how
to check that the archive contains it.

Run `npm run validate` to build the plugin, check tool or feature metadata where
applicable, and write ClawHub reports to `.clawhub-validation`. The manual ClawHub
Publish workflow builds and packs the plugin, then sends the archive to ClawHub's
reusable workflow for validation. It defaults to a dry run.

| Command            | Effect                                                                                                                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins build`    | Generates `openclaw.plugin.json` and updates `openclaw.extensions` in `package.json` from your built code. Use `--check` in CI to fail when they are out of date. If the compiler is missing, add `esbuild` to `devDependencies`. |
| `plugins validate` | Checks that the manifest, package metadata, and entry agree. `--json` prints the result.                                                                                                                                          |
| `plugins lint`     | Reports compatibility warnings without running the plugin. They do not block installs. See [Runtime compatibility](/plugins/runtime-compatibility).                                                                               |
| `plugins pack`     | Creates an installable archive. See below.                                                                                                                                                                                        |

`--root <path>` selects the project. For `build` and `validate`, use `--entry <path>` when the built entry is not
`./dist/index.js`.

<Note>
The starters declare [`reload.turnHandover`](/plugins/sdk-runtime#reload-safe-plugins), so a running
turn can switch to a reloaded version. Remove it if your plugin keeps in-memory state that later calls
in the same turn need.
</Note>

### Feature scaffold and artifacts

```bash
openclaw plugins init my-feature --type feature
cd my-feature
npm install
npm run validate
```

The browser source is declared in `package.json` under `openclaw.controlUi`. Plugin APIs are
[experimental](/plugins/sdk-overview#api-stability). See
[Enable custom plugin UI](/plugins/feature-plugins#enable-custom-plugin-ui).

`plugins pack` works for tool, feature, and hand-written native plugins:

- It validates the built project and bundles its dependencies. The archive has no install scripts.
- The default file is `<plugin-id>.tgz` in the project root (`@author__tools.tgz` for a scoped id). Use `--out <file.tgz>` to change it. The file must not exist yet.
- Skills must be in their own subdirectory, not the package root. A helper that uses package import mappings needs its `package.json` in the skill directory.
- `--json` returns the path, SHA-256 digest, and the `plugin_activate_artifact` request.

See [Feature plugins](/plugins/feature-plugins) for approval, activation, and reload.

### Choose how to install a local plugin

A `.tgz` file can be an npm package or a self-contained plugin artifact.

- **Install it yourself.** Use [`openclaw plugins install`](/cli/plugins/install) for a local
  path or supported archive. For an npm tarball, use `npm-pack:<path.tgz>`.
  Review the source, dependencies, and capabilities first.
- **Ask the system agent to activate it.** Use `openclaw plugins pack` to bundle
  the dependencies into one compiled backend entry. In direct chat, approve the exact
  archive and its capabilities. [Delegated requests](/gateway/permission-modes#delegated-setup-and-repair)
  follow session policy.

A matching SHA-256 digest identifies the bytes. It does not make an npm package
eligible for activation. Artifact review rejects declared runtime or optional
dependencies, package scripts, `node_modules`, and peers other than `openclaw`.

From the built plugin directory, choose an unused output path:

```bash
openclaw plugins pack --out ./review.tgz --json
```

Check the receipt's `pluginId`, absolute `path`, and `sha256`. Give the system
agent the `activation` object from that receipt. OpenClaw retains the reviewed
bytes for installation. If you rebuild the plugin, submit the new receipt for
review. After installation, check runtime and Control UI activation separately.

### Provider scaffold

```bash
openclaw plugins init acme-models --name "Acme Models" --type provider
cd acme-models
npm install
npm run validate
npm test
```

For providers, `npm run validate` builds with TypeScript and runs `clawhub package validate`.
Do not use `openclaw plugins build` or `openclaw plugins validate` with this starter.

A scoped id such as `@acme/demo` gives the provider the ID `acme-demo`, so its default model is
`acme-demo/example-chat`.

Before you publish, replace the placeholder API base URL, model catalog, docs route, credential text,
and README. The generated README explains first-time ClawHub publishing and the included GitHub Actions
workflow.

## Related

- [Building plugins](/plugins/building-plugins)
- [Plugin manifest](/plugins/manifest)
- [Plugins CLI](/cli/plugins)
