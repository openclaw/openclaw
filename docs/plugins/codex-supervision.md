---
summary: "Browse non-archived native Codex sessions and paginated transcripts across OpenClaw nodes"
title: "Supervise Codex sessions"
sidebarTitle: "Codex supervision"
read_when:
  - You want Codex Desktop or CLI sessions to appear in OpenClaw
  - You need to continue a stored or idle Codex session or archive a local one
  - You are exposing Codex sessions and transcript history from paired nodes
---

Codex supervision is an opt-in capability of the official `codex` plugin. It
shows non-archived Codex CLI, VS Code, Atlas, and ChatGPT sessions from the
Gateway computer and opted-in paired computers in the sessions sidebar and Chat.

| Session                                     | Read | Continue in Chat                                                                      | Archive                                                  |
| ------------------------------------------- | ---- | ------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Local, stored or idle                       | Yes  | Creates a model-locked branch from recent visible history, or opens the existing Chat | After you confirm that no other Codex client is using it |
| Local, active                               | Yes  | After the current turn finishes. **Open Chat** works if a supervised Chat exists      | No                                                       |
| Paired node, stored or idle and interactive | Yes  | Resumes the same thread on that node. Needs `operator.admin` and node support         | No                                                       |

Archived sessions are not listed.

## Before you begin

- Install the official `@openclaw/codex` plugin on the Gateway, from the macOS app
  or with `openclaw plugins install @openclaw/codex`.
- Install and sign in to Codex Desktop or the Codex CLI on each computer whose
  sessions you want to list.
- Pair remote computers as OpenClaw nodes. Each computer must opt in locally.
- Use an owner-controlled Gateway. Session titles, working directories, and Git
  branches can reveal sensitive project information.

## Enable supervision

`openclaw onboard` tries to enable supervision when it detects a native Codex
installation. It does not override an explicit plugin disable, policy block, or
`supervision.enabled: false`. macOS first-run setup leaves native conversation
discovery off. To enable it manually:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          supervision: {
            enabled: true,
          },
        },
      },
    },
  },
}
```

If `plugins.allow` is present, include `codex`. The Gateway applies the change in
the default hybrid reload mode; see
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

Two settings control different things:

| Setting                         | Controls                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `supervision.enabled`           | Agent-facing supervision tools and local Continue.                                                                   |
| `sessionCatalog.enabled: false` | Turns off the session catalog, including this host's node list/read commands. The provider and harness keep working. |

### Which Codex home is used

With no explicit `appServer` connection settings, supervision lists the process
user's `CODEX_HOME` plus any `codex-home` stores under configured OpenClaw agent
directories. Each store uses its own native Codex login. Explicit `appServer`
settings replace this default.

The ordinary Codex harness stays agent-scoped. Set `appServer.homeScope: "user"`
to share native threads, login, and `config.toml` from `CODEX_HOME` (or `~/.codex`)
with it. Automatic setup selects this when it reuses an existing Codex ChatGPT or
API-key login. New ChatGPT sign-ins offered by automatic setup use an isolated
agent home.

To replace a reused native login with a separate one, open **Models** and sign in
with ChatGPT or enter an OpenAI API key. This sets
`plugins.entries.codex.config.appServer.homeScope: "agent"`. The separate login
does not share native Codex threads or configuration.

To share a running local daemon, see the
[local Codex configuration setup](/plugins/codex-harness/native-features#use-an-existing-local-configtoml).

### Enable paired computers

Apply the same opt-in on every headless node host whose sessions should appear.
Headless nodes use their own `CODEX_HOME`, or `~/.codex` when it is unset. Update
the node as well as the Gateway: older nodes still need the selected Gateway agent to
exist in their own OpenClaw configuration.

The macOS app uses its local `sessionCatalog.enabled` setting and does not need
the `supervision` tools. Its catalog supports only
`appServer.transport: "stdio"` with an unset or explicit
`appServer.homeScope: "user"`, and honors `command`, `args`, and `clearEnv`. With
`"unix"`, `"websocket"`, or `homeScope: "agent"`, the app does not offer the
catalog.

New node commands need approval from the Gateway host:

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
```

### Browse sessions

Open the **Codex** group in the sessions sidebar. Sessions are grouped by host;
**Load more sessions** appends older rows. Select a session to read its transcript
and scroll up for older pages. The visible list refreshes every two minutes and on
reconnect.

Tool results show as 500-character previews. A page holds at most 50 items and
each item shows at most 512 KiB of text. A turn or item above 20 MiB fails visibly;
open that session in Codex instead.

**Offline** or **Unavailable** describes a host, not a thread. Session rows use
Codex statuses such as `idle`, `active`, or `notLoaded`. `notLoaded` shows as
**Stored / activity unknown**, because another Codex process may be using the
thread. One failed host does not hide results from other hosts. The group is hidden
when it has no visible sessions. Warnings include the catalog error code and cause.

To stop discovery without disabling Codex, open **Filter & sort > Session
sources…** in the sidebar, or **Settings > Appearance > Session sources**, and
turn off **Show Codex sessions**. For `NODE_LIST_FAILED`, compare
`openclaw nodes list` with **Settings > Devices**.

## Start a new native Codex CLI

Select **+** beside **Codex**, choose a host and folder, then press **Start in
terminal** or Enter. This launches a new interactive Codex CLI, not an OpenClaw
Chat. It uses Codex's own account, model, and configuration.

Requirements:

- `operator.admin`, `gateway.cliAgents.enabled`, the installed CLI, and the active
  catalog plugin. `gateway.terminal.enabled: false` blocks creation.
- On a paired headless node, an advertised and permitted
  **`codex.terminal.start.v1`** command. `codex.terminal.resume.v1` alone does not
  support new sessions.
- On a node, an existing absolute directory. Local starts support the Gateway
  folder/worktree chooser.

Closing the terminal stops the command it started on the node. Opening an existing
session in a terminal needs a local stdio source, or a paired node that advertises
terminal resume. For Unix and WebSocket sources, open a native client configured for that
server.

See [native CLI creation](/web/control-ui/sessions-and-sidebar#start-a-native-coding-cli).

## Use the operator CLI

```bash
openclaw codex sessions [--agent <id>] [--search <text>] [--host <id>] [--limit <count>] [--cursor <cursor>] [--json] [--url <url>] [--token <token>] [--timeout <ms>] [--expect-final]
openclaw codex continue <thread-id> [--agent <id>] [--host <id>] [--json] [--url <url>] [--token <token>] [--timeout <ms>] [--expect-final]
openclaw codex archive <thread-id> --confirm-no-other-runner [--agent <id>] [--host <id>] [--json] [--url <url>] [--token <token>] [--timeout <ms>] [--expect-final]
```

| Option              | Meaning                                                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--agent <id>`      | OpenClaw owner in a multi-agent Gateway.                                                                                                  |
| `--search <text>`   | Case-insensitive title search.                                                                                                            |
| `--host <id>`       | One catalog host: `gateway:local`, `gateway:local:<source-id>`, or `node:<node-id>`. `continue` and `archive` default to `gateway:local`. |
| `--limit <count>`   | 1 through 100 rows per host. Default 50.                                                                                                  |
| `--cursor <cursor>` | Continue one host's page. Requires `--host`.                                                                                              |
| `--json`            | Print the structured response. Ctrl-C or SIGTERM during `sessions` exits with status 130 or 143.                                          |
| `--timeout <ms>`    | Default 75,000 for `sessions`, 30,000 for `continue` and `archive`.                                                                       |
| `--expect-final`    | Shared Gateway switch. No effect on these commands.                                                                                       |

Every command requests the `operator.write` scope. `continue` does not request the
`operator.admin` scope that paired nodes need, so continue node sessions from the
Control UI. `archive` is Gateway-local only.

The in-chat `/codex` commands are different. `/codex threads [filter]` lists
threads on the conversation's own connection. `/codex sessions --host <node>` lists
resumable CLI session files on one node. `/codex resume` and `/codex bind` attach
the current conversation instead of creating a branch. There is no
`/codex continue` or `/codex archive`.

A `/codex sessions --host <node> <filter>` search reads rollouts under a bounded
scan, so on a large codex-home it can stop before every rollout is opened, and
it summarizes an oversized rollout from a head and a tail window rather than
reading it whole. When either happens the reply says so and offers
`--search-all`, which reads every rollout on that node in full for that one
request. A session id appears in its rollout filename, so an id filter is read
first and reaches further back than a directory or message-text filter under the
bounded scan.

An unfiltered `/codex sessions --host <node>` page starts from the most recently
modified rollouts and keeps reading while an unread rollout could still be newer
than the sessions it shows, so a copied, restored, or touched codex-home does not
silently drop the newest session. If that runs past the scan budget, the reply
says a more recent session may be missing and offers `--search-all`, which ranks
every rollout on the node by its records instead of its file time.

## Branch from a local session

Open a stored or idle local session in the **Codex** sidebar and send a message.
OpenClaw creates a model-locked Chat, copies recent visible history up to the last
finished turn, and sends your message. The source is not resumed, interrupted, or
archived. Continuing the same source again opens its existing Chat.

The copy keeps at most 200 user or assistant messages, 512 KiB in total, and 64 KiB
per message. Longer messages are truncated with a marker. Images become
`[Image attachment]`. Reasoning, tool calls, and tool results are not copied. If
another process has a turn in progress, its latest work may be missing.

Codex selects the model and provider from its current native configuration, which
can differ from the source's last turn. Later turns keep that selection unless you
change it through a separate native Codex control. OpenClaw never substitutes its
own model or fallback chain.

The supervised Chat has the full OpenClaw tool surface but these limits:

- It cannot be deleted, switch models, use `/new` or `/reset`, or use the generic
  **Fork session** action. Start another session for a different model.
- `/codex model <model>`, `/codex bind`, `/codex resume` (also with `--bind here`),
  `/codex detach`, and `/codex unbind` are rejected. `/codex model`, `/codex fast`,
  `/codex permissions`, and `/codex threads` still work.
- Keep supervision and the `codex` plugin enabled. If either is disabled, the Chat
  is preserved but its turns stop. Re-enable it to continue.
- Codex Desktop and other native clients may not list the branch.
- Renaming the native source later does not rename the Chat.

**Fork from here** works in a supervised Chat; see the next section. Adopted Chats
also take part in [session state awareness](/concepts/session-state).

The `codex_threads` agent tool cannot attach a different fork or archive the Chat's
bound thread. See [Metadata and permissions](#metadata-and-permissions) for the
settings it needs.

## Fork a message in a supervised Chat

**Fork from here** does not change the original source or the parent Chat.

| Forked message                   | Behavior                                                                                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Original imported message        | Starts from the original source, which must still be readable.                                                                                                                 |
| User message created in OpenClaw | Creates a native child that ends before that turn and keeps Codex's raw history. The original source is not needed. Requires Codex 0.153.0 or newer and native model metadata. |

The child uses the source thread's current model selection. The displayed copy is
limited to 200 messages and 512 KiB.

A fork of an OpenClaw message is refused in these cases. Fork an original imported
message instead, or start a fresh Chat from the source:

- The turn was created by an older OpenClaw version that did not record its native
  position.
- Codex cannot report the thread's model selection. Updating Codex can fix this.
- The creator requires a sandbox. Codex workspace-write does not satisfy this.
- The source or its selected model changed during the fork.

If OpenClaw reports that it cannot verify the thread's configuration, stop other
native work on the thread and reconnect. The conversation is preserved.

## Archive a local session

Choose **Archive** on a stored or idle local row, then confirm that no other Codex
client or OpenClaw runner is using the thread or its spawned descendants. Codex
also tries to archive those descendants and stops any that were resumed through
native collaboration.

Archive is refused when:

- the session is active or in an error state, or belongs to a paired node;
- a new supervised Chat has not sent its first message yet;
- another OpenClaw conversation is bound to the thread or a descendant;
- OpenClaw cannot check every descendant.

<Warning>
OpenClaw cannot see other Codex processes, and a turn can still start between the
check and the archive. Quit or verify every other client before you confirm.
</Warning>

Restore an archived thread with Codex Desktop or the CLI. It then reappears:

```bash
codex unarchive <thread-id>
```

## Understand paired-node limits

| Node command                           | Allows                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------- |
| `codex.appServer.threads.list.v1`      | List sessions (read-only).                                                    |
| `codex.appServer.thread.turns.list.v1` | Read transcript pages (read-only).                                            |
| `codex.terminal.resume.v1`             | Run `codex resume <thread-id>` in the operator terminal. Not a general shell. |
| `codex.cli.session.resume`             | Continue in Chat, together with the list and read commands.                   |

Chat continuation on a node requires all of these:

- `operator.admin`, and a connected node that advertises and permits the three
  list, read, and `codex.cli.session.resume` commands.
- `codex.cli.session.resume` in `gateway.nodes.commands.allow`, plus approval of
  the node's command surface. It is a dangerous node command, and a deny rule still
  blocks it. The native macOS catalog alone does not provide it.
- A local stdio source that the node can resume. Unix and WebSocket sources are
  read-only.
- [Full access](/tools/exec-approvals#yolo-mode-no-approval) under the device's
  current execution policy. An earlier approval does not count.
- OpenClaw sandboxing is not active.

Open an eligible row and send a text message. OpenClaw creates or reopens a
model-locked Chat bound to that thread. Each turn runs on the node with its native
configuration and returns only the final text, not live tool calls, approvals, or
attachments.

New Chats stay bound to the Codex home they came from. To continue after that
source changes, restore it, or select the new source in the catalog to create a
separate Chat. If a Chat no longer continues after an upgrade, open the session
again from the catalog. If OpenClaw requests an upgrade, update the node and approve
its refreshed capabilities.

Do not run the same thread in another Codex client while you use the Chat.
OpenClaw cannot detect other native clients.

## Metadata and permissions

Catalog rows can include thread and session identifiers, title, working directory,
status, timestamps, source, model provider, Codex CLI version, and Git branch. They
exclude transcript previews, rollout paths, the Codex home path, Git remotes,
commit SHAs, and raw App Server errors.

Catalog access and transcript reads require `operator.write`. Paired-node
continuation also requires `operator.admin`.

| Setting                           | Default | Controls for agents and standalone MCP tools                                                                 |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `supervision.allowRawTranscripts` | `false` | Transcript previews and turns in results, and list search. Reads that include turns are rejected without it. |
| `supervision.allowWriteControls`  | `false` | Fork, rename, archive, and unarchive.                                                                        |

These settings do not affect transcript viewing in the Control UI.

### Compatibility tools

The `codex` plugin keeps five tool names for existing agent and MCP clients:

| Tool                                            | Notes                                                                                                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex_endpoint_probe`                          | Checks endpoints.                                                                                                                                                                                                         |
| `codex_sessions_list`                           | Loaded sessions only. `include_stored: true` adds non-archived stored rows; `max_stored_sessions` caps them per endpoint (default 200, 1 through 1,000). There is no `loaded_only` parameter.                             |
| `codex_session_read`                            | Requires `allowRawTranscripts`. `include_turns: true` adds turns. Tool arguments and results are **not** masked for secrets.                                                                                              |
| `codex_session_send`, `codex_session_interrupt` | Require `allowWriteControls` and a readable active turn. Send accepts `mode: "auto" \| "start" \| "steer"`; `"start"` is always refused and the others only steer. Continue idle threads from **Codex Sessions** instead. |

`openclaw doctor --fix` moves a retired `codex-supervisor` entry and its policy
references into `plugins.entries.codex.config.supervision` without overwriting
explicit settings.

For every supervision config field, see
[Codex session catalog and supervision](/plugins/codex-harness/supervision#supervision).

## Troubleshooting

**No sessions appear:** check that `@openclaw/codex` is installed, the plugin and
native conversation discovery are enabled, the plugin allowlist permits `codex`,
and the sessions are not archived. Refresh the catalog. Restart a node if its
capabilities did not update.

**Continue is disabled or refused:** the session may be active, its host offline,
or another action pending. A local row requires `supervision.enabled: true`. For a
paired node, check every item under
[paired-node limits](#understand-paired-node-limits).

**Session eligibility could not be verified:** OpenClaw could not confirm the
thread in its Codex home. Refresh the catalog, check the session in its native
Codex home, and retry. The thread may still exist.

**Archive is disabled:** see [Archive a local session](#archive-a-local-session).

## Related

- [Codex harness](/plugins/codex-harness)
- [Codex plugin config fields](/plugins/codex-harness/config-fields)
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior)
- [Codex supervision architecture](https://github.com/openclaw/openclaw/blob/main/contributing/specs/codex-supervision.md)
- [Nodes](/nodes)
- [Gateway security](/gateway/security)
