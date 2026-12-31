---
title: "OpenProse removal and migration"
sidebarTitle: "OpenProse migration"
summary: "Replace the removed OpenProse plugin and /prose command with the upstream Agent Skill, and clean stale plugin configuration."
read_when:
  - You used the bundled OpenProse plugin or /prose command
  - You need to clean OpenProse configuration after upgrading OpenClaw
  - You want to install the maintained upstream OpenProse Agent Skill
---

OpenClaw does not include the OpenProse plugin or its `/prose` command; v2026.8.1
removed both. OpenProse continues as an upstream Agent Skill. Your `.prose` source
files are not affected.

## Migrate

1. Clean stale bundled-plugin configuration:

   ```bash
   openclaw doctor --fix
   ```

   Doctor removes `open-prose` from plugin allowlists, denylists, and plugin
   entries.

2. From your workspace root, install the upstream skill:

   ```bash
   npx skills add openprose/prose --skill open-prose --agent codex --copy -y
   ```

   `skills` is a third-party CLI from npm, not an OpenClaw command. Keep
   `--agent codex`: that value writes the shared `.agents/skills` layout, which
   OpenClaw reads even though the flag names another agent.

   The command copies the skill to `.agents/skills/open-prose`. It does not
   restore the `/prose` command.

3. If you are upgrading older OpenProse source, start a new OpenClaw agent
   session in the workspace and send:

   ```text
   prose upgrade --dry-run
   ```

   This is an Agent Skill command, not a shell command. Review the plan, then
   send `prose upgrade` in the same session. The upgrade does not
   migrate old runtime ledgers or state, so keep your source files and begin
   with a clean state directory.

## Related

- [Skills](/tools/skills)
- [Slash commands](/tools/slash-commands)
- [Lobster workflows](/tools/lobster)
- [OpenProse upstream](https://github.com/openprose/prose)
