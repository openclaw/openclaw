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

Listing waits up to one second per provider. A slow provider returns
`catalog.pending: true`, with its last page for the same caller and query when
one exists, and late results appear on the next list. A failed enumeration can
return the last page with `catalog.error.code: "catalog_stale"` and the
underlying error. Other providers stay usable. If the Gateway logs
`Session catalog progress update failed; refresh the catalog to retry.`, refresh
the catalog.

## Import transcripts

Import a native transcript into OpenClaw's durable session store to keep it after
the source tool cleans up its history or the source computer becomes unavailable.
In the sessions sidebar, open a catalog row's menu and choose **Import to OpenClaw**.
The success notification offers **Open imported session** when the copy is ready.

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

Import works with any readable catalog, including sources on the Gateway,
headless paired nodes, the macOS app, and the Linux app. The source must be
reachable during import. The imported copy is an ordinary OpenClaw session owned
by the selected agent, with source provenance and an untrusted-reference notice.
Imported copies start as [drafts](/concepts/multi-user#drafts), visible only to
their creator and Gateway admins; publish through the session sharing controls
to share them. When drafts are disabled, copies follow the Gateway's default
visibility. Re-importing keeps the copy's current visibility. The Control UI and
CLI `--all` use the catalog row's name as the title when available; a
single-session CLI import uses `Imported <catalog label> session`. RPC callers
can supply `displayName` (1–500 characters) for a new copy; re-importing never
renames it. Importing does not resume or fork the native session, and the
source transcript stays unchanged.

Re-importing the same catalog, host, source home, and thread for that agent
updates the same OpenClaw session. Only previously unseen transcript items are
appended; an unchanged source adds zero items. This is an explicit sync: later
native messages are preserved when you import again.

Import keeps the catalog's transcript text and tool display, not the original
native files. Each import keeps up to 50,000 transcript items or 64 MiB of
history, newest first. If older items are omitted, the result has
`complete: false` and the CLI warns that the copy is incomplete.
`importedItems` counts newly appended items; `totalItems` counts all items read.
Continuation seeds are limited to 200 items and 512 KiB.

Import requires `operator.write` and the same row visibility as reading a
catalog transcript. In multi-user mode, non-admin callers can import only rows
they may read. Revoking access stops further copying; content already imported remains.
Importing does not adopt the native session or change what its catalog row
opens.

## Codex sessions and transcripts

The official `codex` plugin can expose non-archived Codex sessions on a
headless node host or native macOS node. Catalog registration does not depend on
`supervision.enabled`, which gates only the agent-facing supervision tools.
Set `sessionCatalog.enabled: false` in the Codex plugin config to disable the
operator catalog and paired-node catalog commands without disabling the
provider or harness.
The plugin must still be active on both computers, and the node setting remains
local consent: enabling only the Gateway cannot read another computer's Codex
state.

The node advertises the versioned read-only
`codex.appServer.threads.list.v1` and
`codex.appServer.thread.turns.list.v1` commands. A native node host with the
Codex CLI available also advertises `codex.terminal.resume.v1`. Approve the node pairing
upgrade when those commands first appear. A failing host does not affect other hosts.

Paired-node rows appear as a **Codex** group in the normal sessions sidebar.
Within each host, rows group by project folder by default; a working directory
under `.claude/worktrees/<name>` folds into its origin repository, and project
groups collapse like other sidebar sections. Use the folder icon in the catalog
header to flatten or restore the project groups. The same grouping applies to
the Claude sessions catalog.
Selecting a row opens its transcript in the normal Chat pane, with tool calls in
ordinary tool cards. Missing outcomes stay unknown. Tool output previews are
text-only and limited to 500 characters. Recorded Canvas, MCP app, and embed
directives stay inert. Use the row menu, the viewer header, or the **Open Codex/Claude sessions in** preference to start `codex resume <thread-id>` in the operator terminal on the computer that owns the session. The paired-node terminal path is an allowlisted PTY relay owned by the Codex plugin, not arbitrary node command execution.

The terminal relay is separate from paired-node Chat continuation. A connected
node that advertises and permits both catalog commands plus
`codex.cli.session.resume` can continue a stored or idle interactive thread for
an operator with `operator.admin`. Later messages run native Codex CLI resume
against that thread on the node and return the final text, without streaming.
Nodes without the required commands remain readable without Chat continuation.
Paired-node **Archive** is unavailable.

On the Gateway computer, stored and idle rows can start a distinct model-locked
Chat branch. Either can be archived only after the operator confirms that no
other Codex client is using it; a stored row's live activity remains unknown.
Active rows cannot branch or archive.

See [Supervise Codex sessions](/plugins/codex-supervision) for setup,
pagination, local and paired-node continuation, and the metadata security boundary.

## Claude sessions and transcripts

The bundled `anthropic` plugin discovers non-archived Claude CLI and Claude
Desktop sessions on the Gateway and paired nodes by default. Set
`plugins.entries.anthropic.config.sessionCatalog.enabled: false` to disable the
operator catalog and paired-node catalog commands without disabling Anthropic
models or the Claude CLI backend.
A remote macOS app node advertises
`anthropic.claude.sessions.list.v1` and `anthropic.claude.sessions.read.v1`
when the Anthropic plugin is enabled and its Claude projects directory exists:
`$CLAUDE_CONFIG_DIR/projects/` when the app's environment sets
`CLAUDE_CONFIG_DIR`, otherwise `~/.claude/projects/`. Approve the node pairing
upgrade when those commands first appear.

The catalog reads Claude Desktop metadata from
`~/Library/Application Support/Claude/claude-code-sessions` on macOS. For Windows
MSIX installs, it reads `claude-code-sessions` in the app's package-family
directory under `%LOCALAPPDATA%\Claude-Data`.

A native node host with the Claude CLI available also advertises
`anthropic.claude.terminal.resume.v1`. Eligible CLI and Desktop rows can open
`claude --resume <session-id>` in the operator terminal on their owning host.
This is a takeover of the native session; unlike OpenClaw adoption, it does not
fork the Claude session first.

The catalog lists interactive (`cli`) and headless Agent SDK (`sdk-cli`) Claude
sessions. Claude Desktop metadata supplies Desktop titles and archive state and
wins when both sources describe the same session. Large transcripts load page
by page.

Catalog RPCs keep their normal method scopes: `sessions.catalog.list` and
`sessions.catalog.read` require `operator.read`; `sessions.catalog.continue`,
`sessions.catalog.import`, and `sessions.catalog.archive` require `operator.write`.

Catalog visibility also follows the authenticated caller. An `operator.admin`
connection sees every discovered row. When the Gateway has durable profiles for
fewer than two people, catalog visibility is unchanged and rows remain unfiltered.
On a multi-user Gateway, a non-admin connection sees and can read, continue,
import, or archive only rows whose recorded `createdActor.id` matches the caller's Gateway
profile. Unattributed host CLI or desktop sessions are hidden from those callers.
This is a privacy boundary inside one trusted Gateway, not hostile-user
isolation. See
[Multi-user mode](/concepts/multi-user).

A Gateway-local Claude CLI row can be adopted from the normal Chat composer:
OpenClaw imports bounded visible history, resumes with `--fork-session` on the
first turn, and leaves the source transcript untouched.

A headless node host can opt into the same continuation flow:

```json5
{
  nodeHost: {
    agentRuns: {
      claude: { enabled: true },
    },
  },
}
```

The node advertises `agent.cli.claude.run.v1` only when this node-local setting
is enabled and the `claude` executable resolves on that node. The Gateway cannot
enable it remotely. The command also passes through the node's existing exec
approval policy. When all three Claude commands are advertised and permitted by
the Gateway's node command policy, a Claude CLI
row on that node becomes continuable: OpenClaw imports bounded history, binds
the adopted session to the node and its catalog-reported working directory, and
runs each one-shot `claude -p` turn there. The first turn still uses
`--fork-session`, preserving the source transcript.

Node-placed turns use the node's Claude defaults. They do not receive the
Gateway MCP config or Gateway skills, cannot reseed from a Gateway transcript,
and reject attachments and images. Claude
Desktop rows, macOS app nodes, and nodes without the run command are
view-only.

## OpenCode and Pi sessions

The bundled OpenCode and ACPX plugins also discover read-only native session
catalogs on the Gateway and paired nodes. A node advertises
`opencode.sessions.list.v1` / `opencode.sessions.read.v1` when the `opencode`
CLI is installed, and `acpx.pi.sessions.list.v1` / `acpx.pi.sessions.read.v1`
when Pi's session directory exists. Approve the node pairing upgrade when new
commands first appear. When the matching CLI is also available, the node adds
`opencode.terminal.resume.v1` or `acpx.pi.terminal.resume.v1`; the existing row
menu and viewer header can then reopen the selected session in its owning
terminal with `opencode --session <id>` or `pi --session <id>`.

OpenCode reads through its official CLI JSON/export surface. Pi reads its
documented JSONL session store, including project and global `settings.json`
session directories plus `PI_CODING_AGENT_DIR` and
`PI_CODING_AGENT_SESSION_DIR` overrides. Both catalogs are enabled by default;
turn them off in the Web UI under **Config > Plugins**.

Terminal resume uses the stored session working directory and the same
allowlisted duplex PTY relay as Codex and Claude. It does not expose arbitrary
node command execution.

## Activity probe failures

For adopted Claude or Pi sessions on the Gateway, an unreadable transcript produces
a `plugins/session-catalog` warning with the path and recovery guidance. Check that
the Gateway can read the file. Probing retries automatically; an access failure does not mean the transcript
was deleted.

## OpenClaw sessions and transcripts

The bundled [Session Share plugin](/plugins/session-share) publishes selected
native OpenClaw sessions from a source Gateway to a paired receiver Gateway.
The source node host runs as the same user with the source Gateway's state
directory. Enable the plugin on both sides, choose source session groups, and
connect with only `openclaw.sessions.list.v1` and
`openclaw.sessions.read.v1` in `--commands`. The optional
`openclaw.sessions.catalog.list.v1` and `openclaw.sessions.catalog.read.v1` pair
adds relationship filters and **Open original**; see
[Session Share](/plugins/session-share#open-original-on-a-paired-node).

The receiver shows read-only rows under the source node in **OpenClaw sessions**.
Viewers need permission to view others' sessions on role-restricted Gateways.
This does not permit continuation, terminal access, or worker execution on the
source. It is separate from hosting new sessions on a node, described in [Session hosting](/nodes/session-hosting).
