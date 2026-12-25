---
summary: "Set up Codex Computer Use for Codex-mode OpenClaw agents"
title: "Codex Computer Use"
read_when:
  - You want Codex-mode OpenClaw agents to use Codex Computer Use
  - You are deciding between Codex Computer Use, PeekabooBridge, and direct cua-driver MCP
  - You are configuring computerUse for the bundled Codex plugin
  - You are troubleshooting /codex computer-use status or install
---

Computer Use is a Codex-native MCP plugin for local macOS desktop control. The bundled `codex` plugin finds or installs it and checks that its MCP server is available. Codex runs the desktop actions and applies its own permissions.

This page assumes OpenClaw already uses the native [Codex harness](/plugins/codex-harness).

## Choose a desktop-control path

| You want                                                                 | Use                                                                                                                                    |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Codex app-server to own MCP installation, permissions, and tool calls    | This page                                                                                                                              |
| The same agent contract to control a paired Mac, wherever the agent runs | The built-in [computer tool](/nodes/computer-use#windows-and-linux-experimental-direct-sdk), which also covers Windows and Linux nodes |
| OpenClaw.app to lend its macOS permissions to the `peekaboo` CLI         | [Peekaboo bridge](/platforms/mac/peekaboo)                                                                                             |
| The CUA driver as a normal OpenClaw MCP server                           | [Direct cua-driver MCP](#direct-cua-driver-mcp)                                                                                        |
| An agent to use an iPhone's camera, screen, location, or talk commands   | [iOS app](/platforms/ios)                                                                                                              |

<a id="openclaw-app-and-peekaboo" />
<a id="openclawapp-and-peekaboo" />
<a id="ios-app" />

These are separate. PeekabooBridge and the iOS app do not install, proxy, or call Codex Computer Use.

## Direct cua-driver MCP

After installing `cua-driver`, ask it for the OpenClaw command:

```bash
cua-driver mcp-config --client openclaw
```

or register the stdio server directly:

```bash
openclaw mcp set cua-driver '{"command":"cua-driver","args":["mcp"]}'
```

CUA's driver ships prerelease builds for macOS, Windows (x64 and ARM64), and Linux (x64 and ARM64, preview tier). It needs the local OS permissions its app prompts for, such as Accessibility and Screen Recording on macOS. OpenClaw does not install it or grant those permissions.

## Quick setup

Set `autoInstall: true` to opt in and let OpenClaw install or re-enable Computer Use before a turn. An empty Computer Use block leaves it disabled. An explicit `enabled: false` overrides `autoInstall`.

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          computerUse: {
            autoInstall: true,
          },
        },
      },
    },
  },
  agents: {
    defaults: {
      model: "openai/gpt-6-astra",
    },
  },
}
```

After changing Computer Use config, use `/new` or `/reset` in the affected chat if a Codex thread has already started.

With this config:

- OpenClaw checks Computer Use before each Codex-mode turn that has the native Codex tools. Normal turns can install or re-enable the plugin from a marketplace Codex has already discovered. Side questions require the plugin to be ready. If the MCP server is unavailable, the turn fails before the thread starts.
- Turns without native tools, such as turns in an active [OpenClaw sandbox](/plugins/codex-harness/approval-and-sandbox#approval-and-sandbox-modes), skip the check and install. Skipping does not disable a Computer Use plugin already installed in the Codex home.
- For isolated agent homes, OpenClaw also installs the signed Computer Use service app from your desktop app and verifies its signature. It does not change user-scoped homes or an explicit `CODEX_HOME`.

### Readiness checks

By default, startup checks only that the plugin and its tools are installed. It does not prove that the desktop bridge answers.

| To                                                       | Do                                                 |
| -------------------------------------------------------- | -------------------------------------------------- |
| Test live desktop access once                            | Run `/codex computer-use status`                   |
| Test it periodically                                     | Set `enabled: true` and `healthCheckEnabled: true` |
| Require a successful live test before each thread starts | Set `strictReadiness: true`                        |

Live checks call `list_apps`, or `await cua.listApps();` on newer servers that expose `js`. A strict readiness failure is not retried on other Codex models; a fallback that uses another harness can still run.

### Desktop app selection and updates

On macOS, Computer Use prefers `ChatGPT.app`, then `Codex.app`, so that the app holding your macOS permissions owns desktop control. Without a desktop app, OpenClaw uses its managed Codex binary. `appServer.command` or `OPENCLAW_CODEX_APP_SERVER_BIN` overrides this selection.

When a standard desktop app updates, new turns use the new version. Restart the Gateway if an update is not picked up, after you replace a custom executable, or after you change native Codex plugin config outside the Gateway. Then start a new chat.

### Unified Computer Use

Newer desktop builds replace the `computer-use` plugin with `unified-computer-use` and its `cua_repl` server. OpenClaw follows the replacement automatically for the default plugin and server names. It exposes desktop app discovery and control, not the desktop app's browser sessions.

Automatic replacement does not happen when:

- You set a custom plugin, server, or marketplace.
- `computer-use@openai-bundled` is disabled in native Codex config. An owner can still run `/codex computer-use install`, which installs the replacement without clearing that setting. Enable the plugin in Codex config to resume automatic replacement.
- Native Codex config has an `mcp_servers.computer-use` entry or a tool policy for the legacy plugin. Update that policy before selecting the unified server.

Native MCP policy, tool restrictions, and macOS permissions always apply.

## Commands

Run these in any chat where `/codex` commands are available. They are not `openclaw codex ...` CLI subcommands. Only an owner or an `operator.admin` Gateway client can run them.

```text
/codex computer-use status
/codex computer-use install
/codex computer-use install --source <marketplace-source>
/codex computer-use install --marketplace-path <path>
/codex computer-use install --marketplace <name>
```

| Command            | Effect                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status` (default) | Read-only. Reports plugin, MCP server, and tool names, and runs a live check on the host desktop. Can report disabled after a one-off install if no config opts in. |
| `install`          | Enables Codex plugin support, adds a marketplace source if given, installs or re-enables the plugin, reloads MCP servers, and verifies the tools.                   |

`install` does not accept `--plugin`, `--server`, or `--mcp-server`. Set `computerUse.pluginName` and `computerUse.mcpServerName` instead.

## Marketplace choices

| Field               | Use when                                                   | Works with                                  |
| ------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| None                | Codex already knows a marketplace that contains the plugin | Explicit install and `autoInstall`          |
| `marketplaceSource` | Codex should add a new source                              | Explicit `/codex computer-use install` only |
| `marketplacePath`   | You know the local marketplace file path                   | Explicit install and `autoInstall`          |
| `marketplaceName`   | You want one registered marketplace                        | Explicit install and `autoInstall`          |

A fresh Codex home may need time to seed its marketplaces, so install waits up to `marketplaceDiscoveryTimeoutMs` (default 60 seconds).

If several known marketplaces contain Computer Use, OpenClaw prefers `openai-bundled`, then `openai-curated`, then `local`. For other ambiguous matches, set `marketplaceName` or `marketplacePath`.

## Bundled macOS marketplace

Desktop builds bundle Computer Use here:

```text
/Applications/ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/computer-use
/Applications/Codex.app/Contents/Resources/plugins/openai-bundled/plugins/computer-use
```

With `autoInstall`, if no marketplace containing `computer-use` is registered, OpenClaw uses the first valid bundle through a managed wrapper at `$CODEX_HOME/.tmp/bundled-marketplaces/openai-bundled`. Do not add the `/Applications/.../openai-bundled` root yourself under the reserved `openai-bundled` name.

For a nonstandard Codex app path, run `/codex computer-use install --source <marketplace-root>` once, or set `computerUse.marketplacePath` to a marketplace file. Use `--marketplace-path` only for the marketplace JSON file, not the bundle root.

### Shared plugin cache

By default (`pluginCacheMode: "independent"`), OpenClaw does not manage the Codex home's plugin cache. `pluginCacheMode: "shared"` copies the bundled plugin into that cache before app-server startup and refreshes it when the desktop bundle changes. Setting `marketplaceName` or `marketplacePath` turns this off.

## Remote marketplaces

`/codex computer-use install` can install or re-enable a discovered remote plugin, and `autoInstall` can use a remote marketplace Codex has already discovered.

## Configuration reference

Set these under `plugins.entries.codex.config.computerUse`. Each environment variable applies only when its config key is unset and starts with `OPENCLAW_CODEX_COMPUTER_USE`.

If you omit `enabled` and leave `OPENCLAW_CODEX_COMPUTER_USE` unset, OpenClaw turns on Computer Use when you set `autoInstall: true` or specify `marketplaceSource`, `marketplacePath`, `marketplaceName`, `pluginName` or `mcpServerName`. Setting `healthCheckEnabled: true` alone doesn't turn it on.

| Field                           | Default        | Meaning                                                                        |
| ------------------------------- | -------------- | ------------------------------------------------------------------------------ |
| `enabled`                       | inferred       | Set `enabled: true` to turn on Computer Use.                                   |
| `autoInstall`                   | false          | Provision the native client and install or re-enable the plugin at turn start. |
| `marketplaceDiscoveryTimeoutMs` | 60000          | How long install waits for marketplace discovery.                              |
| `liveTestTimeoutMs`             | 60000          | Timeout for the temporary readiness thread and its cleanup.                    |
| `toolCallTimeoutMs`             | 60000          | Timeout for the readiness tool call.                                           |
| `healthCheckEnabled`            | false          | Run periodic checks while the app-server client is active.                     |
| `healthCheckIntervalMinutes`    | 60             | 30, 60, 120, or 240.                                                           |
| `pluginCacheMode`               | `independent`  | `shared` refreshes the Codex-home cache from the desktop bundle.               |
| `strictReadiness`               | false          | Run a live check at startup and stop if it fails.                              |
| `autoRepair`                    | false          | Reload the Codex-owned MCP runtime and retry a failed check once.              |
| `marketplaceSource`             | unset          | Source passed to Codex app-server `marketplace/add`.                           |
| `marketplacePath`               | unset          | Local marketplace file path containing the plugin.                             |
| `marketplaceName`               | unset          | Registered marketplace name to select.                                         |
| `pluginName`                    | `computer-use` | Marketplace plugin name.                                                       |
| `mcpServerName`                 | `computer-use` | MCP server name exposed by the plugin.                                         |

| Field                           | Env var                                                        |
| ------------------------------- | -------------------------------------------------------------- |
| `enabled`                       | `OPENCLAW_CODEX_COMPUTER_USE`                                  |
| `autoInstall`                   | `OPENCLAW_CODEX_COMPUTER_USE_AUTO_INSTALL`                     |
| `marketplaceDiscoveryTimeoutMs` | `OPENCLAW_CODEX_COMPUTER_USE_MARKETPLACE_DISCOVERY_TIMEOUT_MS` |
| `liveTestTimeoutMs`             | `OPENCLAW_CODEX_COMPUTER_USE_LIVE_TEST_TIMEOUT_MS`             |
| `toolCallTimeoutMs`             | `OPENCLAW_CODEX_COMPUTER_USE_TOOL_CALL_TIMEOUT_MS`             |
| `healthCheckEnabled`            | `OPENCLAW_CODEX_COMPUTER_USE_HEALTH_CHECK_ENABLED`             |
| `healthCheckIntervalMinutes`    | `OPENCLAW_CODEX_COMPUTER_USE_HEALTH_CHECK_INTERVAL_MINUTES`    |
| `pluginCacheMode`               | `OPENCLAW_CODEX_COMPUTER_USE_PLUGIN_CACHE_MODE`                |
| `strictReadiness`               | `OPENCLAW_CODEX_COMPUTER_USE_STRICT_READINESS`                 |
| `autoRepair`                    | `OPENCLAW_CODEX_COMPUTER_USE_AUTO_REPAIR`                      |
| `marketplaceSource`             | `OPENCLAW_CODEX_COMPUTER_USE_MARKETPLACE_SOURCE`               |
| `marketplacePath`               | `OPENCLAW_CODEX_COMPUTER_USE_MARKETPLACE_PATH`                 |
| `marketplaceName`               | `OPENCLAW_CODEX_COMPUTER_USE_MARKETPLACE_NAME`                 |
| `pluginName`                    | `OPENCLAW_CODEX_COMPUTER_USE_PLUGIN_NAME`                      |
| `mcpServerName`                 | `OPENCLAW_CODEX_COMPUTER_USE_MCP_SERVER_NAME`                  |

## What OpenClaw checks

Chat output shows the plugin and MCP server state, marketplace, available tools, and one of these reasons:

| Reason                 | Meaning                                                                              | Next step                                                               |
| ---------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `ready`                | Plugin and MCP tools are available.                                                  | Start the Codex-mode turn.                                              |
| `disabled`             | `computerUse.enabled` resolved to false.                                             | Set `enabled: true` under `computerUse`.                                |
| `marketplace_missing`  | No matching marketplace.                                                             | Configure source, path, or marketplace name.                            |
| `plugin_not_installed` | The plugin is not installed.                                                         | Run install or enable `autoInstall`.                                    |
| `plugin_disabled`      | Native policy disables the plugin or its replacement. Installation may be unchecked. | Have an owner run install, or enable the legacy plugin in Codex config. |
| `mcp_missing`          | The plugin is enabled but its MCP server is unavailable.                             | Check Codex Computer Use and OS permissions.                            |
| `check_failed`         | An app-server request failed.                                                        | Check app-server connectivity and logs.                                 |
| `auto_install_blocked` | Turn-start setup would need to add a new source.                                     | Run explicit install first.                                             |

## macOS permissions

If Computer Use is installed but its MCP server is unavailable, verify that:

- Codex app-server runs on the host whose desktop you want to control, in a session that can access that desktop.
- The plugin is enabled in Codex config and its MCP server appears in Codex MCP status.
- macOS has granted the required permissions to the desktop-control app.

## Troubleshooting

**Not installed, or installed but disabled.** Run `/codex computer-use install`. If no marketplace is found, pass `--source` or `--marketplace-path`.

**A discovered remote plugin cannot be installed.** Confirm that Codex reports the marketplace and the plugin's remote ID, then run install again.

**The MCP server is unavailable.** Run install once to reload MCP servers. If that fails, fix the Codex Computer Use app, its MCP status, or macOS permissions.

**A check times out on `computer-use.list_apps` or `cua_repl.js`.** The local Computer Use bridge did not answer. Restart Codex Computer Use, relaunch Codex Desktop if needed, then retry in a fresh session. If the host used an older managed app-server, refresh the plugin from the desktop bundle (use the `Codex.app` path for standalone Codex installs):

```text
/codex computer-use install --source /Applications/ChatGPT.app/Contents/Resources/plugins/openai-bundled
```

**A tool says `Native hook relay unavailable`.** Start a fresh session with `/new` or `/reset`. If it works once and then fails again, restart the Codex app-server or the Gateway, then retry in a fresh session.

**Turn-start auto-install refuses a source.** This is intentional. Run `/codex computer-use install --source <marketplace-source>` once; later turns can then use the discovered marketplace.

## Related

- [Codex harness](/plugins/codex-harness)
- [Peekaboo bridge](/platforms/mac/peekaboo)
- [iOS app](/platforms/ios)
