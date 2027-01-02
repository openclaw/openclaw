---
summary: "OpenClaw CLI index: command list, global flags, and links to per-command pages"
read_when:
  - Finding the right `openclaw` subcommand
  - Looking up global flags or output styling rules
  - Moving OpenClaw databases between SQLite and PostgreSQL
title: "CLI reference"
---

Find the page for each `openclaw` command, plus the flags and output rules that all
commands share.

To set up OpenClaw:

- `openclaw onboard` (or `openclaw setup`) guides you through the whole setup.
- `openclaw setup --baseline` only creates the config and workspace.
- `openclaw configure` changes parts of an existing setup.
- `openclaw channels add` adds a channel account.

<a id="status" />

## Command pages

| Area                         | Commands                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup and onboarding         | [`openclaw`](/cli/openclaw) · [`setup`](/cli/setup) · [`onboard`](/cli/onboard) · [`configure`](/cli/configure) · [`config`](/cli/config) · [`completion`](/cli/completion) · [`doctor`](/cli/doctor) · [`dashboard`](/cli/dashboard) |
| Reset, backup, and migration | [`backup`](/cli/backup) · [`database`](/cli#database) · [`migrate`](/cli/migrate) · [`storage`](/cli/storage) · [`reset`](/cli/reset) · [`uninstall`](/cli/uninstall) · [`update`](/cli/update)                                       |
| Messaging and agents         | [`message`](/cli/message) · [`agent`](/cli/agent) · [`agents`](/cli/agents) · [`templates`](/cli/templates) · [`attach`](/cli/attach) · [`acp`](/cli/acp) · [`mcp`](/cli/mcp)                                                         |
| Health and sessions          | [`status`](/cli/status) · [`health`](/cli/health) · [`triage`](/cli/triage) · [`sessions`](/cli/sessions) · [`resume`](/cli/resume) · [`audit`](/cli/audit)                                                                           |
| Gateway and logs             | [`gateway`](/cli/gateway) · [`logs`](/cli/logs) · [`system`](/cli/system)                                                                                                                                                             |
| Models and inference         | [`models`](/cli/models) · [`promos`](/cli/promos) · [`infer`](/cli/infer) · `capability` (alias for [`infer`](/cli/infer)) · [`memory`](/cli/memory) · [`wiki`](/cli/wiki)                                                            |
| Network and nodes            | [`connect`](/cli/connect) · [`directory`](/cli/directory) · [`nodes`](/cli/nodes) · [`node`](/cli/node) · [`worker`](/cli/worker) · [`id`](/cli/id)                                                                                   |
| Runtime and sandbox          | [`approvals`](/cli/approvals) · `exec-policy` (see [`approvals`](/cli/approvals)) · [`sandbox`](/cli/sandbox) · [`tui`](/cli/tui) · `chat`/`terminal` (aliases for [`tui --local`](/cli/tui)) · [`browser`](/cli/browser)             |
| Worktrees                    | [`worktrees`](/concepts/managed-worktrees)                                                                                                                                                                                            |
| Automation                   | [`cron`](/cli/cron) (alias `automations`) · [`hooks`](/cli/hooks) · [`webhooks`](/cli/webhooks) · [`transcripts`](/cli/transcripts)                                                                                                   |
| Discovery and docs           | [`dns`](/cli/dns) · [`docs`](/cli/docs)                                                                                                                                                                                               |
| Pairing and channels         | [`pair`](/cli/pair) · [`pairing`](/cli/pairing) · [`qr`](/cli/qr) · [`devices`](/cli/devices) · [`channels`](/cli/channels) · [`users`](/cli/users)                                                                                   |
| Security and plugins         | [`security`](/cli/security) · [`secrets`](/cli/secrets) · [`skills`](/cli/skills) · [`plugins`](/cli/plugins) · [`proxy`](/cli/proxy)                                                                                                 |
| Legacy aliases               | [`daemon`](/cli/daemon) (gateway service) · [`clawbot`](/cli/clawbot) (namespace)                                                                                                                                                     |
| Plugins (optional)           | [`file-transfer`](/cli/file-transfer) · [`path`](/cli/path) · [`policy`](/cli/policy) · [`voicecall`](/cli/voicecall) · [`workboard`](/cli/workboard) (if installed)                                                                  |

## Global flags

| Flag                    | Purpose                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `--dev`                 | Isolate state under `~/.openclaw-dev`, default gateway port 19001, and shift derived ports              |
| `--profile <name>`      | Isolate state under `~/.openclaw-<name>` (`OPENCLAW_STATE_DIR`/`OPENCLAW_CONFIG_PATH`)                  |
| `--container <name>`    | Run the CLI inside a running Podman/Docker container named `<name>` (default: env `OPENCLAW_CONTAINER`) |
| `--log-level <level>`   | Override the global log level for file + console output                                                 |
| `--no-color`            | Disable ANSI colors (`NO_COLOR=1` is also respected)                                                    |
| `--update`              | Shorthand for [`openclaw update`](/cli/update); works for both source checkouts and package installs    |
| `-V`, `--version`, `-v` | Print version and exit                                                                                  |

Put command options after the command, for example `openclaw status --json`. Global
flags can come before it.

`--profile` replaces the state and config paths of another profile. Paths that you
set yourself are kept.

After `--`, everything that starts with a dash is treated as a value, not a flag.

## Output modes

- Colors, progress indicators, and links appear only in a terminal. Reports show
  control characters as `\n`, `\r`, and `\t`.
- With `--json`, stdout contains one JSON document. Warnings go to stderr. Interactive
  and long-running commands may not support it.
- For more detail about an unexpected failure, run the command again with
  `OPENCLAW_DEBUG=1`.
- If the connection fails after a request was sent, check the result before you
  retry.

### JSON failures

With `--json`, a failed command exits nonzero and prints:

```json
{
  "ok": false,
  "error": {
    "type": "cli_error",
    "message": "Description of the failure"
  }
}
```

Some commands add fields. Agent turns that the Gateway already accepted include
`runId` and `origin: "gateway"`. Onboarding and setup include `phase` and a
top-level `message`. Always check the exit code too.

## Screen readers

Single-select prompts mark the focused option with `●` and the other options
with `○`. Many screen readers say "circle" for both symbols, making it hard
to tell which option has focus.

On Linux, set `TERM=linux` for the `openclaw` process to use these markers:

| Prompt element                        | Default | With `TERM=linux` |
| ------------------------------------- | ------- | ----------------- |
| Single-select, focused                | `●`     | `>`               |
| Single-select, unfocused              | `○`     | (blank)           |
| Multi-select, focused and unchecked   | `◻`     | `[•]`             |
| Multi-select, checked                 | `◼`     | `[+]`             |
| Multi-select, unfocused and unchecked | `◻`     | `[ ]`             |

With `TERM=linux`, ordinary multi-selects show `[•]` only when an unchecked
option has focus. Checked options keep `[+]` whether focused or not.
Searchable multi-selects may have no distinct focus marker.

Box-drawing lines around prompts also switch to plain ASCII characters.

To apply this only to OpenClaw, without changing `TERM` for the rest of your
terminal session, add a wrapper to your shell startup file.

Bash (`~/.bashrc`) or zsh (`~/.zshrc`):

```bash
alias openclaw='TERM=linux openclaw'
```

fish:

```fish
function openclaw
    env TERM=linux openclaw $argv
end
funcsave openclaw
```

Open a new terminal, or reload the startup file, before running `openclaw`
again.

Notes:

- Processes started by that `openclaw` command inherit `TERM=linux`, so some
  colors or full-screen layouts may look simpler.
- This prompt-marker workaround is for Linux. On Windows, changing `TERM`
  can still affect other CLI output, such as table borders.

## Command tree

<Accordion title="Full command tree">

Run `<command> --help` for the current list. Plugins can add more commands.

```
openclaw [--dev] [--profile <name>] <command>
  openclaw
  setup
  onboard
  configure
  config
    get
    set
    patch
    unset
    file
    schema
    validate
  database
    prepare-state
    migration-capture
      capabilities
      create
      restore
    port
    restore-session-dependencies
    restore-migration-backup
    preflight
    preflight-agent
    verify-preservation
    ownership
      status
      claim
  completion
  doctor
  triage
  dashboard
  backup
    create
    verify
    restore
    sqlite
      create
      list
      verify
      restore
    git
      init
      create
      log
      verify
      restore
    enable
    disable
  migrate
    list
    plan <provider>
    apply <provider>
  storage
    list
    init <name>
    test <name>
  security
    audit
  secrets
    reload
    store
    audit
    configure
    apply
  reset
  uninstall
  update
    wizard
    status
    repair
    cleanup
  channels
    list
    status
    capabilities
    resolve
    logs
    dead-letters list|resubmit
    add
    remove
    login
    logout
  directory
    self
    peers list
    groups list|members
  skills
    search
    install
    update
    verify
    workshop list|changes|show|archive|restore
    list
    info
    check
  plugins
    list
    search
    inspect
    install
    uninstall
    update
    enable
    disable
    doctor
    build
    validate
    pack
    init
    registry
    marketplace list|entries|refresh
  workboard
    list
    create
    show
    dispatch
  memory
    status
    index
    reset
    search
    forget
    session-backfill
  transcripts
    list
    show
    path
  path
    resolve
    find
    set
    validate
    emit
  wiki
    status
    doctor
    init
    compile
    lint
    ingest
    okf import
    search
    get
    apply synthesis|metadata
    bridge import
    unsafe-local import
    chatgpt import|rollback
    obsidian status|search|open|command|daily
  message
    send
    broadcast
    poll
    react
    reactions
    read
    edit
    delete
    pin
    unpin
    pins
    permissions
    search
    thread create|list|reply
    emoji list|upload
    sticker send|upload
    role info|add|remove
    channel info|list
    member info
    voice status
    event list|create
    timeout
    kick
    ban
  agent
  agents
    list
    add
    delete
    bindings
    bind
    unbind
    set-identity
    team create
    render-blobster <design>
  templates
    create
    draft
    validate
    dev
    build
    inspect
    add <source>
    release <agent-id>
  attach
  acp
  mcp
    serve
    list
    show
    status
    doctor
    probe
    add
    set
    configure
    tools
    login
    logout
    reload
    unset
  status
  health
  sessions
    list
    cleanup
    tail
    export-trajectory
    export-trajectories
    archive <keys...>
    delete <keys...>
    import [catalogId] [threadId]
    force-kill <key>
    compact <key>
  audit
  tasks
    list
    audit
    maintenance
    show
    notify
    cancel
    flow list|show|cancel
  gateway
    auth-token
    call
    usage-cost
    health
    stability
    diagnostics export
    status
    probe
    discover
    install
    uninstall
    start
    stop
    suspend
    resume
    restart
    run
  worktrees
    list
    create
    remove
    restore
    gc
  daemon
    status
    install
    uninstall
    start
    stop
    restart
  logs
  system
    event
    heartbeat last|enable|disable
    presence
  models
    list
    status
    set
    set-image
    aliases list|add|remove
    fallbacks list|add|remove|clear
    image-fallbacks list|add|remove|clear
    scan
    auth list|add|login|setup-token|paste-token|paste-api-key|login-github-copilot
    auth order get|set|clear
  promos
    list
    claim <slug>
  infer (alias: capability)
    list
    inspect
    model run|list|inspect|providers|auth login|logout|status
    image generate|edit|describe|describe-many|providers
    audio transcribe|providers
    tts convert|voices|personas|providers|status|enable|disable|set-provider|set-persona
    video generate|describe|providers
    music providers
    web search|fetch|providers
    embedding create|providers
  sandbox
    list
    recreate
    explain
  cron
    status
    list
    get
    show
    add
    edit
    rm
    enable
    disable
    runs
    run
    scratch
  nodes
    status
    describe
    list
    pending
    approve
    reject
    rename
    invoke
    notify
    push
    canvas present|hide|navigate
    camera list|snap|clip
    screen record
    location get
  devices
    list
    remove
    clear
    approve
    reject
    rotate
    revoke
  users
    list
    link-email <email> --to <profileId>
    merge <sourceProfileId> --into <targetProfileId>
  id
    status
    rebind [--code <code>] [--kit-stdin] [--binding-seq <n>] [--yes] [--cancel]
    publish [--code <code>]
    reset [--status] [--cancel] [--yes]
    unlink [--yes]
  node
    run
    status
    install
    uninstall
    stop
    restart
  connect
  worker
  approvals
    get
    set
    allowlist add|remove
  exec-policy
    show
    preset
    set
  browser
    status
    start
    stop
    reset-profile
    tabs
    open
    focus
    close
    profiles
    create-profile
    delete-profile
    screenshot
    snapshot
    navigate
    resize
    click
    type
    press
    hover
    drag
    select
    upload
    fill
    dialog
    wait
    evaluate
    console
    pdf
  hooks
    list
    info
    check
    enable
    disable
    install
    update
  webhooks
    gmail setup|run
  proxy
    start
    run
    coverage
    sessions
    query
    blob
    purge
  pairing
    list
    approve
  pair
  qr
  clawbot
    qr
  docs
  dns
    setup
  resume
  tui
  chat (alias: tui --local)
  terminal (alias: tui --local)
```

</Accordion>

## Database

`openclaw database` moves databases between SQLite and PostgreSQL and checks them
before an upgrade. Most installations never need it. See
[Database schemas](/reference/database-schemas).

Stop the Gateway and embedded agents first. To move data between engines:

```bash
openclaw database port --to <postgres|sqlite> [--dry-run] [--json]
openclaw database port --family <state|agent|workboard|logbook|team-reports> --to <postgres|sqlite> [--dry-run] [--json]
openclaw database port --resume <manifest> [--json]
openclaw database port --rollback <manifest> [--json]
```

- `--family` moves one kind of data. Without it, all families move; this requires
  that they all use the same engine now.
- `--dry-run` checks the requirements and changes nothing.
- `--resume` and `--rollback` continue or undo an interrupted move. Pass
  `<stateDir>/recovery/database-port/manifest.json`, with no other options.
- You cannot roll back a completed move. Run a new `--to sqlite` move instead, which
  keeps data written since. Do this before you downgrade to an older version.

See the [port runbook](/gateway/postgresql#migrate-an-existing-installation).

### Prepare exact PostgreSQL shared state

`prepare-state` creates the PostgreSQL namespace for shared state when it does not
exist, or checks an existing one. It needs PostgreSQL configured for the `state`
family and the matching local [anchor](/gateway/postgresql#what-stays-local). It does
not move SQLite data and does not repair or migrate a namespace.

```bash
openclaw database prepare-state --expected-store-id <uuid> --expected-namespace <namespace> --json
```

| Required option                    | Value                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--expected-store-id <uuid>`       | The store UUID in the existing anchor. Do not create a new one.                                                                                                    |
| `--expected-namespace <namespace>` | The namespace in the anchor: `<schemaPrefix>_state_` plus the first 16 characters of the UUID without hyphens. `schemaPrefix` is `database.postgres.schemaPrefix`. |

The result is `prepared` (created) or `ready` (already valid). JSON includes `ok`,
`status`, `path`, `storeId`, `namespace`, and `schemaVersion`.

If it fails, check the profile, config, and anchor. For an incompatible or
incomplete namespace, use a compatible OpenClaw version or restore a matching
backup. Do not delete the namespace or edit its metadata.

### Exact SQLite migration capture

For external controllers that copy a running local Gateway. The controller must
first [suspend the Gateway](/cli/gateway/query#gateway-suspend) with its sessions
preserved and no pending writes. It then passes the same request and suspension IDs:

```bash
openclaw database migration-capture create --externally-quiesced --request-id <request> --suspension-id <suspension> --output <private-directory> --json
openclaw database migration-capture restore <capture> --target <empty-staging-directory> --manifest-sha256 <producer-digest> --json
```

- The Gateway stays suspended after the capture. The controller decides whether to
  resume or stop it.
- PostgreSQL sources are refused. Creating the archive can take up to 30 minutes.
- `--output` must be outside the state and config directories.
- `restore` only extracts files into an empty directory. It does not activate them. Keep
  the manifest digest that `create` reports; `restore` needs it. Use the restored files at the same state and config paths.
- For a stopped Gateway, pass `--base-archive` from the same stopped state instead of
  the suspension options.

<Warning>
Captures contain credentials and private data. Ordinary backups are sanitized; captures are not.
</Warning>

## Chat slash commands

Chat messages support commands such as `/status`. See
[slash commands](/tools/slash-commands).

## Usage tracking

`openclaw status --usage` and the Control UI show how much of your provider quota is
left. See [Usage tracking](/concepts/usage-tracking).

## Related

- [Slash commands](/tools/slash-commands)
- [Configuration](/gateway/configuration)
- [Environment](/help/environment)
