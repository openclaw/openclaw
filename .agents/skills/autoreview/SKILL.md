---
name: autoreview
description: Structured code review through the selected Auto Review skill.
---

# Auto Review

In an **OpenClaw sandbox**, use the session's `autoreview` tool when available.
If the tool is unavailable, tell the operator and link to [Gateway enablement](https://docs.openclaw.ai/tools/autoreview#enable)
and [sandbox skill installation](https://docs.openclaw.ai/tools/autoreview#install-a-sandbox-skill).
End the sandbox workflow here.

For reviews outside the sandbox, read `~/.agents/skills/autoreview/SKILL.md` (or
the operator-selected installation) and its required references before running a
local launcher.

- For the **native development skill**, run its executable or Windows launcher
  from the reviewed repository. Follow the [native setup guide](https://github.com/openclaw/autoreview#install-the-matching-development-skill).
- For the **released Python skill**, run its helper from the reviewed repository
  as directed by the [shared skill](https://github.com/openclaw/agent-skills/tree/main/skills/autoreview).

Apply this repository's review requirements to each route.

To install the Python skill if it is missing, use a current `openclaw/agent-skills`
checkout. If the [installer](https://github.com/openclaw/agent-skills/blob/main/scripts/install-skills.cjs)
is missing, update the checkout or use a fresh one. Run `node scripts/install-skills.cjs autoreview` from that
checkout. Use `--mode copy` when symlinks are unavailable. For a pinned release, see the
[pinned-source installation guide](https://github.com/openclaw/agent-skills/blob/main/docs/RELEASING.md#installing-a-pinned-source).

Keep Python skill fixes in `openclaw/agent-skills` and native skill fixes in
`openclaw/autoreview`. Update the shared checkout once for symlinked consumers and
reinstall copy-mode skills after updating their source.
