---
summary: "CLI reference for `openclaw workboard` cards, dispatch, and worker runs"
read_when:
  - You want to inspect or create Workboard cards from the terminal
  - You want to dispatch Workboard worker runs from the CLI
  - You are debugging Workboard CLI or slash command behavior
title: "Workboard CLI"
---

`openclaw workboard` lists, creates, and moves cards of the bundled [Workboard plugin](/plugins/workboard), and starts agent runs for ready cards.

Enable the plugin first:

```bash
openclaw plugins enable workboard
```

## Usage

```bash
openclaw workboard list [--board <id>] [--status <status>] [--include-archived] [--json]
openclaw workboard create <title...> [--notes <text>] [--status <status>] [--priority <priority>] [--agent <id>] [--board <id>] [--labels <items>] [--json]
openclaw workboard show <id> [--json]
openclaw workboard move <id> --status <status> [--json]
openclaw workboard dispatch [--board <id>] [--max-starts <count>] [--admin] [--url <url>] [--token <token>] [--timeout <ms>] [--json]
```

- `status`: `triage`, `backlog`, `todo`, `scheduled`, `ready`, `running`, `review`, `blocked`, `done`.
- `priority`: `low`, `normal`, `high`, `urgent`.
- `<id>`: the full card ID, or any unique prefix. Lists show the first 8 characters.

Only a running Gateway can start agent runs. After an update, let the Gateway
finish activation or rollback before stopping it for the first local command.
See [local database precautions](/plugins/workboard#cli-and-slash-command).

## `list`

```bash
openclaw workboard list
openclaw workboard list --board default --status ready
```

Columns are ID, status, priority, board, agent, and title:

```text
7f4a2c10  ready     high    default agent-a  Fix stale worker heartbeat
```

| Flag                 | Purpose                                                   |
| -------------------- | --------------------------------------------------------- |
| `--board <id>`       | Only this board                                           |
| `--status <status>`  | Only this status                                          |
| `--include-archived` | Show archived cards in text output                        |
| `--json`             | Print full cards as JSON. Always includes archived cards. |

## `create`

```bash
openclaw workboard create "Fix stale worker heartbeat" --priority high --labels bug,workboard
openclaw workboard create "Write Workboard docs" --status ready --agent docs-agent --board docs --notes "Cover the CLI and slash command."
```

| Flag                    | Purpose                                 |
| ----------------------- | --------------------------------------- |
| `--notes <text>`        | Initial card notes                      |
| `--status <status>`     | Initial status, default `todo`          |
| `--priority <priority>` | Priority, default `normal`              |
| `--agent <id>`          | Assign the card to an agent or owner id |
| `--board <id>`          | Board for the card                      |
| `--labels <items>`      | Comma-separated labels                  |
| `--json`                | Print the created card as JSON          |

## `show`

```bash
openclaw workboard show 7f4a2c10
openclaw workboard show 7f4a2c10 --json
```

JSON includes attempts, comments, links, proof, artifacts, and worker logs. A proof
status of `passed` is what the worker reported, not an independent check.

## `move`

```bash
openclaw workboard move 7f4a2c10 --status review
```

`move` works like dragging a card in the dashboard. Unfinished dependencies and
schedules can still hold a card back.

## `dispatch`

Start agent runs for ready cards:

```bash
openclaw workboard dispatch
openclaw workboard dispatch --max-starts 10
openclaw workboard dispatch --url http://127.0.0.1:18789 --token "$OPENCLAW_GATEWAY_TOKEN"
```

| Flag                   | Purpose                                                        |
| ---------------------- | -------------------------------------------------------------- |
| `--board <id>`         | Only this board                                                |
| `--max-starts <count>` | Maximum runs to start, default 3                               |
| `--admin`              | Request `operator.admin`, for cards that need full host access |
| `--url`, `--token`     | Gateway connection                                             |
| `--timeout <ms>`       | Request timeout                                                |
| `--json`               | Print the result as JSON                                       |

Dispatch first moves cards whose dependencies are done to `ready`, and blocks cards
whose run timed out. It then starts runs for ready cards that nobody has claimed.
Each agent runs one card at a time, unless the board's `maxActivePerOwner` allows
more. See [Worker selection](/plugins/workboard#worker-selection).

```text
dispatch complete: started=2 failures=0
```

A card that cannot start is listed with its reason, also in the JSON
`startFailures` array.

### Permissions

Dispatch requests `operator.write` and `operator.read`. A card tied to a workspace
runs only in that agent's configured workspace, in a writable Docker sandbox that
is not shared. `--admin` requests `operator.admin`, which also allows other host
directories and managed worktrees. The Gateway must approve that scope. It does not
widen a card that is restricted or read-only.

## Slash commands

```text
/workboard list
/workboard show 7f4a2c10
/workboard create Fix stale worker heartbeat
/workboard move 7f4a2c10 --status review
/workboard dispatch
```

`list` and `show` are open to authorized senders. `create`, `move`, and `dispatch`
need owner status in chat, or a Gateway client with `operator.write` or
`operator.admin`.

## Troubleshooting

### No cards appear

Check that the plugin is enabled:

```bash
openclaw plugins inspect workboard --runtime --json
```

If the dashboard shows cards but the CLI does not, use the same `--dev` or
`--profile <name>` option for both.

### Dispatch says data-only

```text
gateway unavailable; data dispatch only: promoted=1 blocked=0
```

The Gateway is stopped, so cards were updated but no runs started. JSON shows
`gatewayUnavailable: true`. Start the Gateway, then dispatch again:

```bash
openclaw gateway restart
openclaw gateway status --deep
```

### Dispatch starts nothing

List the ready cards:

```bash
openclaw workboard list --status ready
```

- **The agent is busy.** Wait for its card to finish, move finished cards to
  `done`, or raise `maxActivePerOwner`.
- **The sandbox or workspace is refused.** The card stays `ready`. Fix the agent's
  sandbox or choose an allowed workspace, as described in
  [Worker selection](/plugins/workboard#worker-selection). If the message suggests
  `--admin`, the card needs full host access.
- **The card's session is archived.** Run
  `openclaw sessions delete <worker key>` with the key from the message to start
  fresh, or restore the session to continue it.
- **The run failed to start.** The card is blocked and the reason is in its
  comments.

If the connection drops during dispatch, check the board before you retry.

## Related

- [Workboard plugin](/plugins/workboard)
- [CLI reference](/cli)
- [Slash commands](/tools/slash-commands)
- [Control UI](/web/control-ui)
