---
summary: "Host exec approvals: policy knobs, allowlists, safe bins, interpreter binding, and approval forwarding to chat"
read_when:
  - Configuring exec approvals or allowlists
  - Configuring safe bins or custom safe-bin profiles
  - Forwarding approvals to Slack/Discord/Telegram or other chat channels
  - Implementing a native approval client for a channel
  - Inspecting or revoking durable MCP tool grants
  - Implementing exec approval UX in the macOS app
  - Reviewing host-execution approval prompts from a sandboxed agent and their implications
title: "Exec approvals"
sidebarTitle: "Exec approvals"
---

Exec approvals are the **companion app / node host guardrail** for letting a
sandboxed agent run commands on a real host (`gateway` or `node`). Commands
run only when policy + allowlist + (optional) user approval all agree.
Approvals stack **on top of** tool policy and elevated gating. Gateway
full-session and qualifying elevated-full paths can skip host approval
evaluation. See the [strict inline-eval exceptions](/tools/exec#inline-eval-strictinlineeval).

For a mode-first overview of `deny`, `allowlist`, `ask`, `auto`, `full`,
Codex Guardian mapping, and ACPX harness permissions, see
[Permission modes](/tools/permission-modes).

<Note>
Outside the full-permission Gateway session exception described below,
effective policy is the **stricter** of `tools.exec.*` and approvals
defaults: approvals can only tighten config-derived security/ask, never
loosen them. If an approvals field is omitted, the `tools.exec` value is
used. Host exec also uses local approvals state on that machine - a
host-local `ask: "always"` in the execution host approvals document keeps
prompting even if session or config defaults request `ask: "on-miss"`.
An unconfigured node uses the same `full` / `off` baseline as the Gateway.
Node execution still checks the target policy before dispatch: caller
`allowlist` / `off` denies an unmatched command, and target `ask: "always"`
requires approval even when the caller requests `full` / `off`.
</Note>

## Who can review session approvals

A noncreator collaborator whose resolved Gateway role has
`sessions.others: "invited"` and who holds a session membership can list or resolve
only approvals raised by their own profile's turns, while the session remains
readable. This restriction does not apply to creators, administrators, role-wide
`view`, `suggest`, or `write` teammates, or legacy device-based approvers. Existing
approval scopes and reviewer/device bindings still govern every caller.

The Gateway records the initiating profile from authenticated turn authority,
not tool arguments or an approval request payload. Unattributed approvals do not
qualify as an invitee's own requests. The restriction covers exec, plugin, and
system-agent requests, generic lookup and history, session events and replay, and
approval notifications. Server-authenticated channel routes keep their separate
reviewer checks; an invitation never lets an agent approve its own action.

## Where it applies

Exec approvals are enforced locally on the execution host:

- **Gateway host** -> `openclaw` process on the gateway machine.
- **Node host** -> node runner (macOS companion app or headless node host).

### Trust model

- Gateway-authenticated callers are trusted operators for that Gateway.
- Paired nodes extend that trusted operator capability onto the node host.
- Approvals reduce accidental execution risk, but are **not** a per-user auth boundary or filesystem read-only policy.
- Once approved, a command can mutate files according to the selected host or sandbox filesystem permissions.
- Approved node-host runs bind the exact execution context: cwd, exact argv, env binding when present, and pinned executable path when applicable.
- Approval-backed commands bind every resolved command-segment executable and re-check it before launch. A changed resolution, including a new executable earlier on `PATH`, denies the run. See [Interpreter/runtime commands](/tools/exec-approvals#interpreter%2Fruntime-commands).
- For shell scripts and direct interpreter/runtime file invocations, OpenClaw also tries to bind one concrete local file operand. If that file changes after approval but before execution, the run is denied instead of executing drifted content.
- File binding is best-effort, not a complete model of every interpreter/runtime loader path. If exactly one concrete local file cannot be identified, OpenClaw refuses to mint an approval-backed run rather than pretend full coverage.

### Working directories in shell chains

An **Allow Always** approval tied to a directory still works for commands started
there. After a step such as `cd`, OpenClaw no longer assumes later commands run
in the starting directory, even if the directory change fails or returns to the
same location. An independent manual rule can still match, for example when
both the shell and the approved script use absolute paths.

If a later step needs the starting directory to match its approval, the chain
may prompt again or be denied when prompts are disabled. Approving the chain
is one-time only. For unattended jobs, set the working directory on the exec
request and run the command directly. Existing approvals need no migration.

### macOS split

OpenClaw keeps its native macOS human-approval panels out of Peekaboo screen
snapshots and refuses native computer input while approvals are pending, including
the menu-bar queue. Human approval controls remain usable. These native guards do
not cover browser automation, the separate CUA driver, or third-party automation
on the same machine. Do not combine ask-mode exec with unrestricted computer use
for a model you do not trust. This is hardening, not an isolation boundary.

The macOS app handles approvals and execution for its built-in node. A separate
headless node checks approvals and runs commands locally by default. See
[macOS IPC](/platforms/mac/xpc) to route that node through the app and
[macOS permissions](/platforms/mac/permissions#apple-events-automation) to
check which app needs Automation access.

### macOS IPC flow

This flow applies to the app's built-in node and to headless nodes started with
`OPENCLAW_NODE_EXEC_HOST=app`. A headless node runs commands locally by default.

```
Gateway -> Node Service (WS)
                 |  IPC (UDS + token + HMAC + TTL)
                 v
             Mac App (UI + approvals + system.run)
```

- Unix socket mode `0600`, token stored in the local client credentials store.
- Same-UID peer check.
- Challenge/response (nonce + HMAC token + request hash) + short TTL.

## Inspecting the effective policy

| Command                                                          | What it shows                                                                                         |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `openclaw approvals get` / `--gateway` / `--node <id\|name\|ip>` | Requested policy, host policy sources, and the effective result.                                      |
| `openclaw exec-policy show`                                      | Terminal tool policies and local command approvals; add `--session <key>` for a session tool preview. |
| `openclaw exec-policy set` / `preset`                            | Synchronize the local requested policy with the local host approvals document in one step.            |

<Note>
Per-session `/exec` overrides are not included. Run `/exec` in the relevant session to inspect its current defaults. See [session overrides](/tools/exec#session-overrides-%2Fexec).
</Note>

Tool availability and command approvals are separate: a `messaging` tool
profile can exclude `exec` and `process` even when approvals permit commands.
`exec-policy show` explains local exclusions offline and identifies the policy
source. `--session <key>` previews tools from saved session settings. Inclusion
does not guarantee execution, and absence does not prove a tool is disabled.
Verify execution in a run; command approvals still apply.
Use `--agent <id>` to select an agent and `--verbose` for all approval scopes.

Full CLI reference (flags, JSON output, allowlist add/remove): [Approvals CLI](/cli/approvals).

When a local scope requests `host=node`, `exec-policy show` reports that
scope as node-managed at runtime instead of treating the local approvals
file as the source of truth.

If the companion app UI is **not available**, any request that would
normally prompt is resolved by the **ask fallback** (default: `deny`).

## Settings and storage

Approval policy lives in the selected shared state database on the execution host.
For SQLite, `OPENCLAW_STATE_DIR` selects the state directory. When it is unset,
OpenClaw uses the active profile's state directory (`~/.openclaw` for the default
profile or `~/.openclaw-<profile>` for a named profile such as
`OPENCLAW_PROFILE=work`).

```text
$OPENCLAW_STATE_DIR/state/openclaw.sqlite#exec_approvals_config
# Default profile without an override
~/.openclaw/state/openclaw.sqlite#exec_approvals_config
# Named profile without an override
~/.openclaw-<profile>/state/openclaw.sqlite#exec_approvals_config
```

The `#exec_approvals_config` suffix is a display locator for the singleton row,
not part of the database filename. With PostgreSQL selected, that row lives in
the selected PostgreSQL database. The row keeps the JSON document shown below.

The macOS app reads and edits this policy through its matching bundled CLI,
including on remote-only Macs. An older CLI on `PATH` does not replace it. The
selected profile, state directory, and explicit config path still select the
local policy. Saving a policy requires the last observed hash; a stale save
fails and must be reloaded. Policy edits that keep a pending command allowed do
not deny it.

An unavailable policy owner or PostgreSQL database denies native execution with an
`Exec policy unavailable` diagnostic. Inspect `openclaw gateway status` and the
selected database, or update the app if its bundled operation is missing.
Unbundled development builds need a matching local CLI. Stopping the Gateway
permits offline policy operations only when the selected database remains
reachable. A policy snapshot shown in the UI cannot authorize execution.

Socket paths and authentication tokens live separately in the local
`client/credentials.sqlite` store under the resolved client state root. The
default approval socket is `$OPENCLAW_STATE_DIR/exec-approvals.sock` when the
variable is set. Otherwise, `exec-approvals.sock` is in the active profile's
state directory (`~/.openclaw` or `~/.openclaw-<profile>`).

Keep the app and local CLI compatible when updating or rolling back. An older
app reads the same SQLite policy row but cannot read PostgreSQL policy. A new
app with an older CLI or Gateway that lacks the policy operation denies
execution with a diagnostic. Restoring an older policy snapshot rewinds
permissions and is not a rollback step.

State directories are independent trust scopes. When `OPENCLAW_STATE_DIR`
points somewhere else, OpenClaw never imports or archives approvals from the
default state directory. Configure approvals separately for the custom state
directory. If the active state directory still contains a legacy
`exec-approvals.json`, stop the Gateway and run `openclaw doctor --fix` once to
import it. Doctor also imports legacy `plugin-binding-approvals.json` only when
it belongs to the active state directory.

Doctor treats `null` `lastUsedAt` or `lastUsedCommand` values in legacy
allowlist entries as absent. Other malformed fields or conflicting legacy
policies are preserved for recovery: the Gateway and node host start degraded
with SQLite approvals still authoritative, and Status and Doctor report the
retained warning. Without canonical policy, exec approvals remain unavailable
until migration succeeds. Stop any older node host or external writer still
changing the legacy file, reconcile it with the intended policy, then run
`openclaw doctor --fix` against the same state directory. Verify with
`openclaw approvals get` using the same state directory.

Example shared policy (socket credentials are held by the local client):

```json
{
  "version": 1,
  "defaults": {
    "security": "deny",
    "ask": "on-miss",
    "askFallback": "deny",
    "autoAllowSkills": false
  },
  "agents": {
    "main": {
      "security": "allowlist",
      "ask": "on-miss",
      "askFallback": "deny",
      "autoAllowSkills": true,
      "allowlist": [
        {
          "id": "B0C8C0B3-2C2D-4F8A-9A3C-5A4B3C2D1E0F",
          "pattern": "~/path/to/**/bin/rg",
          "argPattern": "sha256:argv:...",
          "source": "allow-always",
          "lastUsedAt": 1737150000000,
          "lastResolvedPath": "/Users/user/Projects/.../bin/rg"
        },
        {
          "pattern": "~/path/to/**/bin/ls"
        }
      ],
      "mcpTools": [
        {
          "server": "project-docs",
          "tool": "publish_page",
          "source": "allow-always",
          "addedAt": 1737150000000
        }
      ]
    }
  }
}
```

## Policy knobs

### `tools.exec.mode`

`tools.exec.mode` is the preferred normalized policy surface for host exec:

| Value       | Behavior                                                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `deny`      | Block host exec.                                                                                                                              |
| `allowlist` | Run only allowlisted commands without asking.                                                                                                 |
| `ask`       | Use allowlist policy and ask on misses.                                                                                                       |
| `auto`      | Run allowlist matches directly; review eligible misses with `allow` (once), `deny` (reason returned to the agent), or `ask` (human approval). |
| `full`      | Run host exec without ordinary policy prompts; see strict inline-eval behavior below.                                                         |

Doctor migrates supported legacy `tools.exec.security` / `tools.exec.ask` pairs
to `tools.exec.mode`. If a deploy script, template, or config generator still
sends the old fields, `config patch` and Gateway `config.patch` reject the mixed
policy without changing the file. Update that source in the same exec object
named by the error, including `agents.entries.<agentId>.tools.exec` for an agent
override. Replace `security` / `ask` with the suggested `mode` value when an exact
equivalent exists. For example, `security: "full", ask: "off"` becomes `mode: "full"`.

An incomplete pair needs an explicit choice of the intended policy before
conversion. Pairs with `ask: "always"`, or `security: "full", ask: "on-miss"`,
have no exact mode equivalent: retain both legacy fields and remove `mode` from
that same object to keep their policy. Preserve other exec settings when replacing
an object. Run `openclaw doctor --fix` for a saved file that still needs migration.
Running it again does not update a stale deployment source.

### `exec.security`

<ParamField path="security" type='"deny" | "allowlist" | "full"'>
  - `deny` - block all host exec requests.
  - `allowlist` - allow only allowlisted commands.
  - `full` - do not require an allowlist match. This does not grant elevated access.

Default is `full` for gateway/node hosts. A `sandbox` host defaults to
`deny` instead.
</ParamField>

### Permanent exec grants (`allowAlways`)

Set `allowAlways: false` in the host approvals document to offer only **Allow
once** and **Deny** for new exec approvals. This is a host policy setting, not a
`tools.exec` or per-command argument. It defaults to `true` when omitted.
Resolution is per agent: `agents.<id>.allowAlways`, then
`agents["*"].allowAlways`, then `defaults.allowAlways`. An explicit agent value
can override the wildcard or default in either direction.

Combine it with `security: "allowlist"` and `ask: "on-miss"` to keep approved
commands running automatically while requiring a one-time decision for misses.
For example, merge this field into your existing defaults without replacing
other settings or allowlists:

```json
{ "defaults": { "allowAlways": false } }
```

The restriction applies to new command grants and automation standing grants,
including typed and RPC decisions. Existing grants and manual allowlist rules
remain usable until revoked; one-time approval does not add a reusable rule.
Operators can still edit policy and allowlists deliberately. MCP tool grants
and other approval kinds are unchanged. Setting `true` does not override
`ask: "always"`, one-shot transports, or commands that cannot be persisted safely.

Configure each execution host separately using [Approvals CLI](/cli/approvals).
Gateway/headless hosts and the macOS companion use this setting; Windows
companion host-native rules are a separate policy surface. Update both the
Gateway and the execution host before enabling this setting. Changing the
effective value invalidates pending execution approvals, including one-time
approvals. A pending automation approval cannot mint a new standing grant
after the host disables permanent grants.

### `exec.ask`

<ParamField path="ask" type='"off" | "on-miss" | "always"'>
  Configured ask policy for host exec. Controls the baseline approval
  prompt behavior from `tools.exec.mode` and host approvals defaults.
  Default is `off`. The per-call `ask` tool parameter (see
  [Exec tool](/tools/exec#parameters)) can only harden that baseline, and
  channel-origin model calls ignore it when the effective host ask is `off`.

- `off` - no ordinary policy prompts. Separately enabled strict inline-eval checks can still require approval.
- `on-miss` - prompt only when the allowlist does not match.
- `always` - prompt on every command. `allow-always` durable trust does **not** suppress prompts when effective ask mode is `always`.

</ParamField>

### `askFallback`

<ParamField path="askFallback" type='"deny" | "allowlist" | "full"'>
  Resolution when a prompt is required but no UI is reachable (or the
  prompt times out). Defaults to `deny` when omitted.

- `deny` - block.
- `allowlist` - allow only if allowlist matches.
- `full` - add no stricter fallback limit to the active security policy. Allowlist restrictions and explicit-approval requirements, such as recognized strict inline-eval forms, still apply.

</ParamField>

### `tools.exec.strictInlineEval`

<ParamField path="strictInlineEval" type="boolean" default="false">
  When ordinary host approval evaluation runs, `true` treats recognized
  inline code-eval forms as approval-only, including under ordinary
  `full`/`off` policy or an allowlisted interpreter binary. Defense-in-depth
  for interpreter loaders that do not map cleanly to one stable file operand.
</ParamField>

Examples that strict mode catches: `python -c`, `node -e`/`--eval`/`-p`,
`ruby -e`, `perl -e`/`-E`, `php -r`, `lua -e`, `osascript -e` (also `awk`,
`sed`, `make`, `find -exec`, and `xargs` inline forms).

On that approval path, these commands need reviewer or explicit approval. With
`tools.exec.mode: "auto"`, eligible commands receive an `allow`, `deny`, or `ask`
verdict. The reviewer may grant one low- or medium-risk execution, return a denial
reason to the agent, or ask a human. Gateway commands must pass mutable-file
binding checks, but do not need a rendered command with pinned paths to receive
review. POSIX login or interactive shell wrappers skip the reviewer and require
human approval; see [Interpreter/runtime commands](/tools/exec-approvals#interpreter%2Fruntime-commands).
`Codex app-server` command approvals that reach the reviewer fallback ask a
human because their approval requests do not expose an enforceable resolved
executable.
`allow-always` does not persist new allowlist entries for inline-eval commands.

Configured `tools.exec.mode: "full"` alone does not bypass this setting. On
the Gateway, a full-permission session with effective security `full` and
ask `off` skips host approval evaluation. Permitted elevated-full execution
also skips it when both exec and host approval policies allow `full`/`off`.
Those paths skip strict inline-eval detection. Ask-only tightening of a full
session restores the approval path while retaining its host-file-floor
exception. See [Inline eval](/tools/exec#inline-eval-strictinlineeval).

### `tools.exec.commandHighlighting`

<ParamField path="commandHighlighting" type="boolean" default="false">
  Presentation only: when enabled, OpenClaw may attach parser-derived
  command spans so Web approval prompts can highlight command tokens. Does
  **not** change `security`, `ask`, allowlist matching, strict inline-eval
  behavior, approval forwarding, or command execution.
</ParamField>

Set globally under `tools.exec.commandHighlighting` or per agent under
`agents.entries.*.tools.exec.commandHighlighting`.

## YOLO mode (no-approval)

To run host exec without approval prompts, open **both** policy layers:
requested exec policy in OpenClaw config (`tools.exec.*`) **and**
host-local approvals policy in the execution host approvals document.

For ordinary configured full-mode execution of recognized inline-eval forms
without prompts, leave `tools.exec.strictInlineEval` unset or set it to
`false` (the default). If detection runs with strict mode enabled,
`askFallback: "full"` does not replace reviewer or explicit approval. The
Gateway session and elevated exceptions described above skip that detection.

Omitted `askFallback` defaults to `deny`. Set host `askFallback` to `full`
explicitly when a no-UI approval prompt should fall back to allow.

| Layer              | YOLO setting               |
| ------------------ | -------------------------- |
| `tools.exec.mode`  | `full` on `gateway`/`node` |
| Host `askFallback` | `full`                     |

<Warning>
**Important distinctions:**

- `tools.exec.host=auto` chooses **where** exec runs: sandbox when available, otherwise gateway.
- YOLO chooses **how** host exec is approved: `security=full` plus `ask=off`.
- YOLO does **not** add a separate heuristic command-obfuscation approval gate on top of the configured host exec policy. Exec has no script-preflight rejection layer in any mode. If both sides allow full/off and strict inline eval is disabled, ordinary path aliases and inline scripts do not require approval binding. Restrictive policy and later policy changes remain enforced.
- `auto` does not make node or gateway routing a free override from a sandboxed session. Per-call `host=node` and `host=gateway` requests are allowed from `auto` only when no sandbox runtime is active. For a stable non-auto default, set `tools.exec.host` or use `/exec host=...` explicitly.

</Warning>

For OpenClaw-managed Claude sessions, OpenClaw launches Claude Code in its
`default` permission mode. OpenClaw's effective exec policy remains
authoritative through native tool hooks and permission requests, including YOLO and
restrictive policies, even if raw Claude backend args request
`bypassPermissions`.

If you want a more conservative setup, tighten OpenClaw exec policy back to
`allowlist` / `on-miss` or `deny`.

### Persistent gateway-host "never prompt" setup

<Steps>
  <Step title="Set the requested config policy">
    ```bash
    openclaw config set tools.exec.host gateway
    openclaw config set tools.exec.mode full
    openclaw config set tools.exec.strictInlineEval false
    openclaw gateway restart
    ```
  </Step>
  <Step title="Match the host approvals document">
    ```bash
    openclaw approvals set --stdin <<'EOF'
    {
      version: 1,
      defaults: {
        security: "full",
        ask: "off",
        askFallback: "full"
      }
    }
    EOF
    ```
  </Step>
</Steps>

### Local shortcut

```bash
openclaw exec-policy preset yolo
```

Updates both local `tools.exec.host/security/ask` and the local approvals
file defaults (including `askFallback: "full"`). It is local-only: stop a
running Gateway through its service owner before using `exec-policy set` or
`preset`; these commands refuse before changing policy while another live Gateway
owns the state. To change gateway-host or node-host approvals remotely, use
`openclaw approvals set --gateway` or
`openclaw approvals set --node <id|name|ip>`.

A Gateway policy change that withdraws permission may be refused while a cron
command is starting. Retry after command startup settles; the refusal leaves the
previous policy in place.

Other built-in presets: `cautious` (`host=gateway`, `security=allowlist`,
`ask=on-miss`, `askFallback=deny`) and `deny-all` (`host=gateway`,
`security=deny`, `ask=off`, `askFallback=deny`). Apply the same way:
`openclaw exec-policy preset cautious`.

To set individual fields instead of a full preset, use `openclaw exec-policy set --host <auto|sandbox|gateway|node> --security <deny|allowlist|full> --ask <off|on-miss|always> --ask-fallback <deny|allowlist|full>` with any subset of those flags.

### Node host

Apply the same approvals document on the node instead:

```bash
openclaw approvals set --node <id|name|ip> --stdin <<'EOF'
{
  version: 1,
  defaults: {
    security: "full",
    ask: "off",
    askFallback: "full"
  }
}
EOF
```

<Note>
**Local-only limitations:**

- `openclaw exec-policy` does not synchronize node approvals.
- `openclaw exec-policy set --host node` is rejected.
- Node exec approvals are fetched from the node at runtime. Inspect them with
  `openclaw approvals get --node <id|name|ip>` and replace them with
  `openclaw approvals set --node <id|name|ip> --file <path>` (or `--stdin`); see the
  [Approvals CLI](/cli/approvals).

</Note>

### Session and turn shortcuts

- `/exec security=full ask=off <task>` requests that policy for the current message only. Include the task in the same message. A standalone directive does not affect the next message. Session permission modes and host policy can still restrict the request.
- `/elevated full` is a break-glass shortcut that skips exec approvals only
  when both the requested policy and the host approvals document resolve to
  `security: "full"` and `ask: "off"`. A stricter host file, such as `ask:
  "always"`, still prompts.

Outside the full-permission Gateway session exception, if the host approvals
document stays stricter than config, the stricter host policy still wins.

## Allowlist (per agent)

Allowlists are **per agent**. If multiple agents exist, switch which agent
you are editing in the macOS app. Patterns are glob matches.

Patterns can be resolved binary path globs or bare command-name globs.
Bare names match only commands invoked through `PATH`, so `rg` can match
`/opt/homebrew/bin/rg` when the command is `rg`, but **not** `./rg` or
`/tmp/rg`. Use a path glob to trust one specific binary location.
For `host=node`, the Gateway checks node allowlists without its own `PATH`, so a
bare command such as `git push` never matches a node allowlist entry. Have the agent
invoke the binary by its path, for example `/opt/homebrew/bin/git push`, or
choose **Always allow here** on the approval card.

Use `agents.main` when submitting an exec approval policy. The Gateway, node host,
and local CLI reject writes that include `agents.default`.

OpenClaw refuses to load saved policies that still use `agents.default` or
`commandText`. Run `openclaw doctor --fix` to move `agents.default` to `agents.main`
and drop `commandText` from saved policy. `openclaw update` runs the same migration.
See [Exec approval policy](/gateway/doctor/config-migrations#exec-approval-policy).

Shell chains such as `echo ok && pwd` still need every top-level segment
to satisfy allowlist rules.

Examples:

- `rg`
- `~/path/to/**/bin/peekaboo`
- `~/.local/bin/*`
- `/opt/homebrew/bin/rg`

Ordinary spaces, tabs, and line feeds remain eligible for automatic allowlist
matching. Commands with syntax the parser cannot fully analyze cannot satisfy
automatic allowlist matching, but OpenClaw still checks the commands it recovers
for protected operations before normal approval handling. Some commands are
rejected before allowlist matching in every security mode; see
[Exec tool](/tools/exec#parameters).

### Restricting arguments with argPattern

Add `argPattern` when an allowlist entry should match a binary and a
specific argument shape. OpenClaw uses ECMAScript (JavaScript) regular
expression semantics on every host and evaluates the expression against
the parsed command arguments, excluding the executable token (`argv[0]`).
For hand-authored entries, arguments are joined with a single space, so
anchor the pattern when you need an exact match.

```json
{
  "version": 1,
  "agents": {
    "main": {
      "allowlist": [
        {
          "pattern": "python3",
          "argPattern": "^safe\\.py$"
        }
      ]
    }
  }
}
```

This permits `python3 safe.py`, not `python3 other.py`. Replace any matching
path-only rule rather than adding a narrower rule alongside it. Unmatched
arguments can fall back to the broad rule. For BusyBox and Toybox, that
can include shell applets.

Entries saved by approval flows use an internal separator format for exact
argv matching. Prefer the UI or approval flow to regenerate those entries
instead of hand-editing the encoded value. If OpenClaw cannot parse argv
for a command segment, entries with `argPattern` do not match.

Generated `allow-always` entries are bound to both the exact argv and the working
directory where you approved them. Choosing **Always allow here** authorizes the
same command only in that directory. Running it elsewhere is an allowlist miss.

Generated entries saved before 2026.8.1 are not directory-bound and are inactive.
`openclaw update` or `openclaw doctor --fix` removes them. Rerun an affected
workflow and choose **Always allow here** to create the replacement. Manual
allowlist rules are not changed. For a manual path-only rule, omit both `source`
and `argPattern`.

Each allowlist entry supports:

| Field              | Meaning                                                                  |
| ------------------ | ------------------------------------------------------------------------ |
| `pattern`          | Resolved binary path glob or bare command-name glob                      |
| `argPattern`       | ECMAScript argv regex or generated exact-argv hash; omitted is path-only |
| `id`               | Stable opaque ID; generated as a UUID when absent                        |
| `source`           | Generated entry source, such as `allow-always`; omit for manual entries  |
| `commandText`      | Legacy plaintext input; saved entries need `openclaw doctor --fix`       |
| `lastUsedAt`       | Last-used timestamp                                                      |
| `lastUsedCommand`  | Last command that matched; omitted for generated hashed argv entries     |
| `lastResolvedPath` | Last resolved binary path                                                |

### Shell chaining, wrappers, and multiplexers

Shell chaining (`&&`, `||`, `;`) is allowed when every top-level segment
satisfies the allowlist (including safe bins or skill auto-allow). Redirections
remain unsupported in allowlist mode. Command substitution (`$()` / backticks) is
rejected during allowlist parsing, including inside double quotes; use single
quotes if you need literal `$()` text. Standalone variable assignments whose
value uses arithmetic (`$((...))`) or braced (`${...}`) expansion, or whose name
or compound-array value has a subscript, are also rejected because bash can evaluate
them recursively; plain `x=$HOME` and unkeyed arrays are still allowed. Leading environment assignments
(`NAME=value cmd` and `NAME+=value cmd`) are never satisfied by the allowlist
alone.

On macOS companion-app approvals, raw shell text containing shell control or
expansion syntax (`&&`, `||`, `;`, `|`, `` ` ``, `$`, `<`, `>`, `(`, `)`) is
treated as an allowlist miss unless the shell binary itself is allowlisted.

For shell wrappers (`bash|sh|zsh ... -c/-lc`), request-scoped env overrides are
reduced to a small explicit allowlist (`TERM`, `LANG`, `LC_*`, `COLORTERM`,
`NO_COLOR`, `FORCE_COLOR`).

For `allow-always` decisions in allowlist mode, transparent dispatch wrappers
(for example `env`, `flock`, `nice`, `nohup`, `stdbuf`, `timeout`) persist the
inner executable path instead of the wrapper path. Shell multiplexers
(`busybox`, `toybox`) are unwrapped for shell applets (`sh`, `ash`, etc.) the
same way. If a wrapper or multiplexer cannot be safely unwrapped, no allowlist
entry is persisted automatically.

Package-manager exec forms (`npx`, `npm exec`, `pnpm exec|dlx|node`,
`yarn exec|dlx`, `bunx`) resolve commands through the project or registry. Their
allowlist entries therefore match the package manager itself. "Always allow
here" binds the manager's complete arguments and working directory, so repeating
the approved command does not prompt again. An entry for `git` does not cover
`npx git status`; existing inner-command grants require a fresh approval for
the package-manager command. A manual path-only entry for `npx` grants broad
access to that package manager. The existing one-shot restrictions for
`--package`, `-C`, `--workspace`, and inline shell commands still apply.

If you allowlist interpreters like `python3` or `node`, prefer
`tools.exec.strictInlineEval=true` so inline eval still requires reviewer or
explicit approval. In strict mode, `allow-always` can still persist benign
interpreter/script invocations, but inline-eval carriers are not persisted
automatically.

## Safe bins (stdin-only)

`tools.exec.safeBins` names **stdin-only** binaries (for example `cut`) that
run in allowlist mode **without** explicit allowlist entries. Safe bins reject
positional file args and path-like tokens, so they can only operate on the
incoming stream. Treat this as a narrow fast-path for stream filters, not a
general trust list.

<Warning>
Do **not** add interpreter or runtime binaries (for example `python3`, `node`,
`ruby`, `bash`, `sh`, `zsh`) to `safeBins`. If a command can evaluate code,
execute subcommands, or read files by design, prefer explicit allowlist entries
and keep approval prompts enabled. Custom safe bins must define an explicit
profile in `tools.exec.safeBinProfiles.<bin>`.
</Warning>

Default safe bins:

[//]: # "SAFE_BIN_DEFAULTS:START"

`cut`, `uniq`, `head`, `tail`, `tr`, `wc`

[//]: # "SAFE_BIN_DEFAULTS:END"

`grep` and `sort` are not in the default list. If you opt in, keep explicit
allowlist entries for their non-stdin workflows. For `grep` in safe-bin mode,
provide the pattern with `-e`/`--regexp`; positional pattern form is rejected
so file operands cannot be smuggled as ambiguous positionals.

### Argv validation and denied flags

Validation depends only on the argument structure (no host filesystem existence
checks), which prevents file-existence oracle behavior from allow/deny
differences. File-oriented options are denied for default safe bins; long
options must be recognized (unknown flags and ambiguous abbreviations are
rejected). Recognized read-only boolean flags of the default bins (for example
`wc -l`, `tr -d`, `uniq -c`) are accepted, while unrecognized short flags are rejected by safe-bin validation and fall through to the configured approval policy, including the
automatic reviewer in `mode=auto`.

Denied flags by safe-bin profile:

[//]: # "SAFE_BIN_DENIED_FLAGS:START"

- `grep`: `--dereference-recursive`, `--directories`, `--exclude-from`, `--file`, `--recursive`, `-R`, `-d`, `-f`, `-r`
- `jq`: `--argfile`, `--from-file`, `--library-path`, `--rawfile`, `--slurpfile`, `-L`, `-f`
- `sort`: `--compress-program`, `--files0-from`, `--output`, `--random-source`, `--temporary-directory`, `-T`, `-o`
- `tail`: `--follow`, `--retry`, `-F`, `-f`
- `wc`: `--files0-from`

[//]: # "SAFE_BIN_DENIED_FLAGS:END"

Safe bins also force argv tokens to be treated as **literal text** at execution
time (no globbing and no `$VARS` expansion) for stdin-only segments, so
patterns like `*` or `$HOME/...` cannot be used to smuggle file reads. `awk`,
`sed`, and `jq` are always denied as safe bins because their semantics cannot be
validated to stdin-only: `jq` can read environment data and load jq code from
modules or startup files. Use an explicit allowlist entry or approval prompt for
those tools instead of `safeBins`.

### Trusted binary directories

Safe bins must resolve from trusted binary directories (system defaults plus
optional `tools.exec.safeBinTrustedDirs`). `PATH` entries are never auto-trusted.
Default trusted directories are intentionally minimal: `/bin`, `/usr/bin`. If
your safe-bin executable lives in package-manager/user paths (for example
`/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin`, `/snap/bin`), add them
explicitly to `tools.exec.safeBinTrustedDirs`.

Trust is checked against the resolved real path. When a safe bin is a link to a
binary with a different name (for example `/usr/bin/tr -> /bin/busybox`), it
runs through the link so multi-call binaries start the named tool.

### Safe bins versus allowlist

| Topic            | `tools.exec.safeBins`                                  | Allowlist (SQLite exec approvals document)                                         |
| ---------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Goal             | Auto-allow narrow stdin filters                        | Explicitly trust specific executables                                              |
| Match type       | Executable name + safe-bin argv policy                 | Resolved executable path glob, or bare command-name glob for PATH-invoked commands |
| Argument scope   | Restricted by safe-bin profile and literal-token rules | Path match by default; optional `argPattern` can restrict parsed argv              |
| Typical examples | `head`, `tail`, `tr`, `wc`                             | `jq`, `python3`, `node`, `ffmpeg`, custom CLIs                                     |
| Best use         | Low-risk text transforms in pipelines                  | Any tool with broader behavior or side effects                                     |

Configuration location:

| Key                  | Where                                                                                              | Notes                                        |
| -------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `safeBins`           | `tools.exec.safeBins` or per-agent `agents.entries.*.tools.exec.safeBins`                          |                                              |
| `safeBinTrustedDirs` | `tools.exec.safeBinTrustedDirs` or `agents.entries.*.tools.exec.safeBinTrustedDirs`                |                                              |
| `safeBinProfiles`    | `tools.exec.safeBinProfiles` or `agents.entries.*.tools.exec.safeBinProfiles`                      | Per-agent profile keys override global keys. |
| Allowlist entries    | Host approvals document `agents.<id>.allowlist`, Control UI, or `openclaw approvals allowlist ...` |                                              |

- `openclaw security audit` warns with `tools.exec.safe_bins_interpreter_unprofiled` when interpreter/runtime bins appear in `safeBins` without explicit profiles.
- `openclaw security audit` warns with `tools.exec.safe_bin_profiles_unbounded` when a configured custom profile has no `maxPositional`, because it can accept file operands when enabled in `safeBins`. This includes per-agent profiles and explicit overrides of built-in profiles.
- `openclaw doctor --fix` scaffolds missing custom `safeBinProfiles.<bin>` entries as `{ maxPositional: 0 }`: stdin-only, with no positional arguments. Bins with built-in profiles and interpreter/runtime bins are not auto-scaffolded; existing explicit profiles are left unchanged.

Custom profile example:

```json5
{
  tools: {
    exec: {
      safeBins: ["myfilter"],
      safeBinProfiles: {
        myfilter: {
          minPositional: 0,
          maxPositional: 0,
          allowedValueFlags: ["-n", "--limit"],
          deniedFlags: ["-f", "--file", "-c", "--command"],
        },
      },
    },
  },
}
```

## Interpreter/runtime commands

Approval-backed interpreter/runtime runs are intentionally conservative:

- Exact argv/cwd/env context is always bound.
- On the gateway, the whole ordinary external dispatch chain (each original wrapper executable
  and the final command-segment executable) is bound before human or automatic review and
  re-checked before launch. Node hosts capture the same identities during local policy
  evaluation and re-check them before dispatch.
  Protected executables use resolved real-path identity only; writable executables also use a
  content hash. A changed resolution, including a new executable earlier on `PATH`, denies the run.
  Identity-only binding does not restrict otherwise eligible `allow-always` decisions.
- Direct shell script and direct runtime file forms are best-effort bound to one concrete local
  file snapshot.
- Common package-manager wrapper forms that still resolve to one direct local file (for example
  `pnpm exec`, `pnpm node`, `npm exec`, `npx`) are unwrapped before binding.
- If OpenClaw cannot identify exactly one concrete local file for an interpreter/runtime command
  (for example package scripts, eval forms, runtime-specific loader chains, or ambiguous multi-file
  forms), approval-backed execution is denied instead of claiming semantic coverage it does not
  have.
- For those workflows, prefer sandboxing, a separate host boundary, or an explicit trusted
  allowlist/full workflow where the operator accepts the broader runtime semantics.

For remote node commands, the human approval plan pins the direct executable and a single
script-operand snapshot. It does not carry every executable identity inside a shell wrapper
across the approval wait. Identity revalidation for those inner commands starts when the
approved invocation reaches the node's local policy evaluation, so it does not detect
substitutions made earlier in the remote approval wait.

In `mode=auto`, reviewer-approved unpinned execution requires the complete dispatch chain to be
identity-bound. The authorization plan must succeed, every candidate must use direct transport,
and every wrapper and final executable must have a recorded executable operand. Pinned commands
retain their existing review behavior.

Shell `-c` wrappers, `env` with assignments, `xcrun`, BusyBox/Toybox applets, shell
`builtin`/`command`/`exec` dispatch, and anything else whose complete chain cannot be bound skip
automatic review with `Exec auto-review skipped: dispatch chain cannot be bound`. When existing
binding checks succeed, these forms take the human approval path. Plain commands and
transparent `env` without assignments remain eligible when all executable identities are bound.
A gateway reviewing a remote node command accepts a prepared pinned direct command, including
the node's own built-in POSIX shell transport around one direct absolute executable with static
arguments. User-supplied shell or dispatch wrappers, bare executable names, and unquoted globs
still require a human because the gateway cannot inspect the node's executable binding.
Every external wrapper's own executable file must still resolve.

In `mode=auto`, user-supplied POSIX login or interactive shell wrappers skip the reviewer. Bindable commands,
such as `bash -lc 'printf ok'`, require human approval because their implicit startup files are
outside operand binding. The gateway rejects interactive code-loading options such as `-i`,
`--interactive`, and combined `-ic`, so those commands remain denied rather than creating a
human approval request.

## MCP tool grants

For Gateway-hosted Codex runs, **Allow Always** can save a durable grant for one
MCP tool on a server configured in `mcp.servers`. The Gateway writes the grant
to `agents.<agentId>.mcpTools` in this same approvals document. It covers the
exact agent, configured server name, and tool name, **with any arguments**.
It does not grant access to other agents, servers, or tools.
For an agent literally named `default`, OpenClaw offers only `allow-once` or
`deny` on approval prompts and saves no durable allowlist or MCP grants.

Each entry has `server`, `tool`, `source: "allow-always"`, and `addedAt`
(Unix milliseconds). `lastUsedAt` is optional. Codex apps, native plugin
servers, and computer-use servers do not receive OpenClaw MCP tool grants.
OpenClaw only mints a grant when durable persistence is offered and it can
unambiguously match the approval to a live Gateway-owned tool call. Otherwise
Codex's native/session behavior applies.

Grants apply when the server's `codex.defaultToolsApprovalMode` is `auto` or
unspecified. Explicit `prompt` wins over a stored grant and keeps asking.
Explicit `approve` already bypasses per-call approval. See
[Codex tool approvals](/cli/mcp#codex-tool-approvals).

The durable grant is read when OpenClaw next prepares the Codex thread
configuration and hook registration, such as for a new session or after a
restart. The current session continues using Codex's remembered decision.

To inspect grants, run `openclaw approvals get --gateway`. To revoke one,
export the document, remove its entry from `agents.<agentId>.mcpTools`, and
replace the document with the existing `set` command:

```bash
openclaw approvals get --gateway --json | jq '.file' > approvals.json
# Edit approvals.json, preserving other settings, allowlists, and grants.
openclaw approvals set --gateway --file approvals.json
```

Omit `--gateway` from both commands to edit local approvals. Revocation takes
effect at the next thread preparation/registration too. Start a new session
or restart to discard the active session's remembered approval. If Codex also
persisted a separate approval in its native config, remove that native grant
there as well.

## Standing grants for automations

Approvals raised by gateway-host automation (cron) runs are delivered only to
connected exec approval clients: the Control UI, the macOS/iOS/Android apps,
and API clients that declare the `approvals` or `exec-approvals` capability.
The TUI does not render exec approval cards, and chat channels never receive
automation approvals, which would repeat a card on every occurrence. While a reviewer
surface is connected, the scheduled run waits for the decision like an
interactive run. Automations are single-flight, so at most one card per job
is pending at a time. With no approval surface connected, the request is
denied immediately and the run's error explains the policy fix. Node-host
automation execs keep the fully headless policy (no cards).

When an approval originates from an automation's isolated run, resolving it
with **Always allow** does not write a JSON allowlist entry. Instead the
Gateway mints a scoped standing grant bound to that exact agent, automation,
job configuration, and operation (command text, working directory, and
requested environment). Later occurrences of the same job execute that exact
operation without prompting while the grant is valid. Automation approval cards
carry a scope line describing exactly what Always allow will mint.

Discord and Slack pending exec cards keep the beginning and end of long commands,
with a marker showing how many characters were hidden.
When `gateway.publicOrigin` is configured and the Control UI is enabled, shortened
cards also include a **Review in OpenClaw** link to the full command.
Those display limits do not shorten the command, working directory, or
environment used to bind and match a grant.

### What a grant covers, and when it stops

A grant is rejected and a normal prompt is required when the job is deleted or its
substantive definition changes, even if a later edit restores the earlier
definition. Pausing and re-enabling the unchanged automation preserves the
grant. The grant also stops matching when the command, working directory, or
environment differs by even one byte, when it is revoked or expired, or when
the original approval record is gone. A revocation or job edit can race a launch
that already consumed the grant. Run liveness and host policy are still
checked immediately before the process spawns.
Mutable file operands and commands that require explicit review (heredocs,
strict inline eval, audit suppression) keep prompting per occurrence.
Non-automation approvals are unchanged.

When a login or interactive shell runs one plain command that names a local
script, such as `bash -lc ./report.sh`, new prompts pin that script's bytes.
Payloads with shell syntax (pipes, `&&`, redirects, substitutions) are not
pinned and behave as before. Pinned prompts offer
allow-once and deny only, so they cannot mint a new grant, and a script changed
while the prompt is open is refused. Standing grants and exact-command Always
allow rules saved for that form before it was pinned keep running without a
prompt and without the file check. To require a fresh review, revoke the grant
(see below) or remove the rule from the allowlist.

### Grant lifetime

By default a grant lives **until revoked**, the same meaning Always allow
has everywhere else in the product. Terms freeze at mint time and never
change retroactively:

- `tools.exec.grantExpiryDays` (unset by default) sets the default lifetime,
  in days, for **future** grants. Existing grants keep the terms they were
  minted with. Use revocation to retire them early. This is the fleet-policy
  knob for managed deployments that require periodic re-approval.
- A resolving surface may override the default per grant with the
  `grantExpiresInDays` field on `approval.resolve` /
  `exec.approval.resolve`, or `openclaw approvals resolve <id> allow-always
  --expires-in-days <n>`. The override wins over the config default.
- Expired grants fall back to prompting and are pruned opportunistically.

### Listing and revoking

Every standing grant is visible and revocable:

- **Control UI**: Settings → Approvals shows the standing-grant ledger
  (automation, exact command, use count, and state: until revoked, expires in
  N days, expired, revoked) with a Revoke action per active row.
- **CLI**: `openclaw approvals grants list` renders the same ledger.
  `openclaw approvals grants revoke <grant-id>` revokes one grant. Repeating a
  revocation has no additional effect. It blocks subsequent grant consumption,
  which prompts again. An already-consumed use may still start.
- Deleting or substantively editing the automation, or reversing the minting
  approval, also invalidates the grant without touching the grants surface.
  Pausing and re-enabling the unchanged automation does not.

## Auto-allow skill CLIs

When **Auto-allow skill CLIs** (`autoAllowSkills`) is enabled, executables
referenced by known skills are treated as allowlisted on nodes (macOS node
or headless node host). This uses `skills.bins` over the Gateway RPC to
fetch the skill bin list. Disable this if you want strict manual
allowlists.

Skill trust belongs to the Gateway that supplied it. Switching Gateways retires
the previous cache, including the Mac app's trusted-binary list and an approval
check that is still in progress. A failed refresh can keep the last known trust
from the same Gateway. It cannot import another Gateway's trust.

The Mac's Exec Approvals pane refreshes its trusted binaries and agent choices
when the selected Gateway connects. Local policy, the selected scope, and
unfinished allowlist edits stay on the Mac.

<Warning>
- This is an **implicit convenience allowlist**, separate from manual path allowlist entries.
- It is intended for trusted operator environments where Gateway and node are in the same trust boundary.
- If you require strict explicit trust, keep `autoAllowSkills: false` and use manual path allowlist entries only.

</Warning>

## Control UI editing

Use the **Control UI → Devices → Command approvals** card to edit defaults,
per-agent overrides, and allowlists. Pick a scope (Host defaults or an agent),
tweak the policy, add/remove allowlist patterns, then **Save**. The UI
shows last-used metadata per pattern so you can keep the list tidy.

With the Gateway selected, **Gateway command defaults** combines the saved
Gateway configuration with the host’s saved approval defaults. It does not
include agent or session overrides. Setting host security to **Full** does not
allow commands that the Gateway configuration denies.

The target selector chooses **Gateway** (local approvals) or a **Node**.
Nodes must advertise `system.execApprovals.get/set` (macOS app or headless
node host). These requests route through `exec.approvals.node.get/set` to the
selected node. If a node does not advertise exec approvals yet, use the
`openclaw approvals` commands locally on that host.

Some node hosts, including the Windows companion, own a different approval
policy format. Control UI shows these host-native policies read-only. Use the
companion app or `openclaw approvals set --node <id|name|ip>` with the native
policy shape to edit them. See [Approvals CLI](/cli/approvals).

## Approval flow

The Gateway broadcasts `exec.approval.requested` to operators. In Control UI chat,
choose **Add a note** to guide the agent. **Deny** returns your note without
running the command. **Allow once** runs the displayed command unchanged.
The agent receives your note with the result and continues the same turn.

**Request details** (expand on mobile) shows environment variable names only.
Approval binds their exact values.

An approval accepted before its prompt deadline remains valid during the
Gateway's live handoff window. Crossing the prompt deadline during dispatch
does not undo that decision. Closed runs, expired handoff windows, and reused
**Allow Once** approvals still reject execution. Pending exec approvals expire
after 30 minutes by default. Policy edits and durable MCP tool grants still apply
while a request is pending, and the command must pass the current policy
immediately before launch.

For native chat approval surfaces, a node exec waits for the decision within
the originating tool call and returns the command output there. Closing or
cancelling that turn invalidates its pending authority. A late approval cannot
restart it. A typed `SYSTEM_RUN_DENIED` result means the node rejected execution,
not that the command may have run.

The macOS approval panel keeps ordinary commands compact, with the supplied agent
and host in one summary. It shows the working directory beneath the full,
wrapping command. Longer commands scroll. Expand **Details** to inspect the
executable path. Directory and executable paths remain fully selectable.
**Copy** copies the displayed command, including visible escapes for control and
invisible characters. The host comes from the request. A gateway or node can be
remote from the Mac displaying the panel.

Choose **Allow Once** or press **Command-Return** to approve one execution.
Return alone does not approve. **Escape** dismisses the panel, denying the request
when **Don't Allow** is available. Otherwise it closes without a decision.
**Always Allow Here** appears only when the request's policy permits durable
approval.

Before native execution, OpenClaw checks the current policy and records the
decision with any allow-always grant. A policy revocation while the prompt is
open, an agent deletion, or a failed save denies execution. The app then checks
that the original request is still live and rechecks the bound executable and
working directory before spawning. Cancelling or disconnecting the request
cannot revive it through a late approval.

For `host=node`, approval requests include a prepared `systemRunPlan`
payload. The gateway uses that plan as the authoritative command/cwd/session
context when forwarding approved `system.run` requests:

- The node exec path prepares one plan up front.
- The approval record stores that plan and its binding metadata.
- Once approved, the final forwarded `system.run` call reuses the stored plan instead of trusting later caller edits.
- Edits to `command`, `rawCommand`, `cwd`, `agentId`, or `sessionKey` after the approval request was created are discarded: the gateway forwards the stored values instead. Changed `env` overrides are still rejected as an approval mismatch.

## Approval scope summaries

An approval owner can attach a typed, display-only scope describing which people or resources the action affects. OpenClaw renders the sanitized summary on channel approval cards
and includes the bounded scope in the safe approval presentation available to
Control UI clients. Standalone approval links display the supplied scope before
the decision buttons, including automation grant terms. Scope never grants
authorization or changes approval policy.

- `message-send`: destination, recipient count, optional recipient preview, and
  whether the audience is internal or external.
- `payment`: exact decimal amount, currency, and payee or payment system.
- `external-post`: destination and whether the post is public or restricted.

For example, an email approval might show `Send to 3 recipients via email
(external): alice@example.com, bob@example.com, +1 more`. Owners supply these
facts. Channels never infer them from commands or message text. Without a
declared scope, approval cards show no scope summary.

## System events and denials

When an approval can be delivered, ordinary agent runs wait for the decision
and receive the exec result in the same turn. The final reply uses the original
delivery path, including an inbound A2A task. An operator denial returns a denied
tool result without running the command.

Diagnostic and export commands that explicitly use asynchronous execution retain
their separate follow-up delivery. For those workflows, the exec tool returns
immediately with an approval id. Approval-gated execs reuse that id to
correlate the pending request with its completion or denial message
(`Exec finished (gateway id=...)` / `Exec denied (gateway id=...)`).

Exec lifecycle posts an `Exec finished` system message to the agent's
session after the host reports completion. OpenClaw can also emit an
`Exec running` notice once an approval is granted, after
`tools.exec.approvalRunningNoticeMs` elapses (default `10000`, `0` disables
it). Denied exec approvals, including approval timeouts, are terminal for the
host command: the command does not run.

- For main-agent async approvals with an originating session, OpenClaw
  posts the denial back into that session as an internal followup so the
  agent can stop waiting on the async command and avoid a missing-result
  repair.
- If there is no session or the session cannot be resumed, OpenClaw can
  still report a concise denial to the operator or direct chat route.
- Denials for subagent and cron sessions are not posted back into that
  session.

### Followup delivery behavior

After an approved async exec finishes, OpenClaw sends a followup `agent` turn to the same session.

- If a valid external delivery target exists (deliverable channel plus target `to`), followup delivery uses that channel.
- In webchat-only or internal-session flows with no external target, followup delivery stays session-only (`deliver: false`).
- If a caller explicitly requests strict external delivery with no resolvable external channel, the request fails with `INVALID_REQUEST`.
- If `bestEffortDeliver` is enabled and no external channel can be resolved, delivery is downgraded to session-only instead of failing.

## Minimal scopes for third-party clients

Gateway approval resolution is guarded by the dedicated `operator.approvals` scope. This applies to both the owner-specific `exec.approval.resolve` method and the kind-agnostic `approval.resolve` method; `operator.write` does not subsume it. Dashboards and integrations should request only the scopes required by the methods they use. Treat approval-resolution access as remote-execution-grade authority and grant `operator.approvals` deliberately, even when the client only presents a small approval UI.

## Approval forwarding to chat channels

You can forward exec approval prompts to any chat channel (including plugin channels) and approve
them with `/approve`. This uses the normal outbound delivery pipeline.

For a command the user has authorized, the agent requests execution through the tool first. The
execution host decides whether an approval is needed. The agent relays an `/approve` command only
from an actual pending approval, using the exact request ID and reply instructions. A bare
`/approve` or an invented ID cannot approve a command. An `allow-once` grant covers only its
specific command; subsequent commands receive their own policy decision.

Config:

```json5
{
  approvals: {
    exec: {
      enabled: true,
      mode: "session", // "session" | "targets" | "both"
      agentFilter: ["main"],
      sessionFilter: ["discord"], // substring or regex
      targets: [
        { channel: "slack", to: "U12345678" },
        { channel: "telegram", to: "123456789" },
      ],
    },
  },
}
```

Reply in chat:

```
/approve <id> allow-once
/approve <id> allow-always
/approve <id> deny
```

The `/approve` command handles both exec approvals and plugin approvals. If the ID does not match a pending exec approval, it checks plugin approvals instead. This fallback applies only to "approval not found" failures; a real exec approval denial/error does not retry as a plugin approval.

### Plugin approval forwarding

Plugin approval forwarding uses the same delivery pipeline as exec approvals but has its own
independent config under `approvals.plugin`. Enabling or disabling one does not affect the other.
For plugin-authoring behavior, request fields, and decision semantics, see
[Plugin permission requests](/plugins/plugin-permission-requests).

```json5
{
  approvals: {
    plugin: {
      enabled: true,
      mode: "targets",
      agentFilter: ["main"],
      targets: [
        { channel: "slack", to: "U12345678" },
        { channel: "telegram", to: "123456789" },
      ],
    },
  },
}
```

The config shape is identical to `approvals.exec`: `enabled`, `mode`, `agentFilter`,
`sessionFilter`, and `targets` work the same way.

Channels that support shared interactive replies render the same approval buttons for both exec and
plugin approvals. Channels without shared interactive UI fall back to plain text with `/approve`
instructions. Plugin approval requests may restrict the available decisions: approval surfaces use
the request's declared decision set, and the Gateway rejects attempts to submit a decision that was
not offered.

### Same-chat approvals on any channel

When an exec or plugin approval request originates from a deliverable chat surface, that same chat
can approve it with `/approve` by default. This applies to Slack, Matrix, Microsoft Teams, and
similar deliverable chats, using the normal channel auth model for that conversation. The Web UI
supports both approval kinds; the terminal UI supports plugin approvals only. If the originating
chat can send commands and receive replies, approval requests do not need a separate native
delivery adapter to stay pending.

Discord, Telegram, and QQ bot also support same-chat `/approve`, but those channels still use their
resolved approver list for authorization even when native approval delivery is disabled.

### Native approval delivery

Some channels can also act as native approval clients: Discord, Slack, Telegram, Matrix, and QQ bot.
Native clients add approver DMs, origin-chat fanout, and channel-specific interactive approval UX on
top of the shared same-chat `/approve` flow. Matrix also seeds reaction shortcuts (`✅` allow once,
`♾️` allow always, `❌` deny) while leaving `/approve ...` in the message as a fallback.

When native approval cards/buttons are available, that native UI is the primary agent-facing path.
The agent should not also echo a duplicate plain chat `/approve` command unless the tool result says
chat approvals are unavailable or manual approval is the only remaining path.

If a native approval client is configured but no native runtime is active for the originating
channel, OpenClaw keeps the local `/approve` prompt visible. If the native runtime is
active and attempts delivery but no target receives the card, OpenClaw sends a same-chat fallback
notice with the exact `/approve <id> <decision>` command so the request can still be resolved.

Generic model:

- host exec policy still decides whether exec approval is required
- `approvals.exec` controls forwarding approval prompts to other chat destinations
- `channels.<channel>.execApprovals` controls whether Discord, Slack, Telegram, QQ bot, and similar
  channel-specific native clients are enabled
- Slack plugin approvals can use Slack's native approval client when the request comes from Slack
  and Slack plugin approvers resolve; `approvals.plugin` can also route plugin approvals to Slack
  sessions or targets even when Slack exec approvals are disabled
- Google Chat native approval cards handle exec and plugin approvals that originate from Google
  Chat spaces or threads when stable `users/<id>` approvers resolve from `dm.allowFrom` or
  `defaultTo`; they do not use reaction events for decisions
- WhatsApp and Signal reaction approval delivery are gated by `approvals.exec` and
  `approvals.plugin`; they do not have `channels.<channel>.execApprovals` blocks

For channels with an `execApprovals` block, enable native delivery by setting
`enabled: true` or `"auto"` and configuring resolvable approvers. Defaults vary by
channel: Discord and Slack require explicit enablement; Telegram treats unset as
`"auto"`. Approvers can come from `execApprovals.approvers` or the channel's
supported owner configuration, such as `commands.ownerAllowFrom`.

Set `enabled: false` to disable a native approval client explicitly. Public origin-chat delivery stays explicit through
`channels.<channel>.execApprovals.target`. When native `target` enables origin-chat delivery,
approval prompts include the command text.

FAQ: [Why are there two exec approval configs for chat approvals?](/help/faq-first-run)

| Channel     | Native approval config                                                                      |
| ----------- | ------------------------------------------------------------------------------------------- |
| Discord     | `channels.discord.execApprovals.*`                                                          |
| Slack       | `channels.slack.execApprovals.*`                                                            |
| Telegram    | `channels.telegram.execApprovals.*`                                                         |
| QQ bot      | `channels.qqbot.execApprovals.*`                                                            |
| Google Chat | Stable approvers from `channels.googlechat.dm.allowFrom` or `channels.googlechat.defaultTo` |
| WhatsApp    | Route prompts with `approvals.exec` and `approvals.plugin`                                  |
| Signal      | Route prompts with `approvals.exec` and `approvals.plugin`                                  |

Native-client-specific routing:

- Telegram defaults to approver DMs (`target: "dm"`). Switch to `channel` or `both` to also show
  approval prompts in the originating Telegram chat/topic. For Telegram forum topics, OpenClaw
  preserves the topic for the approval prompt and the post-approval follow-up.
- Discord and Telegram approvers can be explicit (`execApprovals.approvers`) or inferred from
  `commands.ownerAllowFrom`; only resolved approvers can approve or deny.
- Slack approvers can be explicit (`execApprovals.approvers`) or inferred from
  `commands.ownerAllowFrom`. Slack plugin approval DMs use Slack plugin approvers from `allowFrom`
  and account default routing, not Slack exec approvers. Slack native buttons preserve approval id
  kind, so `plugin:` ids resolve plugin approvals directly.
- Google Chat native cards preserve the manual `/approve` fallback in message text. Card button
  callbacks carry only opaque action tokens.
- WhatsApp emoji approvals handle both exec and plugin prompts when the matching top-level
  forwarding family routes to WhatsApp.
- Signal reaction approvals handle both exec and plugin prompts only when the matching top-level
  forwarding family is enabled and routes to Signal. Direct same-chat Signal exec approvals can
  suppress the local `/approve` fallback without explicit approvers; Signal reaction resolution
  still requires explicit Signal approvers from `channels.signal.allowFrom` or `defaultTo`.
- Matrix native DM/channel routing and reaction shortcuts handle both exec and plugin approvals;
  plugin authorization still comes from `channels.matrix.dm.allowFrom`. Matrix native prompts
  include `com.openclaw.approval` custom event content on the first prompt event so OpenClaw-aware
  Matrix clients can read structured approval state while stock clients keep the plain-text
  `/approve` fallback.
- Native Discord and Telegram approval buttons resolve only the approval kind (exec or plugin)
  they were created for. Older `/approve` controls without a kind try only the kinds the actor
  may approve, continue only after an approval-not-found result, and never infer the kind from
  the approval ID.
- The requester does not need to be an approver.
- If no operator UI or configured approval client can accept the request, the prompt falls back to
  `askFallback`.

Sensitive owner-only group commands such as `/diagnostics` and `/export-trajectory` use private
owner routing for approval prompts and final results. OpenClaw first tries a private route on the
same surface where the owner ran the command. If that surface has no private owner route, it falls
back to the first available owner route from `commands.ownerAllowFrom`, so a Discord group command
can still send the approval and result to the owner's Telegram DM when Telegram is the configured
primary private interface. The group chat only gets a short acknowledgement.

See [Discord](/channels/discord), [Telegram](/channels/telegram), and [QQ bot](/channels/qqbot).

### Official mobile operator apps

The official iOS and Android apps can also review Gateway-owned pending exec
approvals when an `operator.admin` connection is used, or when their paired
`operator.approvals` device was explicitly targeted by the request. They read
the same sanitized record used by the Control UI, submit a kind-aware decision,
and display the Gateway's stored first-answer result. The Apple Watch mirrors
these approval prompts through the paired iPhone, with allow-once and deny
actions. Direct Watch Gateway mode does not review approvals.

If the app loses the resolve acknowledgement, it disables the controls and
reads the record again. If another surface won, the app shows that recorded
decision. Pending prompts remain bound to the Gateway that issued them, so
switching the active Gateway cannot redirect an old approval ID.

## FAQ

### When would `accountId` and `threadId` be used on an approval target?

Use `accountId` when the channel has multiple configured identities and the approval prompt must
leave through one specific account. Use `threadId` when the destination supports topics or
threads and the prompt should stay inside that thread instead of the top-level chat.

A concrete Telegram case is an operations supergroup with forum topics and two Telegram bot
accounts. The `to` value names the supergroup, `accountId` selects the bot account, and `threadId`
selects the forum topic:

```json5
{
  approvals: {
    exec: {
      enabled: true,
      mode: "targets",
      targets: [
        {
          channel: "telegram",
          to: "-1001234567890",
          accountId: "ops-bot",
          threadId: "77",
        },
      ],
    },
  },
  channels: {
    telegram: {
      accounts: {
        default: {
          name: "Primary bot",
          botToken: "env:TELEGRAM_PRIMARY_BOT_TOKEN",
        },
        "ops-bot": {
          name: "Operations bot",
          botToken: "env:TELEGRAM_OPS_BOT_TOKEN",
        },
      },
    },
  },
}
```

With that setup, forwarded exec approvals are posted by the `ops-bot` Telegram account into topic
`77` of chat `-1001234567890`. A target without `accountId` uses the channel's default account, and
a target without `threadId` posts to the top-level destination.

### When approvals are sent to a session, can anyone in that session approve them?

No. Session delivery only controls where the prompt appears. It does not by itself authorize every
participant in that chat to approve.

On external channels without an approval adapter, such as LINE, command access alone is not
enough. For same-chat `/approve`, OpenClaw must recognize the sender as a command owner when
it accepts the command. The channel and account must also be eligible to receive the approval
request. If you have command access but are not an owner, ask an owner to review the pending request.

Channels with an approval adapter keep their own approver rules. Explicit approvers can use
`/approve` even without general command access in that session. Gateway clients with the required
approval scope can still decide requests directly.

Discord, Telegram, Matrix, Slack native approval DMs, and similar
native approval clients use their resolved approver lists for approval authorization. For example,
a Telegram forum-topic approval prompt can be visible to everyone in the topic, but only numeric
Telegram user IDs resolved from `channels.telegram.execApprovals.approvers` or
`commands.ownerAllowFrom` can approve or deny it.

## Implications

- **`full`** is powerful. Prefer allowlists when possible.
- **`ask`** keeps you in the loop while still allowing fast approvals.
- Per-agent allowlists prevent one agent's approvals from leaking into others.
- Approvals only apply to host exec requests from **authorized senders**. Unauthorized senders cannot issue `/exec`.
- `/exec security=full <task>` is a current-turn request by an authorized operator, subject to effective session and host policy. To hard-block exec, deny the `exec` tool via tool policy. See [session overrides](/tools/exec#session-overrides-%2Fexec) for the full-access session exception to host approval floors.

## Related

<CardGroup cols={2}>
  <Card title="Exec tool" href="/tools/exec" icon="terminal">
    Shell command execution tool.
  </Card>
  <Card title="Elevated mode" href="/tools/elevated" icon="shield-exclamation">
    Break-glass path that also skips approvals.
  </Card>
  <Card title="Sandboxing" href="/gateway/sandboxing" icon="box">
    Sandbox modes and workspace access.
  </Card>
  <Card title="Security" href="/gateway/security" icon="lock">
    Security model and hardening.
  </Card>
  <Card title="Sandbox vs tool policy vs elevated" href="/gateway/sandbox-vs-tool-policy-vs-elevated" icon="sliders">
    When to reach for each control.
  </Card>
  <Card title="Skills" href="/tools/skills" icon="sparkles">
    Skill-backed auto-allow behavior.
  </Card>
</CardGroup>
