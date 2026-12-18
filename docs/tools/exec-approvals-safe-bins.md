---
summary: "Exec approvals safe bins, interpreter and runtime binding, and auto-allowed skill CLIs"
read_when:
  - Configuring safe bins or custom safe-bin profiles
  - Allowlisting interpreters or runtime commands
  - Auto-allowing skill CLIs
title: "Exec approvals: safe bins and interpreters"
sidebarTitle: "Safe bins and interpreters"
---

These settings extend the [exec approvals](/tools/exec-approvals) allowlist.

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

## Related

- [Exec approvals](/tools/exec-approvals)
- [Exec tool](/tools/exec)
