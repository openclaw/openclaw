---
summary: "Import map, registration API reference, and SDK architecture"
title: "Plugin SDK overview"
sidebarTitle: "Plugin SDK overview"
read_when:
  - You need to know which SDK subpath to import from
  - You want a reference for all registration methods on OpenClawPluginApi
  - You are looking up a specific SDK export
---

The plugin SDK is the typed contract between plugins and core. This page is the
reference for **what to import** and **what you can register**.

<Note>
  This page is for plugin authors using `openclaw/plugin-sdk/*` inside
  OpenClaw. For external apps, scripts, dashboards, CI jobs, and IDE extensions
  that want to run agents through the Gateway, use
  [Gateway integrations for external apps](/gateway/external-apps) instead.
</Note>

<Tip>
Looking for a how-to guide instead? Start with [Building plugins](/plugins/building-plugins). Use [Channel plugins](/plugins/sdk-channel-plugins) for channels, [Provider plugins](/plugins/sdk-provider-plugins) for model providers, [CLI backend plugins](/plugins/cli-backend-plugins) for local AI CLI backends, [Agent harness plugins](/plugins/sdk-agent-harness) for native agent executors, and [Plugin hooks](/plugins/hooks) for tool or lifecycle hooks.
</Tip>

## API stability

All OpenClaw plugin APIs are **experimental** and can change between releases.
This includes every `openclaw/plugin-sdk/*` subpath, registration and runtime API,
channel and provider contract, hook, and native Control UI API.

Pin the OpenClaw version you use to develop and deploy your plugin. Test each host
version you declare compatible, and set package compatibility ranges from those
versions. Documented
[compatibility windows and upgrade migrations](/plugins/compatibility) still apply.

<a id="what-each-page-covers" />

## Registration API

The `register(api)` callback receives an `OpenClawPluginApi` object. Each group of
registration methods has its own page:

| Group                                                                                       | What it registers                                                     |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [Capability registration](/plugins/sdk-overview/capabilities#capability-registration)       | Inference, media, search, transcript, worker, and embedding providers |
| [Tools and commands](/plugins/sdk-overview/tools-and-commands#tools-and-commands)           | Agent tools, custom commands, node-host commands, widget presenters   |
| [Infrastructure](/plugins/sdk-overview/infrastructure#infrastructure)                       | Hooks, HTTP routes, Gateway methods, CLI, services, migrations        |
| [Host hooks](/plugins/sdk-overview/host-hooks#host-hooks-for-workflow-plugins)              | Session extensions, trusted tool policies, Control UI descriptors     |
| [CLI and discovery](/plugins/sdk-overview/cli-and-discovery#gateway-discovery-registration) | Gateway discovery advertisers, CLI registrars, CLI backends           |
| [Exclusive slots](/plugins/sdk-overview/memory-and-context#exclusive-slots)                 | Context engine and memory capability, one active at a time            |
| [Events and lifecycle](/plugins/sdk-overview/events-and-hooks#events-and-lifecycle)         | Typed lifecycle hooks and conversation binding callbacks              |

For which subpath to import from, see [Imports and module layout](/plugins/sdk-overview/imports).
To turn off browser code from user-installed plugins, see the
[native UI opt-out](/plugins/feature-plugins#enable-custom-plugin-ui).

### Session discussion provider

Plugins that provide an external team-chat surface for a session can register
the single process-wide provider exported by
`openclaw/plugin-sdk/session-discussion`. Its `info({ sessionKey })` method
reports whether a discussion is unavailable, ready to open, or already open;
`open({ sessionKey })` creates or resolves the discussion and returns its embed
and external URLs. Registering another provider replaces the current provider.

### API object fields

| Field                    | Type                      | Description                                                                                                  |
| ------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `api.id`                 | `string`                  | Plugin id                                                                                                    |
| `api.name`               | `string`                  | Display name                                                                                                 |
| `api.version`            | `string?`                 | Plugin version (optional)                                                                                    |
| `api.description`        | `string?`                 | Plugin description (optional)                                                                                |
| `api.source`             | `string`                  | Plugin source path                                                                                           |
| `api.runtimeSource`      | `string?`                 | Selected runtime entrypoint path, when the loader has selected a runtime artifact                            |
| `api.rootDir`            | `string?`                 | Plugin root directory (optional)                                                                             |
| `api.config`             | `OpenClawConfig`          | Current config snapshot (active in-memory runtime snapshot when available)                                   |
| `api.pluginConfig`       | `Record<string, unknown>` | Plugin-specific config from `plugins.entries.<id>.config`                                                    |
| `api.runtime`            | `PluginRuntime`           | [Runtime helpers](/plugins/sdk-runtime)                                                                      |
| `api.logger`             | `PluginLogger`            | Scoped logger (`debug`, `info`, `warn`, `error`)                                                             |
| `api.metrics`            | `{ register }?`           | [Plugin metrics](/gateway/prometheus#plugin-metric-families), if the operator allows metrics for this plugin |
| `api.registrationMode`   | `PluginRegistrationMode`  | Current load mode; `"setup-runtime"` is the lightweight setup flow with runtime available                    |
| `api.resolvePath(input)` | `(string) => string`      | Resolve path relative to plugin root                                                                         |

Use `api.runtimeSource` to locate private modules beside the selected runtime
entrypoint. `api.source` and `api.rootDir` describe where the plugin was
discovered, which can differ. `runtimeSource` is absent when no runtime artifact
was selected.

## Where each section moved

These links keep older anchors working:

- <a id="import-convention" />[Import convention](/plugins/sdk-overview/imports#import-convention)
- <a id="subpath-reference" />[Subpath reference](/plugins/sdk-overview/imports#subpath-reference)
- <a id="capability-registration" />[Capability registration](/plugins/sdk-overview/capabilities#capability-registration)
- <a id="tools-and-commands" />[Tools and commands](/plugins/sdk-overview/tools-and-commands#tools-and-commands)
- <a id="infrastructure" />[Infrastructure](/plugins/sdk-overview/infrastructure#infrastructure)
- <a id="file-watch-capacity-errors" />[File-watch capacity errors](/plugins/sdk-overview/infrastructure#file-watch-capacity-errors)
- <a id="sqlite-write-admission" />[SQLite write admission](/plugins/sdk-overview/infrastructure#sqlite-write-admission)
- <a id="webhook-body-rejection" />[Webhook body rejection](/plugins/sdk-overview/infrastructure#webhook-body-rejection)
- <a id="post-ack-webhook-work" />[Post-ack webhook work](/plugins/sdk-overview/infrastructure#post-ack-webhook-work)
- <a id="requester-scoped-mcp-connections" />[Requester-scoped MCP connections](/plugins/sdk-overview/infrastructure#requester-scoped-mcp-connections)
- <a id="host-hooks-for-workflow-plugins" />[Host hooks for workflow plugins](/plugins/sdk-overview/host-hooks#host-hooks-for-workflow-plugins)
- <a id="when-to-use-tool-result-middleware" />[When to use tool-result middleware](/plugins/sdk-overview/host-hooks#when-to-use-tool-result-middleware)
- <a id="gateway-discovery-registration" />[Gateway discovery registration](/plugins/sdk-overview/cli-and-discovery#gateway-discovery-registration)
- <a id="cli-registration-metadata" />[CLI registration metadata](/plugins/sdk-overview/cli-and-discovery#cli-registration-metadata)
- <a id="cli-backend-registration" />[CLI backend registration](/plugins/sdk-overview/cli-and-discovery#cli-backend-registration)
- <a id="exclusive-slots" />[Exclusive slots](/plugins/sdk-overview/memory-and-context#exclusive-slots)
- <a id="memory-embedding-adapters" />[Memory embedding adapters](/plugins/sdk-overview/memory-and-context#memory-embedding-adapters)
- <a id="events-and-lifecycle" />[Events and lifecycle](/plugins/sdk-overview/events-and-hooks#events-and-lifecycle)
- <a id="hook-decision-semantics" />[Hook decision semantics](/plugins/sdk-overview/events-and-hooks#hook-decision-semantics)
- <a id="internal-module-convention" />[Internal module convention](/plugins/sdk-overview/imports#internal-module-convention)

## Docked link readers

See [docked link readers](/plugins/sdk-overview/host-hooks#docked-link-readers) for passive documents beside chat.

## Related

<CardGroup cols={2}>
  <Card title="Entry points" icon="door-open" href="/plugins/sdk-entrypoints">
    `definePluginEntry` and `defineChannelPluginEntry` options.
  </Card>
  <Card title="Runtime helpers" icon="gears" href="/plugins/sdk-runtime">
    Full `api.runtime` namespace reference.
  </Card>
  <Card title="Setup and config" icon="sliders" href="/plugins/sdk-setup">
    Packaging, manifests, and config schemas.
  </Card>
  <Card title="Testing" icon="vial" href="/plugins/sdk-testing">
    Test utilities and lint rules.
  </Card>
  <Card title="SDK migration" icon="arrows-turn-right" href="/plugins/sdk-migration">
    Migrating from deprecated surfaces.
  </Card>
  <Card title="Plugin internals" icon="diagram-project" href="/plugins/architecture">
    Deep architecture and capability model.
  </Card>
</CardGroup>
