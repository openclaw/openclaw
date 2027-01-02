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

Exec approvals control shell commands on the Gateway and nodes. Commands must satisfy host policy,
allowlist requirements, tool policy, [elevated mode](/tools/elevated), and any required approval.

<Note>
The stricter host or `tools.exec.*` setting wins, except in
[full-permission Gateway sessions](/tools/permission-modes). Host `ask: "always"` still prompts
with `ask: "on-miss"` in config.
</Note>

## Who can review session approvals

Gateway clients need the `operator.approvals` scope to resolve approvals. A collaborator whose role has
`sessions.others: "invited"` can see and resolve only approvals from their own turns. Session creators,
administrators, and teammates with role-wide access can review all of them. This access never lets an agent
approve its own action.

## Where it applies

The Gateway, macOS app or headless node checks commands it runs.

### Trust model

- Authenticated Gateway callers are trusted operators. Paired nodes extend that trust to the node host.
- Approvals reduce accidental damage. They are **not** a per-user security boundary, and an approved command can
  still change files.
- Approval covers the command, initial directory and environment. OpenClaw checks launcher paths, writable executables
  and [direct script inputs](/tools/exec-approvals#interpreter%2Fruntime-commands) before launch. Login startup can still change what runs.

### macOS split

The macOS app handles approvals and execution for its built-in node. Headless nodes
run locally unless [`OPENCLAW_NODE_EXEC_HOST=app`](/platforms/mac/xpc) selects the app.

**Update both components.** You can upgrade separately, preferably app first.
Older nodes can ignore `nice`, leaving priority unchanged. Older apps can reject
approved wrappers from updated nodes with `allowlist miss`. Unattended jobs may miss runs.
Keep grants, update the app and verify the wrapper's effect before resuming.

While an approval is pending, the agent cannot click on the approval panel with native computer use. This does not
cover browser automation or other automation tools, so do not combine ask mode with unrestricted computer use for a
model that you do not trust.

<a id="macos-ipc-flow" />

## Inspecting the effective policy

| Command                                                          | Shows                                                                                    |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `openclaw approvals get` / `--gateway` / `--node <id\|name\|ip>` | Requested policy, host policy sources, and effective result.                             |
| `openclaw exec-policy show`                                      | Tool policies and local command approvals; `--session <key>` previews a session's tools. |
| `openclaw exec-policy set` / `preset`                            | Syncs local requested policy and the local host approvals document.                      |

These commands do not show per-session `/exec` overrides. Run `/exec` in that session to see them.

An approval policy does not make the `exec` tool available. For example, the `messaging` tool profile excludes
`exec`; `exec-policy show` explains this. Use `--agent <id>` to select an agent and `--verbose` for all scopes. See
[Approvals CLI](/cli/approvals).

If a prompt is needed but no approval UI is available, `askFallback` decides (default: `deny`).

## Settings and storage

Each host stores approvals per state directory in `~/.openclaw/state/openclaw.sqlite`
by default, or in PostgreSQL when configured. `OPENCLAW_STATE_DIR` and `OPENCLAW_PROFILE` change the location.
Edit approvals only through the CLI, Control UI, or macOS app.

- **`Exec policy unavailable`** means commands cannot start until OpenClaw can read the policy.
  Check `openclaw gateway status` and the database. If applicable, update the macOS app and CLI together.
- **Old `exec-approvals.json` or `plugin-binding-approvals.json` file**: stop the Gateway and run
  `openclaw doctor --fix` once to import it. Then check with `openclaw approvals get`.
- **Restoring an old policy** also restores old permissions. Do not use it to roll back an update.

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

`tools.exec.mode` is the main setting for commands on a host:

| Value       | Behavior                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------ |
| `deny`      | Block host exec.                                                                           |
| `allowlist` | Run only allowlisted commands without asking.                                              |
| `ask`       | Use allowlist policy and ask on misses.                                                    |
| `auto`      | Run allowlist matches; a reviewer model decides on the rest: allow once, deny, or ask you. |
| `full`      | No prompts, except with strict inline eval (below).                                        |

If you still have the old `tools.exec.security` and `tools.exec.ask` fields, run `openclaw doctor --fix`. You cannot
mix them with `mode` in one exec object: config writes are rejected. In a deploy script, replace
`security: "full", ask: "off"` with `mode: "full"`, for example. These pairs have no matching mode: any pair with
`ask: "always"`, and `security: "full", ask: "on-miss"`. For them, keep both old fields and remove `mode`.

### `exec.security`

<ParamField path="security" type='"deny" | "allowlist" | "full"'>
  `deny` blocks all host exec; `allowlist` allows only allowlisted commands;
  `full` needs no allowlist match. Defaults
  to `full` for gateway/node hosts and `deny` for a `sandbox` host.
</ParamField>

### Permanent exec grants (`allowAlways`)

Set `allowAlways: false` to offer only **Allow once** and **Deny**.

```json
{ "defaults": { "allowAlways": false } }
```

Merge this first. `openclaw approvals set` replaces the whole document.

OpenClaw checks `agents.<id>.allowAlways`, `agents["*"].allowAlways`, then `defaults.allowAlways`.
The first value wins (default `true`).
This also covers automation grants. MCP grants and Windows companion rules are separate.
Disabling permanent approvals doesn't revoke grants.

### `exec.ask`

<ParamField path="ask" type='"off" | "on-miss" | "always"'>
  When to prompt. Default `off`. The per-call `ask` parameter (see [Exec tool](/tools/exec#parameters))
  can only make this stricter. Calls from channels ignore it when the effective host ask is `off`.

- `off` - no prompts, except with strict inline eval.
- `on-miss` - prompt only on allowlist misses.
- `always` - prompt on every command; `allow-always` trust does **not** suppress it.

</ParamField>

### `askFallback`

<ParamField path="askFallback" type='"deny" | "allowlist" | "full"'>
  Unanswered or timed-out prompts default to `deny`. `allowlist` requires a match.
  `full` permits execution unless the allowlist or strict inline eval requires approval.
</ParamField>

### `tools.exec.strictInlineEval`

<ParamField path="strictInlineEval" type="boolean" default="false">
  Require approval for inline code, even with `full`/`off` or allowlisted interpreters.
</ParamField>

This covers `python -c`, `node -e`/`--eval`/`-p`, `ruby -e`, `perl -e`/`-E`, `php -r`, `lua -e`, `julia -qe`/`-qE`, `osascript -e`, and
inline forms of `awk`, `sed`, `make`, `find -exec`, and `xargs`. In `auto` mode, reviewers can decide.
`allow-always` never saves these commands. Full-permission sessions skip this check; see
[Inline eval](/tools/exec#inline-eval-strictinlineeval).

Update paired devices first to avoid interrupting unattended logins. Enable
`strictInlineEval` on each device until you update the Gateway too.

### `tools.exec.commandHighlighting`

<ParamField path="commandHighlighting" type="boolean" default="false">
  Highlight parts of the command in Web approval prompts. Set it globally or under
  `agents.entries.*.tools.exec.commandHighlighting`. It does not change policy.
</ParamField>

## YOLO mode (no-approval)

To run host commands without prompts, open **both** policies: set `tools.exec.mode` to `full`, and set
`security: "full"`, `ask: "off"`, and `askFallback: "full"` in the approvals document. Leave `strictInlineEval` off.

<Warning>
In this mode, the agent can run any command on the host without asking you. To be safer, use `allowlist` or `ask`.
</Warning>

`tools.exec.host` is a separate setting. It decides **where** commands run. While a sandbox is active, `auto` keeps them
in the sandbox and does not allow `host=node` or `host=gateway` per call. Set `tools.exec.host` or `/exec host=...` to
change this.

OpenClaw's exec policy also applies to managed Claude sessions, even if their backend arguments request
`bypassPermissions`.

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

`openclaw exec-policy preset yolo` sets both local policies. Stop any Gateway using that state first.
Remotely, use `openclaw approvals set --gateway` or
`--node <id|name|ip>`.

| Preset     | `host`    | `security`  | `ask`     | `askFallback` |
| ---------- | --------- | ----------- | --------- | ------------- |
| `yolo`     | `gateway` | `full`      | `off`     | `full`        |
| `cautious` | `gateway` | `allowlist` | `on-miss` | `deny`        |
| `deny-all` | `gateway` | `deny`      | `off`     | `deny`        |

Set individual fields with
`openclaw exec-policy set --host <auto|sandbox|gateway|node> --security <deny|allowlist|full> --ask <off|on-miss|always> --ask-fallback <deny|allowlist|full>`
using any subset.

### Node host

Use `openclaw approvals set --node <id|name|ip> --stdin` (or `--file <path>`) and
`openclaw approvals get --node <id|name|ip>`. `exec-policy` cannot change node approvals or set `--host node`.

For slow macOS companions, adjust [`timeouts`](/gateway/configuration-reference#operation-timeouts).

| Key                    | Type         | Default | Scope                                                         |
| ---------------------- | ------------ | ------- | ------------------------------------------------------------- |
| `exec.node-prepare`    | Integer (ms) | 15000   | Gateway preparation and separate permanent approval recheck   |
| `exec.companion-probe` | Integer (ms) | 1000    | Each node check uses at most half the caller's remaining time |

### Session and turn shortcuts

- `/exec security=full ask=off <task>` applies to that message only.
- `/elevated full` skips approvals only when both policies are `security: "full"` and `ask: "off"`.

A stricter approvals document on the host still wins, except in a full-permission Gateway session.

## Allowlist (per agent)

- Paths or globs: `/opt/homebrew/bin/rg`, `~/.local/bin/*`, `~/path/to/**/bin/peekaboo`.
- Bare names: `rg` matches via `PATH` only, never `./rg` or `/tmp/rg`.

The Gateway cannot see node `PATH`. Use absolute paths or **Always allow here**.

Use agent ID `main`. Writes to `agents.default` fail. `openclaw doctor --fix`
[migrates older policies](/gateway/doctor/config-migrations#exec-approval-policy).

Commands OpenClaw cannot analyze never match automatically. [Some always fail](/tools/exec#commands-exec-rejects).

### Restricting arguments with argPattern

`argPattern` matches space-joined arguments. Anchor exact JavaScript regexes with `^` and `$`.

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

Replace unrestricted `python3` rules to allow only `python3 safe.py`.

Update Gateway, devices and macOS companion together.

- On macOS/Linux, pause jobs depending solely on `cwd-argv:v1` rules marked `renew`
  by `openclaw approvals get` (`renew on POSIX` for unknown targets).
- If only the target is approved, verify both paths and review the wrapped symlink.
- Direct Windows PowerShell `-Command` script approval excludes `nice -n 3`.
  Approve the absolute `nice` path for installed PowerShell `-File`.
  For private `pwsh /file`, also approve `pwsh`.

Keep grants. Review interactively (`ask: "on-miss"`) with unchanged command,
host, agent and directory. Check paths and arguments, including empty ones.
**Allow once** saves nothing. **Always allow here** (`allowAlways: true`) binds
arguments and directory. Restart and verify unattended execution before resuming.

Before downgrading, [back up each host](/install/backups) with `openclaw backup create --verify`.
Older versions ignore renewed rules. `openclaw doctor --fix` can delete them.
Verify jobs before resuming.

`openclaw update` and `openclaw doctor --fix` remove inactive pre-2026.8.1 entries.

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

In allowlist mode:

- All chained commands (`&&`, `||`, `;`) must match.
- Redirections and command substitution (`$()`, backticks) fail. Single-quote literal text.
- Assignments (`NAME=value cmd`, `NAME=value; cmd`) need approval even for single-quoted literals.
- Arithmetic loops (`for ((…))`) fail analysis. Unbindable commands fail before prompting.
- macOS shell syntax requires an allowlisted shell.
- Shell wrappers like `bash -c` keep only `TERM`, `LANG`, `LC_*`, `COLORTERM`,
  `NO_COLOR` and `FORCE_COLOR` overrides.

Approve wrappers separately, even around safe bins.
Verified, unmodified system `env` needs only child approval. On macOS, `full`,
allowlisting and **Allow once** support execute-only children you can't modify or replace.
Approve absolute paths and arguments for wrapped Windows shells.
Unattended private wrappers and interpreters need exact paths, arguments and directories.
For unverifiable `env`, `nice` or POSIX paths containing `..`, update nodes or use
authorized absolute paths without `..`. Older Gateways may miss node-only paths.

Other macOS wrapper approvals require read access. Review `sandbox-exec -f`
after profile path or content changes.
Shell `nice` or `env` may offer only **Allow once** and **Deny**.

After `-` or `--`, only the selected script counts.
`sh - -x report` or blank arguments may require one-time approval.

PowerShell script rules require verified installations, `-NoProfile` and the approved
directory. Older direct node `-File` approvals on macOS/Linux may omit arguments.
Renew from job definitions, including no-argument jobs. Never test by dropping arguments.

Double-quote spaced or empty `cmd.exe` arguments. Review profiles, directory changes
and `-PSConsoleFile` in full. Nodes recheck script and console files.
Omit `-ConfigurationFile` or `-SettingsFile` only when optional.

Linux `host=node` uses a login shell. Agent-editable profiles and helpers can change
directories, environment, arguments and code despite absolute paths. Executable rules
don't authorize startup. **Always allow here** covers the exact command, agent, node,
initial directory, explicit environment and terminal mode, even after startup changes.
Gateway login shells accepting terminal commands need fresh approval.

Review without running the example.

```bash
openclaw approvals allowlist login /usr/bin/echo --node lab --agent main --cwd /work --example "/bin/echo ok"
openclaw approvals allowlist login /usr/bin/echo --node lab --agent main --revoke
```

Renewal replaces one rule's startup consent. Startup can detect `--pty` despite closed input.
Keep context, shell, executable spelling and single spaces.
Keep script spelling, argument position, target and contents.
Review quotes and expansions separately. Optional flags include `--env KEY=VALUE` and `--expires-in-days 7`.

`--revoke` keeps executable rules. For multiple grants per path, use
[approvals get and set](/cli/approvals#replace-approvals-from-a-file) to remove only the intended `loginStartup`.
Older Gateways hide startup grants. Unrelated edits preserve them.
Update the Gateway to revoke them separately.

Direct integrations can skip login startup. Prepare argv and cwd with `system.run.prepare`,
then pass the approved plan to `system.run`. Absolute paths can change `$0`.

`npx`, `npm exec`, `pnpm exec|dlx|node`, `yarn exec|dlx` and `bunx` rules cover the package manager.
**Always allow here** saves all arguments. Path-only `npx` rules allow any package.

For allowlisted interpreters like `python3` or `node`, set `tools.exec.strictInlineEval=true`.

## Safe bins (stdin-only)

`tools.exec.safeBins` permits stdin filters **without allowlist entries**.
OpenClaw rejects file and path-like arguments.

<Warning>
Keep interpreters and runtimes (`python3`, `node`, `ruby`, `bash`, `sh`, `zsh`)
**out of** `safeBins`. Use allowlist prompts for tools that evaluate code, run
subcommands or read files. Custom filters require profiles in `tools.exec.safeBinProfiles.<bin>`.
</Warning>

Default safe bins:

[//]: # "SAFE_BIN_DEFAULTS:START"

`cut`, `uniq`, `head`, `tail`, `tr`, `wc`

[//]: # "SAFE_BIN_DEFAULTS:END"

`grep` and `sort` are opt-in; keep allowlist entries for their non-stdin uses.
Safe-bin `grep` needs the pattern via `-e`/`--regexp`; positional patterns are
rejected.

### Argv validation and denied flags

Options that read or write files are denied. Unknown or shortened long options are denied too. Common flags such as `wc -l`,
`tr -d`, and `uniq -c` work. A rejected command goes to the normal approval policy.

Denied flags by safe-bin profile:

[//]: # "SAFE_BIN_DENIED_FLAGS:START"

- `grep`: `--dereference-recursive`, `--directories`, `--exclude-from`, `--file`, `--recursive`, `-R`, `-d`, `-f`, `-r`
- `jq`: `--argfile`, `--from-file`, `--library-path`, `--rawfile`, `--slurpfile`, `-L`, `-f`
- `sort`: `--compress-program`, `--files0-from`, `--output`, `--random-source`, `--temporary-directory`, `-T`, `-o`
- `tail`: `--follow`, `--retry`, `-F`, `-f`
- `wc`: `--files0-from`

[//]: # "SAFE_BIN_DENIED_FLAGS:END"

Arguments are used literally: `*` and `$HOME` are not expanded. `awk`, `sed`, and `jq` are always denied as safe bins. Use the
allowlist for them.

### Trusted binary directories

Safe bins must be in `/bin` or `/usr/bin`, or in a directory listed in `tools.exec.safeBinTrustedDirs`. Add others explicitly,
such as `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin`, or `/snap/bin`. Directories on `PATH` are not trusted
automatically.

### Safe bins versus allowlist

| Topic     | `tools.exec.safeBins`                    | Allowlist (host approvals document)               |
| --------- | ---------------------------------------- | ------------------------------------------------- |
| Goal      | Auto-allow narrow stdin filters          | Trust specific executables                        |
| Match     | Executable name + safe-bin argv policy   | Resolved path glob, or bare name for PATH-invoked |
| Arguments | Safe-bin profile and literal-token rules | Path match; optional `argPattern`                 |
| Examples  | `head`, `tail`, `tr`, `wc`               | `jq`, `python3`, `node`, `ffmpeg`, custom CLIs    |

Set `safeBins`, `safeBinTrustedDirs`, and `safeBinProfiles` under `tools.exec.*`, or per agent under
`agents.entries.*.tools.exec.*`. Edit the allowlist in the Control UI or with `openclaw approvals allowlist ...`.

`openclaw security audit` warns about risky safe bins:

- `tools.exec.safe_bins_interpreter_unprofiled`: an interpreter without a profile.
- `tools.exec.safe_bin_profiles_unbounded`: a custom profile without `maxPositional`.

`openclaw doctor --fix` adds missing custom profiles as `{ maxPositional: 0 }`.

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

Script approvals require one verifiable local file, including for `python3 script.py`, `pnpm exec`,
`pnpm node`, `npm exec`, and `npx`. For multiple files, use an explicit allowlist or sandbox.
The Gateway can approve supported inline code by command text. After changing `PATH`, use absolute
executable paths.

In `mode=auto`, some commands always go to a human instead of the reviewer:

- Shell wrappers such as `bash -c`, `env` with assignments, `xcrun`, BusyBox and Toybox applets, and
  `builtin`/`command`/`exec`. The message is `Exec auto-review skipped: dispatch chain cannot be bound`.
- Login shells such as `bash -lc`, because startup files can change what runs.
- On nodes: bare command names, unquoted globs, and your own wrappers. Use the full path.

Interactive shells (`-i`, `--interactive`, `-ic`) are rejected.

Nodes check the executable and script for changes. If a wrapper hides the script, a node can refuse before prompting.

## MCP tool grants

For Codex runs on the Gateway, **Allow Always** can save a grant for one tool on a server in `mcp.servers`. The grant covers
that agent, server, and tool **with any arguments**. Codex apps, native plugin servers, and computer-use servers get no
grants, and neither does an agent named `default`.

Grants apply when the server's `codex.defaultToolsApprovalMode` is `auto` or unset. `prompt` keeps asking, and `approve` never
asks. See [Codex tool approvals](/cli/mcp#codex-tool-approvals).

To see grants, run `openclaw approvals get --gateway`. To revoke one, remove it from `agents.<agentId>.mcpTools`:

```bash
openclaw approvals get --gateway --json | jq '.file' > approvals.json
# Edit approvals.json, preserving other settings, allowlists, and grants.
openclaw approvals set --gateway --file approvals.json
```

Omit `--gateway` for local approvals. Changes take effect in a new session or after a restart. Codex may also have saved its own
grant in its native config; remove that separately.

## Standing grants for automations

<Steps>
  <Step title="Before upgrading">
    `openclaw approvals grants list --limit 500` can omit grants or shorten commands.
    Cross-check `openclaw automations list --all` and `openclaw automations show <id>`.
    `cron.enabled: false` pauses **all** automatic runs. Leave jobs enabled.
    [Manual runs](/cli/cron#manual-runs) have real effects.
  </Step>
  <Step title="Review after upgrading">
    `openclaw approvals grants renew <grant-id>` shows the job, command, directory
    and startup effects without executing. To authorize this revision, run
    `openclaw approvals resolve <review-id> allow-always --reviewed-login`.
  </Step>
  <Step title="Restore scheduling">
    If renewal is unavailable (disabled jobs, environment overrides), connect a Control UI
    reviewer before resuming. Restore `cron.enabled`. Review next run if prompted.
    Chat and TUI can't review automations. Unanswered requests fail.
    Writable login scripts need matching grants for **Always allow**. Otherwise approve each run.
  </Step>
</Steps>

### Scope

Schedules reuse grants silently. Forced noninteractive mode can block saved direct commands.
Devices can't prompt.
Heredocs, writable direct scripts and strict inline evaluation need fresh approval.

Deleting or redefining automations invalidates grants.
Command, directory and environment must match. Renewal also binds shell, script path and contents.

### Grant lifetime

Grants last until revoked unless you set `tools.exec.grantExpiryDays` (future grants only).
For individual grants, use `openclaw approvals resolve <id> allow-always --expires-in-days <n>`
or `grantExpiresInDays` on `approval.resolve` / `exec.approval.resolve`.

### Listing and revoking

Choose **Revoke** in Control UI → Settings → Approvals or run `openclaw approvals grants revoke <grant-id>`.
A run already starting may finish.

## Auto-allow skill CLIs

`autoAllowSkills` allowlists installed skills’ programs on nodes.

<Warning>
Unless you trust Gateway and node equally, keep `autoAllowSkills: false`.
</Warning>

## Control UI editing

In **Devices → Command approvals**, select **Gateway** or **Node** for defaults,
agent overrides and allowlists. Without remote editing, run `openclaw approvals`
on-device. Edit read-only Windows rules in the companion or with
`openclaw approvals set --node <id|name|ip>`.

Gateway denials override host **Full**.

## Approval flow

Operators receive `exec.approval.requested`. Check the host. **Request details** lists environment
names only. Choose **Allow once**, **Deny** or an available permanent option.
On macOS, **Command-Return** approves once. **Escape** denies or closes.

Requests expire after 30 minutes by default. Late approvals can't restart ended turns.
OpenClaw rechecks policy and revocation before launching and reports results to the agent.
`SYSTEM_RUN_DENIED` means the device refused.

For `host=node`, prepared `command`, `rawCommand`, `cwd`, `agentId` and `sessionKey` override later changes.
Changed `env` fails.

Review startup in `openclaw approvals pending` before using `approvals resolve --reviewed-login`
or `/approve --reviewed-login <id> allow-once`. Update your client if approval stays pending.

## Approval scope summaries

Informational summaries can describe messages (`message-send`), payments (`payment`),
or public posts (`external-post`). For example, `Send to 3 recipients via email (external): alice@example.com, bob@example.com, +1 more`.

## System events and denials

Commands that continue asynchronously, such as diagnostics and exports, return an approval id at once. The session then gets
these messages:

- `Exec running`, if the command runs longer than `tools.exec.approvalRunningNoticeMs` (default `10000`; `0` turns it off)
- `Exec finished (gateway id=...)`
- `Exec denied (gateway id=...)`. Denied and timed-out commands do not run.

Denials for sub-agents and cron jobs are not posted back to the chat.

### Followup delivery behavior

After an approved asynchronous command, the agent continues in the same session and replies to the original chat if it has one. If a
client requires external delivery and no channel can be found, the request fails with `INVALID_REQUEST`. Set
`bestEffortDeliver` to keep the reply in the session instead.

## Minimal scopes for third-party clients

A client that resolves approvals needs the `operator.approvals` scope, for both `exec.approval.resolve` and `approval.resolve`.
`operator.write` does not include it. Treat this scope like remote command execution, and grant it with care.

## Approval forwarding to chat channels

You can send approval prompts to any chat channel and answer them there:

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

Reply with `/approve <id> allow-once`, `/approve <id> allow-always`, or `/approve <id> deny`. The ID must belong to a pending
request.

### Plugin approval forwarding

Plugin approvals use the same fields under `approvals.plugin`. See
[Plugin permission requests](/plugins/plugin-permission-requests).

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

Channels with buttons show them for both kinds. Others show text with `/approve` instructions.

### Same-chat approvals on any channel

You can approve a request from a chat such as Slack, Matrix, or Microsoft Teams in that same chat with `/approve`. The channel's own
rules decide who may approve. Discord, Telegram, and QQ bot always use their approver list. The terminal UI supports plugin
approvals only.

### Native approval delivery

Discord, Slack, Telegram, Matrix, and QQ bot can also send approvals to approvers by direct message, with buttons or, on Matrix,
reactions (`✅` allow once, `♾️` allow always, `❌` deny). `/approve` always works as a fallback.

Set this up under `channels.<channel>.execApprovals`:

| Key         | Effect                                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| `enabled`   | `true` or `"auto"` turns it on, `false` turns it off. Discord and Slack need it set. Telegram uses `"auto"` when unset. |
| `approvers` | Who may decide. If unset, OpenClaw uses owner config such as `commands.ownerAllowFrom`.                                 |
| `target`    | `dm`, `channel`, or `both`. `channel` and `both` also show the prompt, with the command text, in the original chat.     |

This is separate from `approvals.exec`, which forwards prompts to other chats. See
[Why are there two exec approval configs?](/help/faq-first-run)

| Channel     | Native approval config                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| Discord     | `channels.discord.execApprovals.*`                                                                    |
| Slack       | `channels.slack.execApprovals.*`                                                                      |
| Telegram    | `channels.telegram.execApprovals.*`                                                                   |
| QQ bot      | `channels.qqbot.allowFrom`                                                                            |
| Google Chat | Approvers from `channels.googlechat.allowFrom` (also DM allowlist) or `channels.googlechat.defaultTo` |
| WhatsApp    | Route prompts with `approvals.exec` and `approvals.plugin`                                            |
| Signal      | Route prompts with `approvals.exec` and `approvals.plugin`                                            |

- **Telegram** sends approver DMs by default (`target: "dm"`) and keeps forum topics.
- **Slack** plugin approvals use approvers from `allowFrom` and the account's default routing. They work even with Slack exec approvals
  turned off.
- **Google Chat** needs stable `users/<id>` approvers.
- **WhatsApp** and **Signal** accept reactions only when `approvals.exec` or `approvals.plugin` sends prompts there. Signal reactions need
  approvers from `channels.signal.allowFrom` or `defaultTo`.
- **Matrix** plugin approvers come from `channels.matrix.dm.allowFrom`.

The person who made the request does not have to be an approver. If no chat or UI can accept the approval, `askFallback` decides.

For owner-only group commands such as `/diagnostics` and `/export-trajectory`, the prompt and result go privately to the owner, through
the first route in `commands.ownerAllowFrom` if needed. See [Discord](/channels/discord), [Telegram](/channels/telegram), and
[QQ bot](/channels/qqbot).

### Official mobile operator apps

The iOS and Android apps can review pending exec approvals with an `operator.admin` connection, or when the request was sent to that
paired `operator.approvals` device. Apple Watch shows prompts through the paired iPhone, with allow once and deny. It cannot review when
it connects directly to the Gateway.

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
          botToken: "${TELEGRAM_PRIMARY_BOT_TOKEN}",
        },
        "ops-bot": {
          name: "Operations bot",
          botToken: "${TELEGRAM_OPS_BOT_TOKEN}",
        },
      },
    },
  },
}
```

Prompts are posted by `ops-bot` into topic `77`. Without `accountId` the default
account is used; without `threadId` the prompt goes to the top level.

### When approvals are sent to a session, can anyone in that session approve them?

No. A visible prompt does not give everyone the right to approve it.

- On channels with approver lists, such as Discord, Telegram, Matrix, and Slack DMs, only approvers can decide. In a Telegram topic,
  for example, these are the user IDs in `channels.telegram.execApprovals.approvers` or `commands.ownerAllowFrom`.
- On other channels, such as LINE, the sender must be a command owner.
- Gateway clients need the approval scope.

## Implications

- Prefer allowlists. `full` gives the agent complete command access, and `ask` keeps you in the loop.
- Only **authorized senders** can use `/exec`. See [session overrides](/tools/exec#session-overrides-%2Fexec).
- To block commands completely, deny the `exec` tool.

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
