---
summary: "Native Codex session discovery and agent-facing supervision settings"
read_when:
  - You are enabling or disabling native Codex session discovery
  - You need the supervision config fields and endpoint fields
  - You are registering additional local Codex homes
title: "Codex session catalog and supervision"
sidebarTitle: "Supervision"
---

Settings for the native session list in the sidebar and for agent access to those sessions. For day-to-day use, see [Codex supervision](/plugins/codex-supervision). Part of the [Codex harness](/plugins/codex-harness) guide.

## Supervision

### Session catalog

The sidebar lists non-archived Codex sessions from the Gateway computer and eligible paired nodes. It covers the Gateway's Codex home (`CODEX_HOME` or `~/.codex`) and the home of each agent. New installs start with it off; turn it on in [Session sources](/web/control-ui/settings#session-sources) or set `enabled: true`. To turn it off:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: { sessionCatalog: { enabled: false } },
      },
    },
  },
}
```

To add a Codex home that OpenClaw doesn't know about:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          sessionCatalog: {
            homes: [
              "/path/to/additional-codex-home",
              { path: "/path/to/review-codex-home", label: "Review sessions" },
            ],
          },
        },
      },
    },
  },
}
```

- Each home appears as `Local Codex · <label>`. Without `label`, the directory name is used. You can view, continue, and archive its sessions.
- The directory must exist. Duplicates are removed. The catalog holds up to 100 homes, and automatic homes come first.
- `homes` needs the stdio transport; Unix and WebSocket reject it with an error.
- Changes apply without a Gateway restart in the default hybrid reload mode.
- [New terminal sessions](/web/control-ui/sessions-and-sidebar#start-a-native-coding-cli) use the primary `Local Codex` home or a paired node, not an added home.

The catalog and its chats use a separate supervision connection. Without explicit `appServer` connection settings, that is managed stdio with your user Codex home. Explicit settings apply to it too. If that connection changes or is disabled, existing supervised chats stop with an error.

### Agent tools

`supervision` controls what agents can do with native sessions. It doesn't affect what you can do in the Control UI.

| Field                 | Default                 | Meaning                                                                                                                                                              |
| --------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`             | `false`                 | Enable the supervision tools for agents.                                                                                                                             |
| `allowRawTranscripts` | `false`                 | Let agents and standalone MCP tools read transcripts and text from them. Metadata reads with `codex_threads` work without it.                                        |
| `allowWriteControls`  | `false`                 | Let agents fork, rename, archive, and unarchive threads with `codex_threads`, and send, steer, and interrupt through standalone MCP tools. Other safety checks stay. |
| `endpoints`           | built-in local endpoint | Advanced: targets for the older supervision agent and standalone MCP tools. The sidebar ignores them.                                                                |

Each endpoint accepts:

| Field          | Applies to    | Meaning                                             |
| -------------- | ------------- | --------------------------------------------------- |
| `id`           | all           | Stable endpoint ID.                                 |
| `label`        | all           | Optional display label.                             |
| `transport`    | all           | `"stdio-proxy"` or `"websocket"`.                   |
| `command`      | `stdio-proxy` | Optional app-server command.                        |
| `args`         | `stdio-proxy` | Optional arguments.                                 |
| `cwd`          | `stdio-proxy` | Optional working directory.                         |
| `url`          | `websocket`   | Required WebSocket or supported local socket URL.   |
| `authTokenEnv` | `websocket`   | Optional environment variable that holds the token. |

### Paired nodes

Continuing a session on a paired node needs `operator.admin`, and the node must offer and allow `codex.appServer.threads.list.v1`, `codex.appServer.thread.turns.list.v1`, and `codex.cli.session.resume`. Direct `node.invoke` calls to `codex.cli.session.resume` need the same scope. See [thread rules](/plugins/codex-harness/threads#supervision-and-safe-continuation).

### Migrate old settings

`plugins.entries.codex-supervisor` is retired. `openclaw doctor --fix` moves its settings here. Existing `supervision` values win over migrated ones.
