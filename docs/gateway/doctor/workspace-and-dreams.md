---
summary: "Workspace backup tips, memory file merges, and moved workspace folders (checks 18-20)"
title: "Workspace tips"
read_when:
  - Doctor reports a repointed workspace alias or a workspace tip
---

## Checks 18-20

<AccordionGroup>
  <Accordion title="18. Config write + wizard metadata">
    Doctor saves its config changes and records in the config that it ran.
  </Accordion>
  <Accordion title="19. Workspace tips (backup + memory system)">
    Doctor notes a missing optional `MEMORY.md` unless the workspace’s `AGENTS.md` already mentions `MEMORY.md`. It also suggests a backup when the workspace is not in git. It skips the memory note for an agent with memory search off, when `plugins.slots.memory` is `none`, and when that slot selects an installed plugin whose manifest declares the memory kind and whose configuration enables it. See [Agent workspace](/concepts/agent-workspace).

    When both `MEMORY.md` and the older `memory.md` exist, `openclaw doctor --fix` can merge them. It first saves the originals under `.openclaw-repair/root-memory/`. If the merge fails, `MEMORY.md` stays unchanged. Restore the archived `memory.md` before you retry.

    Doctor does not merge files that contain invalid UTF-8. Keep the original, convert a copy to UTF-8, and retry.

  </Accordion>
  <Accordion title="20. Repointed workspace aliases">
    If you move a workspace folder and update its symlink, OpenClaw refuses to use the new target until you confirm the move. People who message the agent get a repair notice.

    1. If the new folder is a different workspace, stop here. Restore the old link, or set the new workspace path in config.
    2. Stop a Gateway that runs in the foreground or under another supervisor. Doctor handles a managed Gateway itself.
    3. Run `doctor --fix` and confirm the move. Use the same directory and environment as the check. Keep any `--profile`, `--dev` or `--container` option and its value, even if it follows `doctor`. For example, if you checked with `openclaw doctor --profile work --lint`, run `openclaw doctor --profile work --fix`. In a script, use `openclaw doctor --profile work --fix --force --non-interactive` for that same profile.
    4. Start any Gateway you stopped, then send a message to check.

    Doctor changes no workspace files. It refuses the move if the old folder still exists, the new folder is missing or already has its own records, or another workspace still uses the old path. Follow the steps it prints. Do not delete workspace records to force the move.

  </Accordion>
</AccordionGroup>

## Related

- [Doctor](/gateway/doctor)
- [Agent workspace](/concepts/agent-workspace)
