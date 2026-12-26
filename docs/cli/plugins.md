---
summary: "CLI reference for `openclaw plugins` (init, build, validate, lint, list, install, reload, marketplace, uninstall, enable/disable, doctor)"
read_when:
  - You want to install or manage Gateway plugins or compatible bundles
  - You want to scaffold or validate a simple tool plugin
  - You want to debug plugin load failures
title: "Plugins CLI"
sidebarTitle: "Plugins"
---

# `openclaw plugins`

Manage Gateway plugins, hook packs, and compatible bundles.

<CardGroup cols={2}>
  <Card title="Plugin system" href="/tools/plugin">
    End-user guide for installing, enabling, and troubleshooting plugins.
  </Card>
  <Card title="Manage plugins" href="/plugins/manage-plugins">
    Quick examples for install, list, update, uninstall, and publishing.
  </Card>
  <Card title="Plugin bundles" href="/plugins/bundles">
    Bundle compatibility model.
  </Card>
  <Card title="Plugin manifest" href="/plugins/manifest">
    Manifest fields and config schema.
  </Card>
  <Card title="Security" href="/gateway/security">
    Security hardening for plugin installs.
  </Card>
</CardGroup>

## Commands

```bash
openclaw plugins list [--enabled] [--verbose] [--json]
openclaw plugins search <query> [--limit <n>] [--json]
openclaw plugins install <path-or-spec> [--link] [--force] [--pin] [--no-enable] [--accept-capabilities] [--acknowledge-install-policy-warning] [--marketplace <source>]
openclaw plugins inspect <id> [--runtime] [--json]
openclaw plugins inspect --all [--runtime] [--json]
openclaw plugins info <id>                    # alias for inspect
openclaw plugins enable <ids...> [--accept-capabilities]
openclaw plugins disable <ids...>
openclaw plugins reload <ids...> [--wait] [--accept-capabilities] [--json]
openclaw plugins uninstall <ids...> [--dry-run] [--keep-files] [--force]
openclaw plugins update <ids-or-npm-specs...> | --all [--dry-run]
openclaw plugins registry [--refresh] [--json]
openclaw plugins doctor [--json]
openclaw plugins init <id> [--name <name>] [--type tool|provider|feature] [--directory <path>]
openclaw plugins build [--root <path>] [--entry <path>] [--check] [--json]
openclaw plugins validate [--root <path>] [--entry <path>] [--json]
openclaw plugins lint [--root <path>] [--json]
openclaw plugins pack [--root <path>] [--out <file.tgz>] [--json]
openclaw plugins marketplace entries [--offline] [--feed-profile <name>] [--json]
openclaw plugins marketplace list <source> [--json]
openclaw plugins marketplace refresh [--feed-profile <name>] [--expected-sha256 <sha256>] [--json]
```

Plugin IDs are case-insensitive. These commands work while the Gateway runs. Stop the Gateway first for `plugins update` (except `--dry-run`), `plugins registry --refresh`, and marketplace feed refreshes.

If a command says that the result is unknown, run `openclaw plugins list` before you retry. If the database is in maintenance, wait and retry.

To see why a command is slow, set `OPENCLAW_PLUGIN_LIFECYCLE_TRACE=1`. It prints timings to stderr. See [Debugging](/help/debugging#plugin-lifecycle-trace).

<Note>
In Nix mode (`OPENCLAW_NIX_MODE=1`), `install`, `update`, `uninstall`, `enable`, and `disable` refuse to run. Change plugins in the Nix source (`programs.openclaw.config` or `instances.<name>.config` for nix-openclaw), then rebuild. See the [Quick Start](https://github.com/openclaw/nix-openclaw#quick-start).
</Note>

Bundled plugins ship with OpenClaw. Many are enabled by default, mostly model and speech providers. Enabled does not mean in use: a provider works only after you configure it, and most need credentials.

`plugins list` shows `Format: openclaw` for native plugins and `Format: bundle` for compatible bundles (`agent`, `codex`, `claude`, or `cursor`).

## Plugins pages

- <a id="author" /><a id="feature-scaffold-and-artifacts" /><a id="provider-scaffold" />[Author plugins](/cli/plugins/authoring): create, build, validate, and pack a plugin.
- <a id="install" /><a id="config-includes-and-invalid-config-repair" /><a id="force-confirmation-and-reinstall-vs-update" /><a id="pin-scope" /><a id="acknowledge-install-policy-warning" /><a id="clawhub-security-audit" /><a id="hook-packs-and-npm-specs" /><a id="git-repositories" /><a id="archives" /><a id="marketplace-shorthand" /><a id="marketplace-sources" /><a id="remote-marketplace-rules" />[Install plugins](/cli/plugins/install): install from ClawHub, npm, git, a path, an archive, or a marketplace.
- <a id="list" /><a id="param-enabled" /><a id="param-verbose" /><a id="param-json" /><a id="plugin-index" />[List installed plugins](/cli/plugins/list): see what is installed and search ClawHub.
- <a id="reload" /><a id="uninstall" /><a id="update" /><a id="resolving-plugin-id-vs-npm-spec" /><a id="beta-channel-updates" /><a id="existing-plugin-source-choices" /><a id="version-checks-and-integrity-drift" /><a id="acknowledge-install-policy-warning-on-update" /><a id="clawhub-security-audit-on-update" />[Uninstall and update plugins](/cli/plugins/uninstall-and-update): remove, reload, or update a plugin.
- <a id="inspect" /><a id="doctor" /><a id="registry" />[Inspect and diagnose plugins](/cli/plugins/inspect-and-diagnose): see what a plugin registers and why it fails to load.
- <a id="marketplace" />[Marketplace feeds](/cli/plugins/marketplace): browse and refresh marketplaces.

## Related

- [Runtime compatibility lint](/plugins/runtime-compatibility)
- [Building plugins](/plugins/building-plugins)
- [CLI reference](/cli)
- [ClawHub](/clawhub)
- [ClawHub CLI](/clawhub/cli) - standalone registry commands
- [ClawHub publishing](/clawhub/publishing) - owners, scopes, and release review
