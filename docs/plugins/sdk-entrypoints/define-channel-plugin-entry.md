---
summary: "The channel entry helper, its mode-gated callbacks, and CLI registration"
title: "Plugin SDK defineChannelPluginEntry helper"
sidebarTitle: "defineChannelPluginEntry"
read_when:
  - You are writing a messaging channel plugin
  - You need to know which callback runs in which registration mode
  - You are registering plugin-owned root CLI commands
---

Part of the [Plugin entry points](/plugins/sdk-entrypoints) reference.

## `defineChannelPluginEntry`

**Import:** `openclaw/plugin-sdk/channel-core`

Wraps `definePluginEntry` for messaging channels. It calls
`api.registerChannel({ plugin })` for you and runs each callback only in the
registration modes that need it.

```typescript
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";

export default defineChannelPluginEntry({
  id: "my-channel",
  name: "My Channel",
  description: "Short summary",
  plugin: myChannelPlugin,
  setRuntime: setMyRuntime,
  registerCliMetadata(api) {
    api.registerCli(/* ... */);
  },
  registerFull(api) {
    api.registerGatewayMethod(/* ... */);
  },
  registerCapabilities(api) {
    api.registerTranscriptSourceProvider(/* ... */);
  },
});
```

| Field                  | Type                                                             | Required | Default             |
| ---------------------- | ---------------------------------------------------------------- | -------- | ------------------- |
| `id`                   | `string`                                                         | Yes      | -                   |
| `name`                 | `string`                                                         | Yes      | -                   |
| `description`          | `string`                                                         | Yes      | -                   |
| `plugin`               | `ChannelPlugin`                                                  | Yes      | -                   |
| `configSchema`         | `OpenClawPluginConfigSchema \| () => OpenClawPluginConfigSchema` | No       | Empty object schema |
| `setRuntime`           | `(runtime: PluginRuntime) => void`                               | No       | -                   |
| `registerCliMetadata`  | `(api: OpenClawPluginApi) => void`                               | No       | -                   |
| `registerFull`         | `(api: OpenClawPluginApi) => void`                               | No       | -                   |
| `registerCapabilities` | `(api: OpenClawPluginApi) => void`                               | No       | -                   |

Callbacks run per [registration mode](/plugins/sdk-entrypoints/registration-mode#registration-mode):

| Callback               | Runs in                                                   | Use it for                                                                 |
| ---------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------- |
| `setRuntime`           | Every mode except `"cli-metadata"` and `"tool-discovery"` | Storing the runtime reference, typically via `createPluginRuntimeStore`    |
| `registerCliMetadata`  | `"cli-metadata"`, `"discovery"`, `"full"`                 | Channel-owned CLI descriptors                                              |
| `registerFull`         | `"full"`, `"tool-discovery"`                              | Tools and runtime-only work                                                |
| `registerCapabilities` | `"discovery"`, `"full"`, `"tool-discovery"`               | Inert capability providers, without sockets, clients, workers, or services |

- In `"tool-discovery"`, OpenClaw skips `registerChannel` and `setRuntime`. It
  calls `registerFull`, then `registerCapabilities`.
- Discovery can import your plugin entry and channel module. Keep top-level
  imports free of side effects.
- `configSchema` can be a function. It runs once, on first access.

### CLI registration

- Use `api.registerCli(..., { descriptors: [...] })` for root CLI commands that
  load lazily but still appear in root help. Cover every top-level command the
  registrar exposes. `commands` alone loads the plugin eagerly.
- Declare the same name, description, and subcommand marker in the manifest's
  `cliCommands` field so root help does not import plugin code.
- Descriptor names use letters, numbers, hyphens, and underscores, and start
  with a letter or number. OpenClaw rejects other names.
- Root descriptors may define a synchronous, pure
  `machineOutput({ argv, stdoutIsTTY })` resolver for JSON, JSONL, or other
  machine-readable stdout that is not selected solely by `--json`. Parse command
  tokens with `getRootOptionAwareCommandPath` from
  `openclaw/plugin-sdk/cli-argv`. Meeting runtime shells accept that descriptor
  through `cli.descriptor`. Nested descriptors do not support `machineOutput`.
- Keep the descriptor in a lightweight module that both `cli-metadata.ts` and
  full registration import. Do not import runtime barrels there.
- Use `api.registerNodeCliFeature(...)` for paired-node commands under
  `openclaw nodes`. It equals
  `registerCli(registrar, { parentPath: ["nodes"], ... })`.
- For other nested commands, add `parentPath` and register on the `program`
  passed to the registrar. It is already the parent command.
- Give gateway RPC methods a plugin-specific prefix. The core namespaces
  `config.*`, `exec.approvals.*`, `wizard.*`, and `update.*` always require
  `operator.admin`.
