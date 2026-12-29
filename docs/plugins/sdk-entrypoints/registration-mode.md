---
summary: "How api.registrationMode reports the load mode and what to register in each"
title: "Plugin SDK registration mode"
sidebarTitle: "Registration mode"
read_when:
  - You need to know what to register in each registration mode
  - You are handling cli-metadata, discovery, or setup-runtime loads
---

Part of the [Plugin entry points](/plugins/sdk-entrypoints) reference.

## Registration mode

`api.registrationMode` tells your plugin how it was loaded:

| Mode               | When                                               | Runtime     | What to register                                                                                                |
| ------------------ | -------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------- |
| `"full"`           | Normal gateway startup                             | Live        | Everything                                                                                                      |
| `"discovery"`      | Read-only capability discovery                     | Live        | Channel registration, static CLI descriptors, and inert providers; skip sockets, workers, clients, and services |
| `"tool-discovery"` | Scoped load to list or run specific plugins' tools | Live        | Capability/tool registration only; no channel activation                                                        |
| `"setup-only"`     | Disabled/unconfigured channel                      | Unavailable | Channel registration only                                                                                       |
| `"setup-runtime"`  | Setup flow with runtime available                  | Live        | Channel registration plus only the lightweight runtime needed during setup                                      |
| `"cli-metadata"`   | Root help / CLI metadata capture                   | Unavailable | CLI descriptors only                                                                                            |
| `"memory-backend"` | Opted-in memory plugin that does not own the slot  | Live        | `registerMemoryCapability({ providerRuntime })` only; every other registration is ignored                       |

`"memory-backend"` loads a memory plugin as a passive
[memory backend](/plugins/sdk-overview/memory-and-context#memory-backends) for
the selected slot owner. Its services never start, so the provider runtime must
initialize lazily.

In `"cli-metadata"` and `"setup-only"` modes, using a runtime capability throws an
error that names the plugin and mode. Move runtime access out of `register()`, or
declare root commands in the manifest's `cliCommands`.

While a plugin state migration is pending, OpenClaw loads neither the normal nor
the `"cli-metadata"` entry. To offer recovery commands then, declare a
[Doctor recovery CLI subtree](/plugins/manifest/surfaces#explicit-recovery-cli-subtrees).
Its `registerRecoveryCli` export receives a mounted Commander subtree and narrow
Doctor state context. Only register handlers there, and recover on an explicit
command with user consent.

`defineChannelPluginEntry` handles this split automatically. If you use
`definePluginEntry` for a channel, check the mode yourself:

```typescript
register(api) {
  if (
    api.registrationMode === "cli-metadata" ||
    api.registrationMode === "discovery" ||
    api.registrationMode === "full"
  ) {
    api.registerCli(/* ... */);
    if (api.registrationMode === "cli-metadata") return;
  }

  if (api.registrationMode === "tool-discovery") {
    // Register capability-only surfaces (providers/tools), no channel.
    return;
  }

  api.registerChannel({ plugin: myPlugin });
  if (api.registrationMode !== "full") return;

  // Heavy runtime-only registrations
  api.registerService(/* ... */);
}
```

Long-lived services may emit small invalidation or lifecycle events through
their service context:

```typescript
api.registerService({
  id: "index-events",
  start(ctx) {
    ctx.gatewayEvents?.emit("changed", { revision: 1 }, { scope: "operator.read" });
  },
});
```

Clients receive this as `plugin.<plugin-id>.changed`. Event names are one
lowercase segment, payloads must be bounded JSON, and the scope must be
`operator.read`, `operator.write`, or `operator.admin`. The emitter works only
while the service runs. Send a version or invalidation notice, not full records,
and let clients reread state through your scoped Gateway methods.

Discovery can evaluate your plugin entry and channel module. At top level, do not
open network clients, listeners, or databases, start subprocesses or workers, or
read credentials.

`"setup-runtime"` suits channel registration, setup-safe HTTP routes and gateway
methods, and delegated setup helpers. Keep background services, CLI registrars,
and provider or client SDK startup in `"full"`.
