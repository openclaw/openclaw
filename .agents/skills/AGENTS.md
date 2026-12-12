# Skill ownership and installation

| Workflow                                                                     | Canonical source                                                  |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Portable review, handoff, transcripts, and remote validation                 | [openclaw/agent-skills](https://github.com/openclaw/agent-skills) |
| Team deployment, private release operations, and organization administration | [openclaw/maintainers](https://github.com/openclaw/maintainers)   |
| OpenClaw product and contributor workflows                                   | This directory                                                    |

## Maintainer setup

For maintainer operations, install and read the required skills. From a reviewed
`openclaw/agent-skills` checkout:

```sh
python3 scripts/install-skills crabbox
```

For [extended-stable backports](release-openclaw-maintainer/references/extended-stable-backports.md) only,
also run `python3 scripts/install-skills autoreview` from that checkout.

Install the required private workflow from `openclaw/maintainers` using its
[installation guide](https://github.com/openclaw/maintainers/blob/main/.agents/skills/AGENTS.md#install-before-use):
`update-team-server` for Team updates, `openclaw-secret-scanning-maintainer` for
secret-scanning maintenance, or `openclaw-ghsa-maintainer` for repository security
advisories.
Use the agent's configured skill directory and a durable source checkout.
Preserve existing installations and report conflicts or missing access.
Installation grants no authority to deploy, publish, change credentials, or
moderate repository content.
Missing private maintainer skills do not block ordinary contributor work.

## Keep discovery and instructions small

Descriptions identify the task. `SKILL.md` contains shared decisions and routes
to task-specific references. Read each selected reference in full, without
loading unrelated modes. Keep each procedure in one place.

Edit shared implementations in their owning repository. Reuse installed skills
instead of copying their scripts or tests here. Keep necessary product fixtures
and assets with their owner; generated output and local caches are not skills.
