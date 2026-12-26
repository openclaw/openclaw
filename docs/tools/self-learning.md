---
summary: "How OpenClaw reviews finished work in the background and saves lessons as learned skills"
read_when:
  - You want OpenClaw to learn reusable procedures from its conversations
  - You are deciding whether to leave self-learning on or turn it off
  - You need to know what a background review sees, costs, or changes
  - Nothing is being learned and you want to know why
title: "Self-learning"
sidebarTitle: "Self-learning"
---

OpenClaw can turn corrections and hard-won insights into
[learned skills](/tools/skill-workshop) that future sessions load. This is on by default
(`plugins.entries.skill-workshop.config.autonomous.mode: "auto"`).

Learning saves instructions in the agent's Skill Workshop. It doesn't train or
fine-tune the model. Future runs read the saved skills when a task calls for them.
Facts and preferences belong in [memory](/concepts/memory).

Learning happens in four places:

- **The agent you are talking to** fixes a learned skill that misled it, or saves a lesson
  after hard work.
- **A background review** looks back over a conversation and saves what the agent did not.
  This page covers it.
- **[Unused-skill cleanup](/tools/skill-workshop#unused-skill-cleanup)** archives learned
  skills unused for 30 days.
- **[Skill diet](/tools/skill-workshop#skill-diet)** shortens one oversized learned skill a
  day.

Changes apply immediately, and you can [undo](/tools/skill-workshop#undo) them. To review
background learning first, use `propose` mode. It saves
[drafts](/tools/skill-workshop#drafts) that you review with `/learn drafts`.

## Example: learning a reporting procedure

Suppose you ask for a weekly sales report and correct the agent for counting
canceled orders. The agent can update its reporting skill with the step that
was missing: exclude canceled orders before calculating revenue.

When a later report uses that skill, the agent reads the corrected procedure.
The reusable filtering step belongs in the skill. An order number from the first
report stays in the conversation, and your preference for concise reports belongs
in memory.

To check what the agent saved, open the changed skill from the **Learned** row
and read its instructions. Use **Undo** if the lesson is wrong. A review that
finds no reusable lesson makes no change.

## When a review runs

A review is due after a session makes 10 model calls since its last review. It starts once the
Gateway has been idle for 30 seconds. Replies never wait for a review. Restarting the Gateway
starts the count over.

These turns do not count:

- turns that ended in a provider or prompt error
- cron, heartbeat, hook, subagent, memory, and Incognito sessions
- turns where tool policy hides `skill_workshop`
- turns on a runtime other than OpenClaw's own or Codex that does not report its model

## What a review does

The review reads the conversation with the same provider, model, and auth profile as the chat.
It can only use the `skill_workshop` tool, so it cannot run commands, write files, or send
messages. It does not appear in your transcript.

A review makes at most one change, and most reviews change nothing. It saves lessons that help
with a task you are likely to repeat. It is told to leave out one-off details, personal facts,
secrets, and knowledge about one codebase. It prefers to update a skill that already covers the
task.

## What you see

When a review changes a skill, the Control UI chat shows a **Learned** row with a link to the
skill and an **Undo** button.

To post the notice to the channel conversation instead, set
`plugins.entries.skill-workshop.config.autonomous.channelNotices: true` (off by default):

```text
💾 Learned: updated `deploy-staging` (tightened the rollback step). Say "undo" to revert this skill change.
```

Slack sessions show the notice only in the Control UI.

To undo a change, press **Undo**, send the `/learn undo <id>` command from the notice, or say
"undo" in the conversation. See [Skill Workshop undo](/tools/skill-workshop#undo).

## Turn it on or off

```bash
openclaw config set plugins.entries.skill-workshop.config.autonomous.mode off
```

| Mode      | Background reviews     | Unused-skill cleanup and skill diet |
| --------- | ---------------------- | ----------------------------------- |
| `auto`    | Apply changes          | On                                  |
| `propose` | Save changes as drafts | Off                                 |
| `off`     | Off                    | Off                                 |

The Control UI **Plugins → Skill workshop** page has the same switch. In every mode, the agent can
still create or update learned skills when you ask, through `/learn`, or in a
**Learn from past conversations** session.

## Cost and privacy

A review is one extra model run and can make several requests. Each request includes the
conversation, which the provider usually bills at cached-input prices.

After a rate-limit error, background reviews pause for 15 minutes, and up to one hour if it
repeats.

**Learn from history** in the Control UI opens a normal chat in which the agent reads earlier
conversations it can access. You can steer or stop it.

<Warning>
  Background reviews and learning sessions send conversation content, including
  tool inputs and results, to the configured model provider. Choose a provider
  and mode that match the workspace's privacy and data-handling requirements.
</Warning>

## Troubleshooting

### Nothing is learned

1. `plugins.entries.skill-workshop.config.autonomous.mode` is `auto`.
2. The session made at least 10 model calls since its last review, without errors.
3. The session is an ordinary conversation, not cron, heartbeat, hook, subagent, or Incognito.
4. Tool policy allows `skill_workshop`, and the session is not sandboxed. In `auto` mode,
   `openclaw doctor` reports the setting that hides it, unless you denied it on purpose.
5. The Gateway stayed up and idle for 30 seconds.

A review can also decide that nothing is worth saving. That is normal for routine work.

### Too many or unwanted changes

Undo individual changes with "undo", the Control UI **Undo** button, or
`openclaw skills workshop restore <name>`. Archive a skill you do not want with
`openclaw skills workshop archive <name>`. To stop background learning, set the
mode to `off`.

## Related

- [Skill Workshop](/tools/skill-workshop) for the tool, storage, undo, and unused-skill cleanup
- [Creating skills](/tools/skills#create-a-skill) for hand-written skills
- [Skills config](/tools/skills-config#workshop-settings) for the Workshop settings
- [Skills CLI](/cli/skills#skill-workshop) for `openclaw skills workshop`
