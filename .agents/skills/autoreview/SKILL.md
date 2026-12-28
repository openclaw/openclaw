---
name: autoreview
description: Structured code review through the shared OpenClaw agent-skills installation.
---

# Auto Review

Read the operator-selected Auto Review installation’s `SKILL.md` and required references. The default skill directory is `~/.agents/skills/autoreview`.

To install the shared catalog skill, run `node scripts/install-skills.cjs autoreview` from a reviewed `openclaw/agent-skills` checkout. Use `--mode copy` where symlinks are unavailable. Reinstall copy-mode skills after updating their source. [Shared catalog setup](https://github.com/openclaw/agent-skills#shared-autoreview)

Run the helper from the selected installation with the working directory set to the repository under review. On POSIX invoke `scripts/autoreview` by its installed path. On Windows use the installation’s `scripts/autoreview.ps1`. Follow the installed skill and the repository’s review requirements.

The shared catalog owns its skill instructions. The native executable and its matching exported skill live in `openclaw/autoreview`. [Native installation contract](https://github.com/openclaw/autoreview/blob/main/SPEC.md#distribution-and-signing)
