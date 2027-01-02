# Skill ownership and installation

## Admission rules

Keep a skill here only when **all three** conditions hold.

1. A contributor needs it to build, test, debug, document or submit a change
   to OpenClaw, or a checked-in workflow requires it at this revision.
2. It depends on a specific OpenClaw source, test, fixture or contribution
   contract. Name that dependency and its caller in the PR.
3. The task has its own trigger and completion criteria. Explain in the PR why
   an existing skill, reference or docs page cannot own it.

Keep a single scenario, optional mode or checklist in its parent workflow.
Put product operating instructions in the product docs. A separate helper
script does not justify another skill. Put shared executable helpers and
their tests with the source owner. Never import them from a sibling skill.

An OpenClaw example, a maintainer using the skill or an existing copy here
doesn't qualify. Reject additions, renames and imports that fail any condition.

- [openclaw/agent-skills](https://github.com/openclaw/agent-skills) owns portable
  workflows such as annotating PR evidence and preparing transcripts.
- [openclaw/maintainers](https://github.com/openclaw/maintainers) owns maintainer
  operations such as queue sweeps, release promotion, announcements and
  organization administration.
- For another project's tool or service, use that project's skill or runbook.

Keep public contributor instructions and CI inputs available without private
access. A live test can require credentials and still belong here. Split out
privileged steps even when the public workflow links to them.
For a shared or private skill, link to its owner at the call site. Never add
a local copy, sync job, symlink or forwarding skill to make discovery easier.
Keep the existing `autoreview` entry point Markdown-only for shared review setup.

Before adding, importing or renaming a skill, compare the directory and
frontmatter name with the OpenClaw and agent-skills catalogs. Reject a
name that would select different workflows depending on installation order.
Maintainers check the private catalog during review.

## Moving a skill

- Check the destination for an existing implementation first. Preserve unique
  references, helpers, tests, metadata and license notices with their owner.
- Verify the installed entry point and its links outside this checkout.
  Distinguish the skill directory from the project where commands run.
- Search for the old path and skill name in instructions, prompts, scripts,
  workflows and tests. Update callers and verify their targets. Land the
  destination before removing the source. Never leave a second implementation.

## Maintainer setup

For maintainer operations, install and read the required skills. For the Python
autoreview skill, use a current, reviewed `openclaw/agent-skills` checkout. If
`scripts/install-skills.cjs` is missing, update the checkout or use a fresh checkout.

```sh
node scripts/install-skills.cjs autoreview
```

For a pinned release, follow the
[pinned-source installation guide](https://github.com/openclaw/agent-skills/blob/main/docs/RELEASING.md#installing-a-pinned-source).

For a first Crabbox install, choose an operator-owned skills directory that
resolves outside any shared catalog checkout and has no `crabbox` entry. Use the
[Crabbox agents guide](https://github.com/openclaw/crabbox/blob/main/docs/integrations/agents.md)
to install the skill from the current Crabbox source.

If you installed Crabbox from the shared catalog, keep that install working
until you have staged and verified the replacement in a separate, empty
directory outside your agent's skill paths. Follow the same guide to migrate.

For an explicitly requested transcript, install and read the shared
[`agent-transcript`](https://github.com/openclaw/agent-skills/blob/main/skills/agent-transcript/SKILL.md)
with `node scripts/install-skills.cjs agent-transcript`. A preview request never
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

Keep product fixtures and assets with their owner. Exclude generated output and local caches.
