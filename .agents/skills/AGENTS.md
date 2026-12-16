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
python3 scripts/install-skills autoreview crabbox
```

For an explicitly requested transcript, install and read the shared
[`agent-transcript`](https://github.com/openclaw/agent-skills/blob/main/skills/agent-transcript/SKILL.md)
with `python3 scripts/install-skills agent-transcript`. A preview request never
authorizes publication.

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

## Archive lookup

Read the matching skill from the tool's own reviewed checkout
before querying a local archive. Check the source and date range before relying
on a result. For ClawSweeper sandboxes, follow the
[maintainer sandbox rules](https://github.com/openclaw/maintainers/blob/main/.agents/skills/clawsweeper/SKILL.md#discord-archive-in-the-clawsweeper-sandbox)
and use only the filtered reader.

- [discrawl](https://github.com/openclaw/discrawl/blob/main/.agents/skills/discrawl/SKILL.md)
- [gitcrawl](https://github.com/openclaw/gitcrawl/blob/main/.agents/skills/gitcrawl/SKILL.md)
- [graincrawl](https://github.com/openclaw/graincrawl/blob/main/.agents/skills/graincrawl/SKILL.md)
- [notcrawl](https://github.com/openclaw/notcrawl/blob/main/.agents/skills/notcrawl/SKILL.md)
- [slacrawl](https://github.com/openclaw/slacrawl/blob/main/.agents/skills/slacrawl/SKILL.md)

## Keep discovery and instructions small

Follow the [source-comment rule](../../AGENTS.md#design) in skill helper scripts. Keep operator procedures in the owning `SKILL.md` or its references.

Descriptions identify the task. `SKILL.md` contains shared decisions and routes
to task-specific references. Read each selected reference in full, without
loading unrelated modes. Keep each procedure in one place.

Edit shared implementations in their owning repository. Reuse installed skills
instead of copying their scripts or tests here. Keep necessary product fixtures
and assets with their owner; generated output and local caches are not skills.
