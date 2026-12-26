---
summary: "When to make a new agent, how to give it a job, and how to package it as a Template"
read_when:
  - Deciding whether a job deserves its own agent
  - Setting up a new agent with instructions, skills, tools, and a schedule
  - Packaging an agent as a Template or starting from someone else's Template
title: "Agents and Templates"
---

An agent has its own workspace, instructions, and session history, so it can keep
doing a job without you explaining it again.

A Template is an agent packaged for someone else to start from. It carries the
setup for the job, not your history.

## When to make a new agent

OpenClaw starts with one agent, and one agent can do a wide range of work. A
second agent is worth making when a piece of work stands apart:

- You keep asking for the same work, and you explain it again each time.
- The work has its own instructions, tools, or schedule that the rest of your
  work does not need.
- You want what the agent learns about one job to stay out of your main agent's
  memory.

For example: reviewing contributor pull requests, watching dependencies for
security advisories, or turning recordings into show notes.

A one-off task does not need its own agent. Ask the agent you already have.

To make an agent in the Control UI, choose **Create new agent** in the agent
selector and give it a name. From the command line:

```bash
openclaw agents add pr-review --workspace ~/.openclaw/workspace-pr-review
```

An agent can also serve a separate person, persona, or channel account. See
[Multi-agent routing](/concepts/multi-agent) for that setup, and
[`openclaw agents`](/cli/agents) for every creation option.

## Give the agent its job

Four things define the job:

- **Instructions** are Markdown files in the agent's workspace. Put what to do in
  `AGENTS.md`, and persona and tone in `SOUL.md`. Say what the agent should
  produce, what it must leave alone, and when to ask you first. See
  [Agent workspace](/concepts/agent-workspace).
- **Skills** are steps to follow each time. A skill in the workspace `skills/`
  directory is visible only to that agent. See
  [Creating skills](/tools/skills#create-a-skill).
- **Plugins and MCP servers** are the tools and services the job needs. All agents
  share them; tool policy can limit each agent. See [Plugins](/tools/plugin),
  [Connect MCP servers](/tools/mcp), and
  [Multi-agent sandbox and tools](/tools/multi-agent-sandbox-tools).
- **Automations** run the agent on a schedule. See
  [Automations](/automation/cron-jobs).

For example, this automation asks the `pr-review` agent to do its job every
weekday at 09:00:

```bash
openclaw automations create "0 9 * * 1-5" \
  "Review contributor pull requests opened since the last run." \
  --name "Pull request review" \
  --agent pr-review
```

Run the job by hand a few times before you schedule it, so you know what the output
looks like.

## Package it as a Template

A Template can include instructions, workspace files, skills, plugins, MCP servers,
and automations. It does not include your memories, conversations, or credentials.
Settings that need a secret use an environment variable reference.

The agent can prepare the Template. You review it in the Control UI, which needs an
administrator connection. If you do not see Templates, check that
`gateway.controlUi.experimental.templates` is not `false`.

1. Choose **Create template** in the agent's menu, or ask the agent in chat to
   make a private copy of itself. If it has the `create-template` skill, you can use
   this command:

   ```text
   /skill create-template Copy this agent into a private draft and open it for review.
   ```

   To draft a different agent, describe its role in the same command.

   ```text
   /skill create-template Draft a new assistant for a chess club from this description. Open the private draft for review.
   ```

2. If the card asks you to **Sign in**, approve ClawHub access in your browser.
   When the draft is ready, select **Preview** on its card to see everything it
   contains. To change something, ask the agent. Known private paths and text that
   looks like a credential are rejected, but check for personal details yourself.
3. To share the Template, select **Publish**. The agent cannot publish for you. The
   card shows **Pending** while ClawHub checks it, then **Published** with a link you
   can share.

You can also write a Template by hand. See
[Templates](/cli/templates#author-locally) for the package format.

## Start from someone else's Template

Published Templates live on [ClawHub](/clawhub). Open **Customize → Templates**
to browse them. If Customize is not pinned, find it in **Pages**. You can also add one
from the command line:

```bash
openclaw templates add @<publisher>/<slug>
```

Adding a Template creates an ordinary agent that you can change or delete. It does
not update when the Template changes. Adding the same Template again creates another
agent.

Someone else wrote the Template, so review it first. Its page shows the skills,
plugins, MCP servers, and automations. Use **Show more** under **Personality** to
read the full `SOUL.md`. **Add** creates the agent right away. If ClawHub flagged the
Template, you see a warning and must confirm.

To preview from the command line without creating anything:

```bash
openclaw templates add @<publisher>/<slug> --dry-run --json
```

When you add from the Control UI, the new agent's first reply lists what you still
need to do, such as signing in to an MCP server or enabling an automation.

## Related

- [Templates](/cli/templates) - package format and the `openclaw templates` commands
- [`openclaw agents`](/cli/agents) - create, list, and delete agents
- [Multi-agent routing](/concepts/multi-agent) - isolation, channel accounts, and bindings
- [Agent workspace](/concepts/agent-workspace) - the files that hold an agent's instructions
- [Skills](/tools/skills) - how skills load and who can see them
- [Plugins](/tools/plugin) - install and configure plugins
- [Connect MCP servers](/tools/mcp) - add MCP servers and verify them
- [Automations](/automation/cron-jobs) - schedule work for an agent
- [Experimental features](/concepts/experimental-features) - what Labs switches control
