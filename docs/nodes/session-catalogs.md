---
summary: "Discover, import, and continue native session transcripts on the Gateway and paired nodes"
read_when:
  - Browsing Codex or Claude sessions that live on another computer
  - Resuming a native CLI session in its owning terminal
  - Preserving native transcripts in OpenClaw before source cleanup
  - Configuring session catalog visibility or off-switches
title: "Node session catalogs"
sidebarTitle: "Session catalogs"
---

Session catalogs list native Codex, Claude, OpenCode, Pi, and shared OpenClaw
sessions from the Gateway and paired nodes in the sessions sidebar.

A slow provider returns `catalog.pending: true`, and its late results appear on the
next list. If a provider fails, you can get its last page with
`catalog.error.code: "catalog_stale"` and the underlying error. If the Gateway logs
`Session catalog progress update failed; refresh the catalog to retry.`, refresh the
catalog.

## Import transcripts

Import a native transcript to keep a copy in OpenClaw after the source tool cleans
up its history or the source computer goes away. In the sessions sidebar, open a
catalog row's menu and choose **Import to OpenClaw**.

From the CLI, import one transcript or all visible catalog rows:

```bash
openclaw sessions import claude <thread-id>
openclaw sessions import codex <thread-id> --host <host-id>
openclaw sessions import --all --dry-run
openclaw sessions import --all --json
```

Catalog IDs are `claude`, `codex`, `openclaw`, `opencode`, and `pi` for the bundled
providers. Use `--catalog <id>` to filter a bulk import and `--source-home <id>`
to select an individual transcript from a particular source home. See
[sessions CLI](/cli/sessions) for connection options and bulk-import output.

Import works with any readable catalog on the Gateway or a paired node. The source
must be reachable during import. The copy is an ordinary OpenClaw session owned by
the selected agent. The source transcript stays unchanged, and the native session
is not resumed or forked.

- **Visibility:** copies start as [drafts](/concepts/multi-user#drafts), visible only
  to their creator and Gateway admins. When drafts are disabled, copies follow the
  Gateway's default visibility. Publish or share through the session's sharing controls.
- **Re-importing:** importing the same thread again for the same agent adds only new
  items to the existing copy. Its title and visibility do not change.
- **Title:** the Control UI and CLI `--all` use the catalog row's name when available.
  A single-session CLI import uses `Imported <catalog label> session`. RPC callers
  can supply `displayName` (1–500 characters) for a new copy.
- **Limits:** each import keeps up to 50,000 items or 64 MiB, newest first. If older
  items are omitted, the result has `complete: false` and the CLI warns you.
  `importedItems` counts new items; `totalItems` counts all items read. Continuing a
  native session in Chat brings over at most 200 items and 512 KiB.
- **Permissions:** import requires `operator.write` and permission to read the row.
  Revoking access does not remove content already imported.

## Codex sessions and transcripts

The official `codex` plugin lists non-archived Codex sessions on a headless node host
or native macOS node. It must be active on both the Gateway and the node. New installs
start with the catalog off; turn it on in
[Session sources](/web/control-ui/settings#session-sources). To turn off the catalog
without disabling the provider or harness, set
`sessionCatalog.enabled: false` in the Codex plugin config. `supervision.enabled`
gates only the agent-facing supervision tools.

The node advertises `codex.appServer.threads.list.v1` and
`codex.appServer.thread.turns.list.v1` for reading, plus `codex.terminal.resume.v1`
when the Codex CLI is available on a native node host. Approve the node pairing
upgrade when those commands first appear.

Rows appear under **Codex** in the sessions sidebar, grouped by project folder. Use
the folder icon in the catalog header to flatten the groups.

Select a row to read its transcript in Chat. Tool output previews are text-only and
limited to 500 characters. In an imported copy, open a tool result in the Control UI
to load its saved text.

To continue in a terminal on the computer that owns the session, use the row menu,
the viewer header, or the **Open Codex/Claude sessions in** preference. It runs
`codex resume <thread-id>`.

To continue a stored or idle thread from Chat on a paired node, you need
`operator.admin` and a node that allows both catalog commands plus
`codex.cli.session.resume`. Replies arrive as final text, without streaming.
**Archive** is unavailable for paired nodes.

On the Gateway computer, a stored or idle row can start a separate Chat branch locked
to its model. Before archiving one, confirm that no other Codex client is using it.
Active rows cannot branch or archive.

See [Supervise Codex sessions](/plugins/codex-supervision) for setup and security.

## Claude sessions and transcripts

The bundled `anthropic` plugin lists non-archived Claude CLI and Claude Desktop
sessions on the Gateway and paired nodes. New installs start with the catalog off; turn it
on in [Session sources](/web/control-ui/settings#session-sources). To turn it off without
disabling Anthropic models or the Claude CLI backend, set
`plugins.entries.anthropic.config.sessionCatalog.enabled: false`.

| Source                         | Location                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| Claude CLI                     | `$CLAUDE_CONFIG_DIR/projects/` when set, otherwise `~/.claude/projects/`                        |
| Claude Desktop, macOS          | `~/Library/Application Support/Claude/claude-code-sessions`                                     |
| Claude Desktop, Windows (MSIX) | `claude-code-sessions` in the app's package-family directory under `%LOCALAPPDATA%\Claude-Data` |

A node advertises `anthropic.claude.sessions.list.v1` and
`anthropic.claude.sessions.read.v1` when the plugin is enabled and the projects
directory exists. Approve the node pairing upgrade when they first appear.

A native node host with the Claude CLI also advertises
`anthropic.claude.terminal.resume.v1`. Eligible rows can then open
`claude --resume <session-id>` in a terminal on their own host. This takes over the
native session instead of forking it.

The catalog lists interactive (`cli`) and headless Agent SDK (`sdk-cli`) sessions.

`sessions.catalog.list` and `sessions.catalog.read` require `operator.read` for
Gateway-local rows; paired-node Claude rows invoke node commands and require
`operator.write`. `sessions.catalog.continue`, `sessions.catalog.import`, and
`sessions.catalog.archive` require `operator.write`.

An `operator.admin` connection sees every row. On a Gateway with profiles for two or
more people, other callers see and use only rows whose `createdActor.id` matches
their own profile. Host CLI or desktop sessions with no recorded creator are hidden
from them. This is a privacy boundary inside one trusted Gateway, not isolation from
hostile users. See [Multi-user mode](/concepts/multi-user).

You can continue a Claude CLI row on the Gateway from Chat. OpenClaw imports recent
visible history and forks the session on the first turn, so the source transcript
stays unchanged.

To allow the same on a headless node host, set this on the node:

```json5
{
  nodeHost: {
    agentRuns: {
      claude: { enabled: true },
    },
  },
}
```

The Gateway cannot enable this remotely. It also needs the `claude` executable on the
node, and the Gateway's node command policy must permit all three Claude commands,
including `agent.cli.claude.run.v1`. Turns run on the node in the session's working
directory and follow the node's exec approval policy.

These turns use the node's Claude defaults. They do not receive the Gateway's MCP
config or skills, and they reject attachments and images. Claude Desktop rows, macOS
app nodes, and nodes without the run command are view-only.

## OpenCode and Pi sessions

The bundled OpenCode and ACPX plugins list read-only native sessions on the Gateway
and paired nodes. Both catalogs are on by default; turn them off in the Control UI
under **Config > Plugins**. Approve the node pairing upgrade when new commands first
appear.

| Catalog  | Node commands                                            | Requires               | Terminal command, when the CLI is available               |
| -------- | -------------------------------------------------------- | ---------------------- | --------------------------------------------------------- |
| OpenCode | `opencode.sessions.list.v1`, `opencode.sessions.read.v1` | `opencode` CLI         | `opencode --session <id>` (`opencode.terminal.resume.v1`) |
| Pi       | `acpx.pi.sessions.list.v1`, `acpx.pi.sessions.read.v1`   | Pi's session directory | `pi --session <id>` (`acpx.pi.terminal.resume.v1`)        |

Pi reads the session directories in project and global `settings.json`, plus the
`PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR` overrides.

## Activity probe failures

If a Claude or Pi transcript on the Gateway cannot be read, the Gateway logs a
`plugins/session-catalog` warning with the path. Check that the Gateway can read the
file. The warning does not mean the transcript was deleted, and the check retries
automatically.

## OpenClaw sessions and transcripts

The bundled [Session Share plugin](/plugins/session-share) publishes selected
OpenClaw sessions from a source Gateway to a paired receiver Gateway.

1. Enable the plugin on both sides and choose the source session groups.
2. Run the source node host as the same user, with the source Gateway's state directory.
3. Connect with only `openclaw.sessions.list.v1` and `openclaw.sessions.read.v1` in
   `--commands`. Add `openclaw.sessions.catalog.list.v1` and
   `openclaw.sessions.catalog.read.v1` for relationship filters and
   [**Open original**](/plugins/session-share#open-original-on-a-paired-node).

The receiver shows read-only rows under the source node in **OpenClaw sessions**.
Viewers need permission to view others' sessions on role-restricted Gateways. They
cannot continue sessions, open terminals, or run work on the source. To run new
sessions on a node, see [Session hosting](/nodes/session-hosting).
