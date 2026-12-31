---
name: obsidian-vault-maintainer
description: Maintain an Obsidian-friendly memory wiki vault with wikilinks, frontmatter, and official Obsidian CLI awareness.
---

Use this skill when the memory-wiki vault render mode is `obsidian` or the user wants the wiki to play nicely with Obsidian.

- Check `vaultScope` and `renderMode` with `openclaw wiki status --json`. Add `--agent <id>` to target a specific agent.
- For agent-scoped vaults, use native wiki commands such as `openclaw wiki search <query> --agent <id>`. Official Obsidian CLI actions do not support this scope.
- For a global vault, `openclaw wiki obsidian status` checks CLI availability only. Confirm the app and vault work before using `openclaw wiki obsidian search`, `open`, `command`, or `daily`.
- Prefer `[[Wikilinks]]`, stable filenames, and frontmatter that works with Obsidian dashboards and Dataview-style queries.
- Keep generated sections repeatable so Obsidian users can safely add handwritten notes around them.
- Pair renames with link repair.
