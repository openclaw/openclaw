---
summary: "Let a sandboxed agent run Auto Review on its repository changes"
title: "Auto Review"
read_when:
  - You want Auto Review to review sandboxed repository changes
  - You are enabling the optional autoreview tool
---

`autoreview` is an optional tool that lets a sandboxed agent run the
[Auto Review skill](https://github.com/openclaw/agent-skills/tree/main/skills/autoreview)
on its repository changes. The review runs on the Gateway, so provider credentials never
enter the sandbox. The reviewer has no host tools and no access to your workspace.

## Enable

Enable the `autoreview` plugin and add `autoreview` to the intended agent's tool
policy. If that agent has a sandbox tool allowlist, allow it there too. Existing
deny rules still apply.

```json
{
  "plugins": { "entries": { "autoreview": { "enabled": true } } },
  "tools": { "alsoAllow": ["autoreview"] }
}
```

Install the Auto Review skill in one of these places:

- `~/.agents/skills/autoreview` for the Gateway user, if the Gateway uses its default state directory
- A managed skill installation
- A skill library for the Python skill. Native executables can exceed the library's 1 MiB per-file limit.

The sandbox must:

- Run a native executable built for the sandbox OS and architecture. A POSIX sandbox can also use the released Python skill with `/usr/bin/python3`.
- Protect the installed skill with a read-only mount on POSIX or a verified read-only installation on Windows MXC. SSH sandboxes do not support this.
- Have no write access to the original skill, directly or through a symlink.

A skill named `autoreview` inside the repository does not count. If the tool is unavailable,
check these points. Do not give the agent host shell access instead.

Choose a native build for the **sandbox guest's OS and architecture**. On POSIX, development build
[`097c8b4`](https://github.com/openclaw/autoreview/blob/097c8b4082721a2fe5c25b5ddb0eb984925460af/skills/autoreview/SKILL.md)
includes the skill that calls the session's `autoreview` tool. On a matching machine,
run `autoreview skill export --dir /absolute/staging/autoreview` and verify it with
`autoreview skill verify --dir /absolute/staging/autoreview`. For a different host architecture,
extract the guest archive into an empty staging directory, for example `/absolute/staging/guest`.
Install the complete `/absolute/staging/guest/skills/autoreview` directory under the name
`autoreview` in a protected skill root. It includes
`SKILL.md`, `skill.json`, and `scripts/autoreview`. Keep the previous installation for rollback.
[Native build and export instructions](https://github.com/openclaw/autoreview/blob/097c8b4082721a2fe5c25b5ddb0eb984925460af/README.md#install-the-matching-development-skill)

On Windows, run the Gateway as a standard Windows user and configure MXC with
`workspaceAccess: "ro"`. The review runs in the session's scoped sandbox checkout. Find
the selected path before the sandbox is first used:

```powershell
$sandbox = openclaw sandbox explain --session agent:main:review --json | ConvertFrom-Json
if (!$sandbox.sandbox.sessionIsSandboxed -or $sandbox.sandbox.backend -ne 'mxc' -or $sandbox.sandbox.workspaceAccess -ne 'ro') {
  throw 'Select a sandboxed MXC review session with read-only workspace access.'
}
$checkout = $sandbox.sandbox.effectiveHostWorkspaceRoot
git clone --no-local C:\work\project $checkout
git -C $checkout rev-parse --show-toplevel
git -C $checkout status --short
```

Use the actual review session key and clone into an empty destination. For a populated
destination, use its existing checkout or choose a fresh sandbox scope. The agent's primary
workspace and the scoped checkout are separate in read-only mode. Cloning transfers committed
content. For a local review, stage and edit files in the scoped checkout, then verify both
`git -C $checkout diff --cached` and `git -C $checkout diff`. The checkout and its `.git`
directory must be owned by the Gateway user. An Administrators-owned checkout can trigger a
Git ownership refusal even when the Gateway runs elevated.

Export the matching Windows development skill with `guest stream-v1` support. It contains
`scripts/autoreview.exe`. MXC exposes protected skill installations in read-only workspace mode.
[Windows development build](https://github.com/openclaw/autoreview/tree/6a408add31464991b80ac0034fdb5a35e63b00a8)

The plugin verifies the native receipt in the sandbox before starting a review. If verification
fails, reinstall the skill for that guest. The Gateway selects and runs the reviewer.

## Inputs and results

The skill calls the tool by itself. All inputs are optional overrides of the skill's own
defaults: `mode`, `base`, `commit`, `model`, `thinking`, `maxPriority`, `passes`,
`timeoutSeconds`, `prompt`, `promptFiles`, `datasets`, `sourceContext`, and
`sourceContextFiles`. File paths are relative to the sandbox repository. Filenames may start with
a dash. To pass a literal instruction such as `--dry-run` to a native helper, put it in a prompt
file and supply its path in `promptFiles`.

- **Model:** you must be allowed to use an explicit `model`; otherwise the call fails. If you cannot use the skill's default model, your own default is used. A failed review is not retried with another model.
- **Time:** `timeoutSeconds` limits each review pass and the whole call. Without it, each pass uses `agents.defaults.timeoutSeconds`. A review started from `/btw` has a ten-minute limit. Stop cancels the review.
- **Result:** a report and a status. Findings are a normal result; a failed or incomplete review is an error.
- **Size:** reports are limited to 8 MiB. Split a larger review. A large report from a direct tool call may need [Code Mode](/tools/code-mode).

If a review times out while starting or finishing, update the Auto Review skill.

## Related

- [Code Mode](/tools/code-mode)
- [Sandboxing](/gateway/sandboxing)
- [Skills](/tools/skills)
