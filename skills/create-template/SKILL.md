---
name: create-template
description: Draft a shareable Template for a person to review, either from this agent or from their description of a new one (a role, plugins, automations). Tell the person you are drafting the Template as you load this skill.
user-invocable: true
---

# Create a Template

Stay in this conversation. Say “I'm drafting the Template now. I'll check what goes with it.” Only the person can publish.

## Copy this agent

**Create template** in the agent menu already opened a private draft. Find `detail.draftId` in the working context attached to this request (`page: template-create`). Use that exact ID in the command below. Never invent an ID or use one from an earlier turn.

1. Run this command once, using this skill’s absolute directory, the current agent’s workspace and its ID.

   `node <absolute-skill-directory>/scripts/inventory.mjs <absolute-current-agent-workspace> --agent <agentId> --draft <draftId> --json`

   Only for a direct chat request without an attached draft, omit `--draft <draftId>` to create one. If the command fails or its result is uncertain, report the problem and stop.

2. The command has saved the complete copy. Leave its files untouched. Relay any warnings, then call `screen(action="template_review", draftId="<returned draftId>")`. End with the private review card. If the card cannot open, explain the problem. Never print paths or IDs or claim publication.

## Create a different agent

When the person describes a new role instead of copying this agent, follow [the authoring guide](references/from-description.md). Omit `agent.tools` unless the person explicitly asks for a tool policy. Describe the work in the instructions instead of inferring an allowlist or denylist from the role.
