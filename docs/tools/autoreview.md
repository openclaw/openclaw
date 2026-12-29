---
summary: "Let a sandboxed agent run Auto Review on its repository changes"
title: "Auto Review"
read_when:
  - You want Auto Review to review sandboxed repository changes
  - You are enabling the optional autoreview tool
---

Choose the setup that matches where you run the review.

- **Local Python skill.** Review a repository from your shell with the
  [shared Auto Review skill](https://github.com/openclaw/agent-skills/tree/main/skills/autoreview).
- **Native development CLI.** Build the standalone CLI and export its matching skill with the
  [native Auto Review setup](https://github.com/openclaw/autoreview#install-the-matching-development-skill).
- **OpenClaw sandbox.** Enable the bundled [Auto Review plugin](/plugins/reference/autoreview) and
  install the shared Python skill or a native guest build. The plugin adds the optional
  `autoreview` tool for sandboxed agents.

For sandboxed reviews, the Gateway runs the reviewer and keeps provider credentials outside
the sandbox. The reviewer has no host tools and no access to your workspace.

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

## Install a sandbox skill

Install the shared Python skill or the complete native development skill in one of these places:

- `~/.agents/skills/autoreview` for the Gateway user, if the Gateway uses its default state directory
- A managed skill installation
- A skill library for the Python skill. Native executables can exceed the library's 1 MiB per-file limit.

The sandbox must:

- Run a POSIX system. A native skill needs an executable built for the sandbox OS and architecture. The Python skill needs `/usr/bin/python3`.
- Mount the skill read-only. SSH sandboxes do not support this.
- Have no write access to the original skill, directly or through a symlink.

A skill named `autoreview` inside the repository does not count. If the tool is unavailable,
check these points. Do not give the agent host shell access instead.

### Native guest build

Choose a native build for the **sandbox guest's OS and architecture**. Development build
[`097c8b4`](https://github.com/openclaw/autoreview/blob/097c8b4082721a2fe5c25b5ddb0eb984925460af/skills/autoreview/SKILL.md)
includes the skill that calls the session's `autoreview` tool. On a matching machine,
run `autoreview skill export --dir /absolute/staging/autoreview` and verify it with
`autoreview skill verify --dir /absolute/staging/autoreview`. For a different host architecture,
extract the guest archive into an empty staging directory, for example `/absolute/staging/guest`.
Install the complete `/absolute/staging/guest/skills/autoreview` directory under the name
`autoreview` in a protected skill root. It includes
`SKILL.md`, `skill.json`, and `scripts/autoreview`. Keep the previous installation for rollback.
[Native build and export instructions](https://github.com/openclaw/autoreview/blob/097c8b4082721a2fe5c25b5ddb0eb984925460af/README.md#install-the-matching-development-skill)

The plugin verifies the native receipt in the sandbox before starting a review. If verification
fails, reinstall the skill for that guest. The Gateway selects and runs the reviewer.

## Inputs and results

The skill calls the tool by itself. All inputs are optional overrides of the skill's own
defaults: `mode`, `base`, `commit`, `model`, `thinking`, `maxPriority`, `passes`,
`timeoutSeconds`, `prompt`, `promptFiles`, `datasets`, `sourceContext`, and
`sourceContextFiles`. File paths are relative to the sandbox repository.

- **Model:** you must be allowed to use an explicit `model`; otherwise the call fails. If you cannot use the skill's default model, your own default is used. A failed review is not retried with another model.
- **Time:** `timeoutSeconds` limits each review pass and the whole call. Host deadlines are capped at 2,147,000 seconds (about 24.9 days); larger values use that ceiling. Without it, each pass uses `agents.defaults.timeoutSeconds`. A review started from `/btw` has a ten-minute limit. Stop cancels the review.
- **Result:** a report and a status. Findings are a normal result; a failed or incomplete review is an error.
- **Size:** reports are limited to 8 MiB. Split a larger review. A large report from a direct tool call may need [Code Mode](/tools/code-mode).

If a review times out while starting or finishing, update the Auto Review skill.

## Related

- [Code Mode](/tools/code-mode)
- [Sandboxing](/gateway/sandboxing)
- [Skills](/tools/skills)
