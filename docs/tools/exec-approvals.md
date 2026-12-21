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
run only when policy, allowlist, and (optional) user approval all agree.
Approvals stack **on top of** tool policy and elevated gating. Gateway
full-session and qualifying elevated-full paths can skip host approval
evaluation; see [strict inline-eval exceptions](/tools/exec#inline-eval-strictinlineeval).
For a mode-first overview, Codex Guardian mapping, and ACPX harness permissions,
see [Permission modes](/tools/permission-modes).

<Note>
Outside the full-permission Gateway session exception, effective policy is the
**stricter** of `tools.exec.*` and approvals defaults: approvals can only
tighten, never loosen. Omitted approvals fields use the `tools.exec` value. A
host-local `ask: "always"` keeps prompting even if session or config defaults
request `ask: "on-miss"`. An unconfigured node uses the same `full` / `off`
baseline as the Gateway. Node execution checks target policy before dispatch:
caller `allowlist` / `off` denies an unmatched command, and target
`ask: "always"` requires approval even when the caller requests `full` / `off`.
</Note>

## Who can review session approvals

A noncreator collaborator whose Gateway role has `sessions.others: "invited"`
and who holds a session membership can list or resolve only approvals raised by
their own profile's turns, while the session remains readable. Creators,
administrators, role-wide `view`, `suggest`, or `write` teammates, and legacy
device-based approvers are not restricted. Existing approval scopes and
reviewer/device bindings still apply.

The Gateway records the initiating profile from authenticated turn authority,
not tool arguments or request payloads; unattributed approvals do not qualify.
The restriction covers exec, plugin, and system-agent requests, lookup and
history, session events and replay, and notifications. Server-authenticated
channel routes keep their own reviewer checks; an invitation never lets an
agent approve its own action.

## Where it applies

Exec approvals are enforced locally on the execution host: the `openclaw`
process on the **Gateway host**, or the node runner (macOS companion app or
headless node host) on a **Node host**.

### Trust model

- Gateway-authenticated callers are trusted operators; paired nodes extend that capability to the node host.
- Approvals reduce accidental execution risk. They are **not** a per-user auth boundary or a read-only filesystem policy; an approved command can mutate files within host or sandbox permissions.
- Approved node-host runs bind cwd, exact argv, env when present, and the pinned executable path when applicable.
- Approval-backed commands bind every resolved command-segment executable and re-check it before launch. A changed resolution, including a new executable earlier on `PATH`, denies the run. See [Interpreter/runtime commands](/tools/exec-approvals#interpreter%2Fruntime-commands).
- Shell scripts and direct interpreter file invocations also bind one concrete local file operand; if it changes before execution, the run is denied. This is best-effort: if exactly one file cannot be identified, OpenClaw refuses to mint an approval-backed run.
- An **Allow Always** approval tied to a directory matches commands started there, but after a step such as `cd` OpenClaw no longer assumes later chain steps run in that directory, so the chain may prompt again or be denied. For unattended jobs, set the working directory on the exec request and run the command directly.

### macOS split

Native macOS approval panels are kept out of Peekaboo screen snapshots, and
native computer input is refused while approvals are pending, including the
menu-bar queue. These guards do not cover browser automation, the separate CUA
driver, or third-party automation. Do not combine ask-mode exec with
unrestricted computer use for an untrusted model. This is hardening, not an
isolation boundary.

The macOS app handles approvals and execution for its built-in node. A separate
headless node checks approvals and runs commands locally by default. See
[macOS IPC](/platforms/mac/xpc) to route that node through the app and
[macOS permissions](/platforms/mac/permissions#apple-events-automation) for
Automation access.

### macOS IPC flow

Applies to the built-in node and to headless nodes started with `OPENCLAW_NODE_EXEC_HOST=app`.

```
Gateway -> Node Service (WS)
                 |  IPC (UDS + token + HMAC + TTL)
                 v
             Mac App (UI + approvals + system.run)
```

The Unix socket uses mode `0600` with the token in the local client credentials
store, a same-UID peer check, and challenge/response (nonce + HMAC token +
request hash) with a short TTL.

## Inspecting the effective policy

| Command                                                          | Shows                                                                                    |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `openclaw approvals get` / `--gateway` / `--node <id\|name\|ip>` | Requested policy, host policy sources, and effective result.                             |
| `openclaw exec-policy show`                                      | Tool policies and local command approvals; `--session <key>` previews a session's tools. |
| `openclaw exec-policy set` / `preset`                            | Syncs local requested policy and the local host approvals document.                      |

Per-session `/exec` overrides are not included; run `/exec` in that session.
See [session overrides](/tools/exec#session-overrides-%2Fexec).

Tool availability and command approvals are separate: a `messaging` tool
profile can exclude `exec` and `process` even when approvals permit commands.
`exec-policy show` explains local exclusions offline and names the source.
Inclusion does not guarantee execution and absence does not prove a tool is
disabled, so verify in a run. Use `--agent <id>` to select an agent and
`--verbose` for all scopes. When a local scope requests `host=node`, it is
reported as node-managed at runtime. Full reference: [Approvals CLI](/cli/approvals).

If the companion app UI is **not available**, requests that would prompt are
resolved by the **ask fallback** (default: `deny`).

## Settings and storage

Approval policy lives in the shared state database on the execution host. For
SQLite, `OPENCLAW_STATE_DIR` selects the state directory; otherwise the active
profile's directory is used (`~/.openclaw`, or `~/.openclaw-<profile>` for
`OPENCLAW_PROFILE=work` and similar).

```text
$OPENCLAW_STATE_DIR/state/openclaw.sqlite#exec_approvals_config
~/.openclaw/state/openclaw.sqlite#exec_approvals_config
~/.openclaw-<profile>/state/openclaw.sqlite#exec_approvals_config
```

The `#exec_approvals_config` suffix locates the singleton row; it is not part
of the filename. With PostgreSQL selected, the row lives in that database.

The macOS app reads and edits policy through its matching bundled CLI, even on
remote-only Macs; an older CLI on `PATH` does not replace it. Saving requires
the last observed hash, so a stale save fails and must be reloaded. Edits that
keep a pending command allowed do not deny it.

An unavailable policy owner or PostgreSQL database denies native execution with
an `Exec policy unavailable` diagnostic. Check `openclaw gateway status` and the
database, or update the app if its bundled operation is missing. Unbundled
development builds need a matching local CLI. With the Gateway stopped, offline
policy operations work only while the database is reachable. A UI policy
snapshot cannot authorize execution.

Socket paths and tokens live in the local `client/credentials.sqlite` store. The
default socket is `exec-approvals.sock` in `$OPENCLAW_STATE_DIR` or the active
profile's state directory.

Keep app and CLI compatible when updating or rolling back. An older app reads
the SQLite row but not PostgreSQL policy. A new app with an older CLI or Gateway
that lacks the policy operation denies execution. Restoring an older policy
snapshot rewinds permissions and is not a rollback step.

State directories are independent trust scopes: a custom `OPENCLAW_STATE_DIR`
never imports approvals from the default one. If the active directory still has
a legacy `exec-approvals.json` (or `plugin-binding-approvals.json`), stop the
Gateway and run `openclaw doctor --fix` once to import it. Doctor treats `null`
`lastUsedAt` / `lastUsedCommand` as absent. Other malformed or conflicting
legacy policy is preserved: the Gateway and node host start degraded with
SQLite authoritative, and Status and Doctor warn. Without canonical policy,
approvals stay unavailable until migration succeeds; stop older writers,
reconcile the legacy file, rerun `openclaw doctor --fix`, and verify with
`openclaw approvals get` against the same state directory.

Example policy:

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
        { "pattern": "~/path/to/**/bin/ls" }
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

`tools.exec.mode` is the preferred policy surface for host exec:

| Value       | Behavior                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------- |
| `deny`      | Block host exec.                                                                              |
| `allowlist` | Run only allowlisted commands without asking.                                                 |
| `ask`       | Use allowlist policy and ask on misses.                                                       |
| `auto`      | Run allowlist matches; misses get `allow` (once), `deny` (reason to agent), or `ask` (human). |
| `full`      | No ordinary policy prompts; see strict inline eval below.                                     |

Doctor migrates supported legacy `tools.exec.security` / `tools.exec.ask` pairs
to `mode`. If a deploy script or generator still sends the old fields,
`config patch` and Gateway `config.patch` reject the mixed policy without
changing the file. Fix that source in the exec object named by the error
(including `agents.entries.<agentId>.tools.exec`): for example,
`security: "full", ask: "off"` becomes `mode: "full"`. Incomplete pairs need an
explicit choice. Pairs with `ask: "always"`, or `security: "full", ask: "on-miss"`,
have no mode equivalent: keep both legacy fields and remove `mode` from that
object. Run `openclaw doctor --fix` for saved files; it does not update a stale
deployment source.

### `exec.security`

<ParamField path="security" type='"deny" | "allowlist" | "full"'>
  `deny` blocks all host exec; `allowlist` allows only allowlisted commands;
  `full` needs no allowlist match (it does not grant elevated access). Defaults
  to `full` for gateway/node hosts and `deny` for a `sandbox` host.
</ParamField>

### Permanent exec grants (`allowAlways`)

Set `allowAlways: false` in the host approvals document to offer only **Allow
once** and **Deny** for new exec approvals. It is a host policy setting (default
`true`), resolved per agent: `agents.<id>.allowAlways`, then
`agents["*"].allowAlways`, then `defaults.allowAlways`. Combine it with
`security: "allowlist"` and `ask: "on-miss"` so approved commands keep running
while misses need a one-time decision. Merge it into existing defaults:

```json
{ "defaults": { "allowAlways": false } }
```

It applies to new command grants and automation standing grants, including
typed and RPC decisions. Existing grants and manual rules remain until revoked.
MCP tool grants and other approval kinds are unchanged. `true` does not
override `ask: "always"`, one-shot transports, or commands that cannot be
persisted safely.

Configure each host with [Approvals CLI](/cli/approvals). Gateway/headless hosts
and the macOS companion use this setting; Windows companion host-native rules
are separate. Update both the Gateway and the execution host first. Changing the
effective value invalidates pending approvals, and a pending automation approval
cannot mint a standing grant after permanent grants are disabled.

### `exec.ask`

<ParamField path="ask" type='"off" | "on-miss" | "always"'>
  Baseline prompt behavior from `tools.exec.mode` and host defaults. Default
  `off`. The per-call `ask` parameter (see [Exec tool](/tools/exec#parameters))
  can only harden it, and channel-origin model calls ignore it when the
  effective host ask is `off`.

- `off` - no ordinary prompts; enabled strict inline-eval checks can still ask.
- `on-miss` - prompt only on allowlist misses.
- `always` - prompt on every command; `allow-always` trust does **not** suppress it.

</ParamField>

### `askFallback`

<ParamField path="askFallback" type='"deny" | "allowlist" | "full"'>
  Resolution when a prompt is required but no UI is reachable or the prompt
  times out. Defaults to `deny`. `allowlist` allows only allowlist matches.
  `full` adds no stricter limit, but allowlist restrictions and
  explicit-approval requirements such as strict inline eval still apply.
</ParamField>

### `tools.exec.strictInlineEval`

<ParamField path="strictInlineEval" type="boolean" default="false">
  When host approval evaluation runs, `true` treats recognized inline
  code-eval forms as approval-only, even under `full`/`off` or an allowlisted
  interpreter binary.
</ParamField>

Strict mode catches `python -c`, `node -e`/`--eval`/`-p`, `ruby -e`,
`perl -e`/`-E`, `php -r`, `lua -e`, `osascript -e`, and `awk`, `sed`, `make`,
`find -exec`, and `xargs` inline forms. These need reviewer or explicit
approval; with `mode: "auto"`, the reviewer may allow one low- or medium-risk
run, deny with a reason, or ask a human. Gateway commands must pass
mutable-file binding but do not need pinned paths for review. POSIX login or
interactive shell wrappers and `Codex app-server` fallback approvals always ask
a human. `allow-always` does not persist inline-eval entries.

`mode: "full"` alone does not bypass this. A Gateway full-permission session
with effective `full` / `off`, and permitted elevated-full execution where both
exec and host policies allow `full`/`off`, skip host approval evaluation and
therefore strict detection. Ask-only tightening of a full session restores the
approval path. See [Inline eval](/tools/exec#inline-eval-strictinlineeval).

### `tools.exec.commandHighlighting`

<ParamField path="commandHighlighting" type="boolean" default="false">
  Presentation only: attaches parser-derived spans so Web approval prompts can
  highlight command tokens. Set globally or under
  `agents.entries.*.tools.exec.commandHighlighting`. Does not change policy,
  matching, forwarding, or execution.
</ParamField>

## YOLO mode (no-approval)

To run host exec without prompts, open **both** layers: `tools.exec.*` in
config **and** the host approvals document. Leave `strictInlineEval` unset or
`false`; with strict mode on, `askFallback: "full"` does not replace review.
Omitted `askFallback` is `deny`, so set it to `full` explicitly.

| Layer              | YOLO setting               |
| ------------------ | -------------------------- |
| `tools.exec.mode`  | `full` on `gateway`/`node` |
| Host `askFallback` | `full`                     |

<Warning>
- `tools.exec.host=auto` chooses **where** exec runs (sandbox when available, otherwise gateway). YOLO chooses **how** it is approved: `security=full` plus `ask=off`.
- YOLO adds no obfuscation heuristic gate, and exec has no script-preflight rejection layer. With full/off on both sides and strict inline eval off, path aliases and inline scripts need no approval binding. Restrictive policy and later changes remain enforced.
- From `auto`, per-call `host=node` or `host=gateway` is allowed only when no sandbox runtime is active. For a stable default, set `tools.exec.host` or `/exec host=...`.

</Warning>

OpenClaw launches managed Claude sessions in Claude Code's `default` permission
mode; OpenClaw's exec policy stays authoritative through native hooks even if
raw backend args request `bypassPermissions`. To be more conservative, return
to `allowlist` / `on-miss` or `deny`.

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

`openclaw exec-policy preset yolo` updates local `tools.exec.host/security/ask`
and local approvals defaults (including `askFallback: "full"`). It is
local-only and refuses while another live Gateway owns the state, so stop the
Gateway through its service owner first. For remote hosts use
`openclaw approvals set --gateway` or `--node <id|name|ip>`. A Gateway policy
change that withdraws permission may be refused while a cron command is
starting; retry once startup settles.

Other presets: `cautious` (`host=gateway`, `security=allowlist`, `ask=on-miss`,
`askFallback=deny`) and `deny-all` (`host=gateway`, `security=deny`, `ask=off`,
`askFallback=deny`). To set fields individually, use
`openclaw exec-policy set --host <auto|sandbox|gateway|node> --security <deny|allowlist|full> --ask <off|on-miss|always> --ask-fallback <deny|allowlist|full>`
with any subset.

### Node host

Apply the same document with `openclaw approvals set --node <id|name|ip> --stdin`
(or `--file <path>`), and inspect it with `openclaw approvals get --node <id|name|ip>`.
Node approvals are fetched from the node at runtime. `openclaw exec-policy` does
not sync node approvals, and `exec-policy set --host node` is rejected.

### Session and turn shortcuts

- `/exec security=full ask=off <task>` requests that policy for the current message only; a standalone directive does not affect the next message. Session modes and host policy can still restrict it.
- `/elevated full` skips approvals only when both requested and host policy resolve to `security: "full"` and `ask: "off"`. A stricter host file, such as `ask: "always"`, still prompts.

Outside the full-permission Gateway session exception, a stricter host
approvals document still wins.

## Allowlist (per agent)

Allowlists are **per agent** (switch agents in the macOS app to edit each).
Patterns are globs over resolved binary paths or bare command names. Bare names
match only `PATH`-invoked commands: `rg` matches `/opt/homebrew/bin/rg` for
`rg`, not `./rg` or `/tmp/rg`. For `host=node`, the Gateway checks node
allowlists without its own `PATH`, so a bare `git push` never matches; invoke
the binary by path (for example `/opt/homebrew/bin/git push`) or choose
**Always allow here**. Examples: `rg`, `~/path/to/**/bin/peekaboo`,
`~/.local/bin/*`, `/opt/homebrew/bin/rg`.

Use `agents.main` in submitted policy; writes with `agents.default` are
rejected. Saved policies that still use `agents.default` or `commandText` do not
load until `openclaw doctor --fix` (also run by `openclaw update`) migrates
them. See [Exec approval policy](/gateway/doctor/config-migrations#exec-approval-policy).

Ordinary whitespace stays eligible for matching. Syntax the parser cannot fully
analyze cannot satisfy automatic matching, but recovered commands are still
checked for protected operations. Some commands are rejected in every mode; see
[Exec tool](/tools/exec#parameters).

### Restricting arguments with argPattern

`argPattern` restricts an entry to an argument shape. It uses ECMAScript regex
semantics on every host against the parsed arguments, excluding `argv[0]`.
Hand-authored entries join arguments with single spaces, so anchor for exact
matches:

```json
{
  "version": 1,
  "agents": {
    "main": {
      "allowlist": [{ "pattern": "python3", "argPattern": "^safe\\.py$" }]
    }
  }
}
```

This allows `python3 safe.py`; `python3 other.py` misses, unless a path-only
entry for the same binary also exists (for BusyBox and Toybox, that fallback can
include shell applets). Replace a matching path-only rule instead of adding a
narrower one alongside it. Entries saved by approval flows use an
internal exact-argv encoding; regenerate them through the UI rather than
editing them. If argv cannot be parsed, `argPattern` entries do not match.

Generated `allow-always` entries bind exact argv and the working directory:
**Always allow here** authorizes the command only in that directory. Generated
entries saved before 2026.8.1 are not directory-bound, are inactive, and are
removed by `openclaw update` or `openclaw doctor --fix`; rerun the workflow to
recreate them. Manual rules are unchanged. For a manual path-only rule, omit
`source` and `argPattern`.

| Field              | Meaning                                                              |
| ------------------ | -------------------------------------------------------------------- |
| `pattern`          | Resolved binary path glob or bare command-name glob                  |
| `argPattern`       | ECMAScript argv regex or generated exact-argv hash; omit = path-only |
| `id`               | Stable opaque ID; UUID generated when absent                         |
| `source`           | Generated source such as `allow-always`; omit for manual entries     |
| `commandText`      | Legacy plaintext input; needs `openclaw doctor --fix`                |
| `lastUsedAt`       | Last-used timestamp                                                  |
| `lastUsedCommand`  | Last matching command; omitted for hashed argv entries               |
| `lastResolvedPath` | Last resolved binary path                                            |

### Shell chaining, wrappers, and multiplexers

Chains (`&&`, `||`, `;`) are allowed when every top-level segment satisfies the
allowlist, safe bins, or skill auto-allow. Redirections are unsupported in
allowlist mode. Command substitution (`$()` / backticks) is rejected, even in
double quotes; use single quotes for literal text. Standalone assignments using
`$((...))` or `${...}` expansion, or with subscripted names or compound-array
values, are rejected; plain `x=$HOME` and unkeyed arrays are allowed. Leading
`NAME=value cmd` and `NAME+=value cmd` assignments never pass on the allowlist
alone.

macOS companion approvals treat raw shell text containing `&&`, `||`, `;`, `|`,
`` ` ``, `$`, `<`, `>`, `(`, or `)` as a miss unless the shell itself is
allowlisted. Shell wrappers (`bash|sh|zsh ... -c/-lc`) reduce request env
overrides to `TERM`, `LANG`, `LC_*`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`.

For `allow-always`, transparent wrappers (`env`, `flock`, `nice`, `nohup`,
`stdbuf`, `timeout`) persist the inner executable, and `busybox` / `toybox`
shell applets are unwrapped the same way. If unwrapping is unsafe, nothing is
persisted.

Package-manager exec forms (`npx`, `npm exec`, `pnpm exec|dlx|node`,
`yarn exec|dlx`, `bunx`) match the package manager itself. **Always allow
here** binds its full arguments and working directory. An entry for `git` does
not cover `npx git status`. A manual path-only `npx` entry grants broad access.
One-shot restrictions for `--package`, `-C`, `--workspace`, and inline shell
commands still apply.

If you allowlist interpreters like `python3` or `node`, enable
`tools.exec.strictInlineEval=true`; `allow-always` can still persist benign
script invocations but not inline-eval carriers.

## Safe bins (stdin-only)

`tools.exec.safeBins` names **stdin-only** binaries that run in allowlist mode
**without** allowlist entries. They reject positional file args and path-like
tokens, so they only process the incoming stream. Treat this as a narrow
fast-path, not a trust list.

<Warning>
Do **not** add interpreters or runtimes (`python3`, `node`, `ruby`, `bash`,
`sh`, `zsh`) to `safeBins`. Anything that can evaluate code, run subcommands,
or read files belongs in the allowlist with prompts. Custom safe bins need an
explicit profile in `tools.exec.safeBinProfiles.<bin>`.
</Warning>

Default safe bins:

[//]: # "SAFE_BIN_DEFAULTS:START"

`cut`, `uniq`, `head`, `tail`, `tr`, `wc`

[//]: # "SAFE_BIN_DEFAULTS:END"

`grep` and `sort` are opt-in; keep allowlist entries for their non-stdin uses.
Safe-bin `grep` needs the pattern via `-e`/`--regexp`; positional patterns are
rejected.

### Argv validation and denied flags

Validation uses argument structure only, with no filesystem checks, so
allow/deny cannot act as a file-existence oracle. File-oriented options are
denied; long options must be recognized (no unknown flags or ambiguous
abbreviations). Recognized read-only boolean flags (for example `wc -l`,
`tr -d`, `uniq -c`) are accepted. Unrecognized short flags fail safe-bin
validation and fall through to the approval policy, including the `mode=auto`
reviewer.

Denied flags by safe-bin profile:

[//]: # "SAFE_BIN_DENIED_FLAGS:START"

- `grep`: `--dereference-recursive`, `--directories`, `--exclude-from`, `--file`, `--recursive`, `-R`, `-d`, `-f`, `-r`
- `jq`: `--argfile`, `--from-file`, `--library-path`, `--rawfile`, `--slurpfile`, `-L`, `-f`
- `sort`: `--compress-program`, `--files0-from`, `--output`, `--random-source`, `--temporary-directory`, `-T`, `-o`
- `tail`: `--follow`, `--retry`, `-F`, `-f`
- `wc`: `--files0-from`

[//]: # "SAFE_BIN_DENIED_FLAGS:END"

Safe-bin argv tokens are **literal text** at execution (no globbing or `$VARS`
expansion), so `*` or `$HOME/...` cannot smuggle file reads. `awk`, `sed`, and
`jq` are always denied as safe bins (`jq` can read environment data and load
modules or startup files); use the allowlist or prompts instead.

### Trusted binary directories

Safe bins must resolve from trusted directories: `/bin` and `/usr/bin` by
default, plus `tools.exec.safeBinTrustedDirs`. `PATH` entries are never
auto-trusted, so add paths like `/opt/homebrew/bin`, `/usr/local/bin`,
`/opt/local/bin`, or `/snap/bin` explicitly. Trust is checked on the resolved
real path. A safe bin linked to a differently named binary (for example
`/usr/bin/tr -> /bin/busybox`) runs through the link so multi-call binaries
start the named tool.

### Safe bins versus allowlist

| Topic     | `tools.exec.safeBins`                    | Allowlist (host approvals document)               |
| --------- | ---------------------------------------- | ------------------------------------------------- |
| Goal      | Auto-allow narrow stdin filters          | Trust specific executables                        |
| Match     | Executable name + safe-bin argv policy   | Resolved path glob, or bare name for PATH-invoked |
| Arguments | Safe-bin profile and literal-token rules | Path match; optional `argPattern`                 |
| Examples  | `head`, `tail`, `tr`, `wc`               | `jq`, `python3`, `node`, `ffmpeg`, custom CLIs    |

`safeBins`, `safeBinTrustedDirs`, and `safeBinProfiles` live under
`tools.exec.*` or per agent under `agents.entries.*.tools.exec.*`; per-agent
profile keys override global keys. Allowlist entries live in the host
document's `agents.<id>.allowlist`, the Control UI, or
`openclaw approvals allowlist ...`.

- `openclaw security audit` warns with `tools.exec.safe_bins_interpreter_unprofiled` for interpreter bins in `safeBins` without profiles, and `tools.exec.safe_bin_profiles_unbounded` for custom profiles (including per-agent and built-in overrides) without `maxPositional`.
- `openclaw doctor --fix` scaffolds missing custom profiles as `{ maxPositional: 0 }`. Built-in, interpreter, and existing explicit profiles are left alone.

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

Approval-backed interpreter/runtime runs are conservative:

- Exact argv/cwd/env context is always bound.
- On the gateway, every original wrapper executable and the final executable are bound before review and re-checked before launch; node hosts capture and re-check the same identities locally. Protected executables bind by real path, writable ones also by content hash. A changed resolution, including a new executable earlier on `PATH`, denies the run. Identity-only binding does not restrict eligible `allow-always` decisions.
- Direct shell script and runtime file forms are best-effort bound to one local file snapshot. Package-manager wrappers that resolve to one file (`pnpm exec`, `pnpm node`, `npm exec`, `npx`) are unwrapped first.
- If exactly one local file cannot be identified (package scripts, eval forms, loader chains, multi-file forms), approval-backed execution is denied. Use sandboxing, a separate host, or an explicit allowlist/full workflow instead.

For remote node commands, the approval plan carries the prepared direct
executable identity and one script snapshot, including the node's built-in POSIX
shell transport. A bare executable resolved during preparation is rewritten to
its absolute path only inside that transport payload; its original command text
remains the durable approval identity. The node revalidates the prepared
executable path and, when writable, its bytes before launch, so replacing an
executable or script during the remote approval wait denies the run. Inner shell
commands that cannot be bound still follow the local policy and approval rules.

In `mode=auto`, reviewer-approved unpinned execution needs the whole dispatch
chain identity-bound: the authorization plan succeeds, every candidate uses
direct transport, and every wrapper and final executable has a recorded
operand. Shell `-c` wrappers, `env` with assignments, `xcrun`, BusyBox/Toybox
applets, `builtin`/`command`/`exec` dispatch, and other unbindable chains skip
review with `Exec auto-review skipped: dispatch chain cannot be bound` and go to
human approval when binding checks pass. Plain commands and `env` without
assignments stay eligible. A gateway reviewing a node command accepts a
prepared pinned direct command, including the node's built-in POSIX shell
transport around one absolute executable with static arguments. User-supplied
wrappers, bare names, and unquoted globs need a human, and every wrapper's own
executable must resolve.

User-supplied POSIX login or interactive wrappers also skip the reviewer by
default: bindable forms such as `bash -lc 'printf ok'` need human approval
because startup files are outside binding. `-i`, `--interactive`, and combined
`-ic` are rejected outright. The optional `tools.exec.autoReviewBinding: "relaxed"`
setting permits model review of these startup forms and otherwise unbound
dispatch chains when the other security gates pass; it does not bypass parsing,
executable or script binding, inline-eval, allowlist, or review-risk checks.
Strict remains the default. Relaxed mode trusts the configured shell startup
environment and unbound dispatch more than strict mode, so retain strict when
human review of those boundaries is required.

## MCP tool grants

For Gateway-hosted Codex runs, **Allow Always** can save a durable grant for one
MCP tool on a server in `mcp.servers`, written to `agents.<agentId>.mcpTools`.
It covers that agent, server, and tool **with any arguments**, and nothing else.
An agent literally named `default` gets only `allow-once` or `deny`, with no
durable grants. Entries have `server`, `tool`, `source: "allow-always"`,
`addedAt` (Unix ms), and optional `lastUsedAt`. Codex apps, native plugin
servers, and computer-use servers get no grants. A grant is minted only when
durable persistence is offered and the approval matches a live Gateway-owned
call; otherwise Codex's native behavior applies.

Grants apply when the server's `codex.defaultToolsApprovalMode` is `auto` or
unset. Explicit `prompt` keeps asking; explicit `approve` already bypasses
per-call approval. See [Codex tool approvals](/cli/mcp#codex-tool-approvals).
Grants are read when OpenClaw next prepares the Codex thread (new session or
restart); the current session keeps Codex's remembered decision.

Inspect with `openclaw approvals get --gateway`. To revoke, edit the entry out
of `agents.<agentId>.mcpTools` and replace the document:

```bash
openclaw approvals get --gateway --json | jq '.file' > approvals.json
# Edit approvals.json, preserving other settings, allowlists, and grants.
openclaw approvals set --gateway --file approvals.json
```

Omit `--gateway` for local approvals. Revocation also applies at the next thread
preparation; start a new session or restart to drop the remembered approval,
and remove any separate grant Codex persisted in its native config.

## Standing grants for automations

Approvals from gateway-host automation (cron) runs go only to connected exec
approval clients: the Control UI, the macOS/iOS/Android apps, and API clients
declaring the `approvals` or `exec-approvals` capability. The TUI and chat
channels never receive them. While a reviewer is connected, the run waits like
an interactive one, with at most one pending card per job. With no surface
connected, the request is denied and the run error explains the fix. Node-host
automation execs stay fully headless.

**Always allow** on an automation approval mints a scoped standing grant (not an
allowlist entry) bound to the agent, automation, job configuration, and exact
operation (command, working directory, environment). Later occurrences run
without prompting while the grant is valid. Cards include a scope line
describing what the grant covers.

Discord and Slack cards shorten long commands with a hidden-character marker.
With `gateway.publicOrigin` set and the Control UI enabled, they link to
**Review in OpenClaw** for the full command. Display limits never affect grant
binding.

### What a grant covers, and when it stops

A grant stops matching when the job is deleted or its definition changes (even
if later restored), when command, cwd, or env differs by one byte, when revoked
or expired, or when the original approval record is gone. Pausing and
re-enabling an unchanged job keeps it. A revocation can race a launch that
already consumed the grant; run liveness and host policy are still checked just
before spawn. Mutable file operands and commands needing explicit review
(heredocs, strict inline eval, audit suppression) prompt every time.

When a login or interactive shell runs one plain command naming a local script,
such as `bash -lc ./report.sh`, new prompts pin the script bytes and offer only
allow-once and deny; a script changed while the prompt is open is refused.
Payloads with shell syntax are not pinned. Grants and Always allow rules saved
for that form before pinning keep running without the check; revoke them to
force review.

### Grant lifetime

Grants last **until revoked** by default. Terms freeze at mint time:

- `tools.exec.grantExpiryDays` (unset) sets the lifetime for **future** grants.
- A resolving surface can override it per grant with `grantExpiresInDays` on `approval.resolve` / `exec.approval.resolve`, or `openclaw approvals resolve <id> allow-always --expires-in-days <n>`.
- Expired grants fall back to prompting and are pruned opportunistically.

### Listing and revoking

- **Control UI**: Settings → Approvals lists grants (automation, command, use count, state) with Revoke per active row.
- **CLI**: `openclaw approvals grants list`; `openclaw approvals grants revoke <grant-id>` blocks further use (idempotent). An already-consumed use may still start.
- Deleting or substantively editing the automation, or reversing the minting approval, also invalidates the grant.

## Auto-allow skill CLIs

With **Auto-allow skill CLIs** (`autoAllowSkills`), executables referenced by
known skills count as allowlisted on nodes, using `skills.bins` over Gateway
RPC. Skill trust belongs to the Gateway that supplied it: switching Gateways
retires the previous cache, including the Mac app's trusted-binary list and any
in-progress check. A failed refresh may keep the same Gateway's last trust,
never another's. The Mac Exec Approvals pane refreshes trusted binaries and
agents when the selected Gateway connects; local policy and unsaved edits stay
on the Mac.

<Warning>
This implicit convenience allowlist assumes Gateway and node share a trust
boundary. For strict explicit trust, keep `autoAllowSkills: false`.
</Warning>

## Control UI editing

**Control UI → Devices → Command approvals** edits defaults, per-agent
overrides, and allowlists, with last-used metadata per pattern. **Gateway
command defaults** combines saved Gateway config with the host's approval
defaults, excluding agent and session overrides; host **Full** cannot allow what
the Gateway config denies. The target selector picks **Gateway** or a **Node**
that advertises `system.execApprovals.get/set`, routed through
`exec.approvals.node.get/set`; otherwise use `openclaw approvals` on that host.
Host-native formats such as the Windows companion's are read-only in the
Control UI; edit them in the companion or with
`openclaw approvals set --node <id|name|ip>`.

## Approval flow

The Gateway broadcasts `exec.approval.requested` to operators. In Control UI
chat, **Add a note** guides the agent: **Deny** returns the note without
running, **Allow once** runs the command unchanged, and the agent continues the
same turn. **Request details** shows env variable names only; approval binds
their values.

Pending exec approvals expire after 30 minutes by default. An approval accepted
before its deadline stays valid during the Gateway's live handoff window. Closed
runs, expired handoffs, and reused **Allow Once** approvals still reject. Policy
edits and MCP grants apply while pending, and the command must pass current
policy just before launch.

On native chat surfaces, a node exec waits inside the originating tool call and
returns output there. Closing the turn invalidates its authority; a late
approval cannot restart it. `SYSTEM_RUN_DENIED` means the node refused, not that
the command may have run.

The macOS panel shows agent and host in a summary, the working directory under
the full wrapping command, and the executable path under **Details**. **Copy**
includes visible escapes for control and invisible characters. The host may be
remote from the Mac. **Allow Once** or **Command-Return** approves; Return alone
does not. **Escape** denies when **Don't Allow** is available, otherwise closes.
**Always Allow Here** appears only when policy permits durable approval. Before
execution, OpenClaw rechecks policy and records the decision; a revocation,
agent deletion, or failed save denies. The app then confirms the request is
live and rechecks executable and cwd. A cancelled or disconnected request cannot
be revived.

For `host=node`, requests carry a prepared `systemRunPlan`. The approval record
stores it, and the forwarded `system.run` reuses it: later edits to `command`,
`rawCommand`, `cwd`, `agentId`, or `sessionKey` are discarded, and changed `env`
is rejected as a mismatch.

## Approval scope summaries

An approval owner can attach a typed, display-only scope that appears on
channel cards, in Control UI, and on standalone approval links (including
automation grant terms). It never grants authorization.

- `message-send`: destination, recipient count, optional preview, internal or external.
- `payment`: exact decimal amount, currency, payee or payment system.
- `external-post`: destination, public or restricted.

For example: `Send to 3 recipients via email (external): alice@example.com,
bob@example.com, +1 more`. Owners supply these facts; channels never infer
them. Without a scope, no summary is shown.

## System events and denials

Deliverable approvals make ordinary runs wait and return the exec result in the
same turn, replying on the original path (including inbound A2A tasks). A denial
returns a denied tool result without running. Diagnostic and export commands
that use async execution return an approval id immediately, reused in
`Exec finished (gateway id=...)` / `Exec denied (gateway id=...)`.

Completion posts `Exec finished` to the session. An `Exec running` notice
follows approval after `tools.exec.approvalRunningNoticeMs` (default `10000`,
`0` disables). Denials and timeouts are terminal: the command does not run.
Main-agent async denials post back into the originating session as an internal
followup; without a resumable session, a concise denial goes to the operator or
direct chat. Subagent and cron denials are not posted back.

### Followup delivery behavior

After an approved async exec, OpenClaw sends a followup `agent` turn to the same
session. It uses a valid external target (channel plus `to`) when present, and
stays session-only (`deliver: false`) otherwise. Strict external delivery with
no resolvable channel fails with `INVALID_REQUEST`, unless `bestEffortDeliver`
downgrades it to session-only.

## Minimal scopes for third-party clients

Resolving approvals needs the dedicated `operator.approvals` scope, for both
`exec.approval.resolve` and `approval.resolve`; `operator.write` does not
include it. Treat it as remote-execution-grade authority and grant it
deliberately, even for small approval UIs.

## Approval forwarding to chat channels

Exec approval prompts can be forwarded to any chat channel (including plugin
channels) and approved with `/approve`, through the normal outbound pipeline.
The agent requests execution through the tool first; the host decides whether
approval is needed. The agent relays `/approve` only for an actual pending
request with its exact ID; a bare `/approve` or invented ID approves nothing.
`allow-once` covers only that command.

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

Reply with `/approve <id> allow-once`, `/approve <id> allow-always`, or
`/approve <id> deny`. `/approve` falls back to plugin approvals only when no
pending exec approval matches; a real exec denial or error does not retry.

### Plugin approval forwarding

Plugin approvals use the same pipeline under an independent `approvals.plugin`
block with the same fields (`enabled`, `mode`, `agentFilter`, `sessionFilter`,
`targets`). See [Plugin permission requests](/plugins/plugin-permission-requests).

```json5
{
  approvals: {
    plugin: {
      enabled: true,
      mode: "targets",
      agentFilter: ["main"],
      targets: [{ channel: "slack", to: "U12345678" }],
    },
  },
}
```

Channels with shared interactive replies render the same buttons for both
kinds; others fall back to text with `/approve` instructions. Surfaces offer
only a plugin request's declared decisions, and the Gateway rejects others.

### Same-chat approvals on any channel

A request from a deliverable chat (Slack, Matrix, Microsoft Teams, and similar)
can be approved in that chat with `/approve`, using that channel's auth model,
without a native delivery adapter. The Web UI supports both kinds; the terminal
UI supports plugin approvals only. Discord, Telegram, and QQ bot also support
same-chat `/approve` but always authorize with their resolved approver list.

### Native approval delivery

Discord, Slack, Telegram, Matrix, and QQ bot can act as native approval clients,
adding approver DMs, origin-chat fanout, and interactive UX. Matrix also seeds
reactions (`✅` allow once, `♾️` allow always, `❌` deny) and keeps `/approve`
text as a fallback. When native cards are available, the agent should not echo
a duplicate `/approve` unless the tool result says chat approvals are
unavailable. If no native runtime is active for the origin channel, the local
`/approve` prompt stays visible; if delivery reaches no target, OpenClaw posts a
same-chat fallback with the exact `/approve <id> <decision>` command.

Host exec policy decides whether approval is needed. `approvals.exec` forwards
prompts. `channels.<channel>.execApprovals` enables native clients; set
`enabled: true` or `"auto"` with resolvable approvers from
`execApprovals.approvers` or owner config such as `commands.ownerAllowFrom`.
Discord and Slack need explicit enablement; Telegram treats unset as `"auto"`.
`enabled: false` disables a client. Origin-chat delivery stays explicit through
`execApprovals.target`, and those prompts include the command text. FAQ:
[Why are there two exec approval configs?](/help/faq-first-run)

| Channel     | Native approval config                                                                      |
| ----------- | ------------------------------------------------------------------------------------------- |
| Discord     | `channels.discord.execApprovals.*`                                                          |
| Slack       | `channels.slack.execApprovals.*`                                                            |
| Telegram    | `channels.telegram.execApprovals.*`                                                         |
| QQ bot      | `channels.qqbot.execApprovals.*`                                                            |
| Google Chat | Stable approvers from `channels.googlechat.dm.allowFrom` or `channels.googlechat.defaultTo` |
| WhatsApp    | Route prompts with `approvals.exec` and `approvals.plugin`                                  |
| Signal      | Route prompts with `approvals.exec` and `approvals.plugin`                                  |

- Telegram defaults to approver DMs (`target: "dm"`); `channel` or `both` also posts in the origin chat/topic, preserving forum topics for the prompt and follow-up.
- Discord, Telegram, and Slack approvers are explicit (`execApprovals.approvers`) or inferred from `commands.ownerAllowFrom`; only resolved approvers can decide.
- Slack plugin approvals use Slack's native client when the request comes from Slack and plugin approvers resolve from `allowFrom` and account default routing; `approvals.plugin` can route them even with Slack exec approvals disabled. Native buttons keep the id kind, so `plugin:` ids resolve directly.
- Google Chat cards handle exec and plugin approvals from spaces or threads when stable `users/<id>` approvers resolve. Buttons carry only opaque tokens, the `/approve` text fallback stays, and reactions are not used.
- WhatsApp and Signal reaction approvals handle both kinds only when the matching top-level forwarding family routes there. Direct same-chat Signal exec approvals can suppress the `/approve` fallback without explicit approvers, but reaction resolution needs approvers from `channels.signal.allowFrom` or `defaultTo`.
- Matrix routing and reactions handle both kinds; plugin authorization comes from `channels.matrix.dm.allowFrom`. The first prompt event carries `com.openclaw.approval` content for OpenClaw-aware clients.
- Native Discord and Telegram buttons resolve only their own kind. Older kindless `/approve` controls try only kinds the actor may approve, continue only after approval-not-found, and never infer kind from the ID.
- The requester need not be an approver. With no surface able to accept, the prompt falls back to `askFallback`.

Owner-only group commands such as `/diagnostics` and `/export-trajectory` send
approval prompts and results through a private owner route, first on the same
surface, otherwise the first route from `commands.ownerAllowFrom` (for example
a Discord command approved in the owner's Telegram DM). The group gets a short
acknowledgement. See [Discord](/channels/discord), [Telegram](/channels/telegram),
and [QQ bot](/channels/qqbot).

### Official mobile operator apps

The iOS and Android apps can review Gateway-owned pending exec approvals over an
`operator.admin` connection, or when their paired `operator.approvals` device
was explicitly targeted. They read the same sanitized record as the Control UI,
submit kind-aware decisions, and show the stored first-answer result. Apple
Watch mirrors prompts through the paired iPhone with allow-once and deny;
direct Watch Gateway mode cannot review. If a resolve acknowledgement is lost,
the app disables controls and rereads; if another surface won, it shows that
decision. Prompts stay bound to their issuing Gateway.

## FAQ

### When would `accountId` and `threadId` be used on an approval target?

Use `accountId` to send through one of several channel identities, and
`threadId` to keep the prompt in a topic or thread. For example, with two
Telegram bot accounts and a forum supergroup:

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

Prompts are posted by `ops-bot` into topic `77`. Without `accountId` the default
account is used; without `threadId` the prompt goes to the top level.

### When approvals are sent to a session, can anyone in that session approve them?

No. Session delivery controls where the prompt appears, not who may approve.

On external channels without an approval adapter, such as LINE, same-chat
`/approve` requires OpenClaw to recognize the sender as a command owner, and the
channel and account must be eligible to receive the request. Command access
alone is not enough; non-owners should ask an owner.

Channels with an approval adapter keep their own approver rules: explicit
approvers can use `/approve` without general command access. Gateway clients
with the approval scope can decide requests directly. Native clients such as
Discord, Telegram, Matrix, and Slack DMs authorize from their resolved approver
lists: a Telegram forum-topic prompt may be visible to all, but only user IDs
from `channels.telegram.execApprovals.approvers` or `commands.ownerAllowFrom`
can decide it.

## Implications

- **`full`** is powerful; prefer allowlists. **`ask`** keeps you in the loop with fast approvals.
- Per-agent allowlists keep one agent's approvals from leaking into others.
- Approvals apply only to requests from **authorized senders**; others cannot issue `/exec`.
- `/exec security=full <task>` is a current-turn operator request, subject to session and host policy. To hard-block exec, deny the `exec` tool. See [session overrides](/tools/exec#session-overrides-%2Fexec).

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
