---
summary: "Create and update profile-owned personal skills on a shared Gateway"
title: "Personal library authoring"
read_when:
  - You are creating or updating a personal-library skill on a shared Gateway
  - You need the personal create, update, read, and file-preservation rules
  - You want to know why a personal publication was refused
---

## Personal library authoring

On a shared Gateway, ask the agent: **Create a skill in my personal library that summarizes a reviewed
change list.** You own the result, even in a session that another person created.

The agent uses the `skill_library` tool for this. Administrators also have `skill_workshop`, which
changes the agent's shared skills, so say that you want a personal-library skill. Tool policy controls
`skill_library` like any `group:agents` tool.

A new or updated skill is scanned and then published as a new revision. The current session keeps the
revision it already uses. Ask the agent to attach or refresh the skill to use the new one from the next
turn. Published skills do not have drafts.

When updating a skill, the agent must read it first. These parameters control what changes:

| Parameter          | Effect                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `name`             | The skill's `slug`, not its generated command name. Omit it on update to keep it.                                      |
| `proposal_content` | The full `SKILL.md`. Omit it on update to keep it.                                                                     |
| `files`            | Support files to add or replace. All other files stay.                                                                 |
| `delete_files`     | Exact support-file paths to remove. `SKILL.md` cannot be removed.                                                      |
| `artifact_path`    | With `read`, the UTF-8 file to read. Defaults to `SKILL.md`. For binary or very large files, use My skills or the CLI. |

The operator method `skills.library.save` replaces the complete skill instead.

Only a signed-in person's own turn can change personal skills. Background reviews, cron jobs, and child
runs cannot. If another person has steered the turn, send a new message before you publish.

Sharing a skill lets the team use it. Only an administrator can transfer its management to the team.
