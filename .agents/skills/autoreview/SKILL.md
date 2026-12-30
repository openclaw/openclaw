---
name: autoreview
description: Structured code review through the shared OpenClaw agent-skills installation.
---

# Auto Review

Use the canonical [autoreview skill](https://github.com/openclaw/agent-skills/tree/main/skills/autoreview).
Before review, read `~/.agents/skills/autoreview/SKILL.md` (or the operator-selected installation) and its required references.

If the skill is missing, use a current `openclaw/agent-skills` checkout. If
`scripts/install-skills.cjs` is missing, update the checkout or use a fresh
checkout. Run `node scripts/install-skills.cjs autoreview` from that checkout.
Use `--mode copy` when symlinks are unavailable. For a pinned release, follow the
[pinned-source installation guide](https://github.com/openclaw/agent-skills/blob/main/docs/RELEASING.md#installing-a-pinned-source).

Run the shared `scripts/autoreview` helper with Python from the reviewed repository. Apply the installed skill and this repository’s review requirements.

Keep shared fixes and instructions upstream in `openclaw/agent-skills`. Update
the shared checkout once for all symlinked consumers; reinstall copy-mode skills
after updating their source. Do not add repository-local helpers or test copies.
