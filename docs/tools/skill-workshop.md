---
summary: "Skills your agent learns on its own: undo, drafts, cleanup, /learn, config, and storage"
read_when:
  - You want to know how your agent saves and updates its own skills
  - You want to undo, archive, or restore a learned skill
  - You are turning Skill Workshop learning on or off
  - You want to review learned changes before they apply
title: "Skill Workshop"
sidebarTitle: "Skill Workshop"
---

Skill Workshop holds the skills an agent writes for itself, called **learned skills**. The agent
saves a lesson after hard work and fixes a learned skill that misled it. Changes apply immediately,
and you can undo them.

Learned skills are for recurring tasks. Facts about people or the world belong in
[memory](/concepts/memory). Knowledge about one codebase belongs in that repository's docs or
`AGENTS.md`.

Learned skills belong to one agent. Skill allowlists and the per-session
**Skills** switches do not hide them. To hide one, archive it.

Skill Workshop is a bundled plugin and is on by default. To turn it off, set
`plugins.entries.skill-workshop.enabled: false`. Learned skills then stop loading. A `plugins.allow`
list without `skill-workshop` also turns it off. An admin can turn it on again with
**Turn on Skill Workshop** in the Control UI.

To write skills yourself, see [Creating skills](/tools/skills#create-a-skill). For your own skills on
a shared Gateway, see [Personal library authoring](/tools/skill-workshop/personal-library).

In a [read-only session](/gateway/permission-modes), the agent can use skills but cannot change them
or save drafts.

## How the agent learns

- **During a turn:** the agent corrects a learned skill that was wrong, or saves a lesson after hard
  multi-step work.
- **Background review:** after enough work in a conversation, a background run saves anything worth
  keeping. See [Self-learning](/tools/self-learning).
- **[`/learn`](#learn):** asks the agent to learn now.
- **Learn from history:** this Control UI button opens a chat in which the agent reviews earlier
  conversations.
- **[Unused-skill cleanup](#unused-skill-cleanup)** archives learned skills nobody used for 30 days.
- **[Skill diet](#skill-diet)** shortens one oversized learned skill a day.

<a id="changes-and-recovery" />

## Undo

To undo what a background review changed, use one of these:

- Press **Undo** on the **Learned** row in the Control UI chat.
- Say "undo" in the conversation.
- Press **Undo** on the channel notice, or send its `/learn undo <id>` command. Only the owner can
  use the command, and Gateway clients also need `operator.admin`.

This restores the version from before the review and archives any skill the review created. Channel
notices are off by default. See [Self-learning](/tools/self-learning#what-you-see).

You can also undo one skill from its **History** tab in the Control UI or from
the CLI:

```bash
openclaw skills workshop restore deploy-staging
openclaw skills workshop restore deploy-staging --version <version-id>
```

Restoring saves the current copy first, so you can undo an undo. A new skill has no earlier version,
so archive it instead.

OpenClaw skips `node_modules` directories when restoring a skill. If the scripts use npm packages,
reinstall them from the restored `package.json` before running the scripts.

## Drafts

To review background learning before it applies, set
`plugins.entries.skill-workshop.config.autonomous.mode` to `"propose"`. Reviews then save drafts, each
with a complete proposed `SKILL.md` and a reason. OpenClaw does not announce drafts, and agents do
not load them.

Review drafts in either place:

- **Control UI:** the **Drafts** list on **Plugins → Skill workshop**. **Apply** saves the change, and
  you can undo it. If the skill instructions have changed since the draft was made, **Apply** keeps
  the current instructions and leaves the draft for review. Ask your agent to compare the changes
  and save a new draft. Older drafts without a starting version still apply as before.
  **Discard** deletes the draft.
- **Chat:** `/learn drafts` has the agent compare the drafts with your skills, propose which to keep,
  and ask before it saves. `/learn drafts <skill>` covers one skill. You can add a focus, for example
  `/learn drafts deploy-staging keep only the rollback step`.

Each agent can have 50 waiting drafts. After that, reviews save nothing new.

<a id="collection-review" />
<a id="weekly-curator" />

## Unused-skill cleanup

In `auto` mode, OpenClaw archives a learned skill that was not read, viewed, or changed for 30 days.
You can restore it any time.

A recorded read is a `read` or `skills_read` call, or a successful shell command
that prints the file, such as `cat`, `head`, `tail` or `sed -n`, run through
`exec` or the Codex app-server shell. A skill you select for a Codex turn also
counts as a use; reading it later in the same turn does not count again.

On Windows, `exec` reads are recognized in the shell that runs them: PowerShell
`Get-Content`, `gc`, `type` or `cat` with one plain path on the Gateway, and
`type` on a Windows node, which runs commands through `cmd.exe`. Codex reports
its own reads, including PowerShell `Get-Content`. Commands with variables,
pipes, wildcards or several statements are not counted.

Cleanup runs for agents on the embedded OpenClaw harness and on Codex
app-server. It is off for sandboxed agents and other harnesses, whose skill
reads OpenClaw does not fully observe.

Cleanup only trusts days it observed. Each agent has a start of continuous
observation: the first turn run by the OpenClaw or Codex harness, unsandboxed,
with usage tracking on. Any other turn, such as one on another harness or in a
sandbox, restarts it. By default, nothing is archived until 30 days after that start, so after an
upgrade or a switch back from another harness, skills get a full 30 observed
days before they can be archived.

<a id="skill-workshop-usage-decay" />

### Skill Workshop usage decay (Labs)

Enable **Settings → Labs → Skill Workshop usage decay**
(`agents.defaults.experimental.skillWorkshopDecay: true`, default off) to opt
into faster reversible archiving for learned skills under `workshop-skills/`
only. While enabled, cleanup still runs only in `auto` mode, and repository,
workspace, `.agents/skills/`, and ClawHub skills are untouched.

- Soft-archives a learned skill after at least 7 idle days and 150 observed
  turns without use (50 if never used), capped at the 30-day ceiling.
  Cron-referenced skills stay live; cron, heartbeat, scheduled/HTTP hook,
  incognito, and failed attempts do not count toward turn thresholds.
- Archived recovery copies are retained indefinitely and can be restored any
  time.

Daily turn counts are only recorded while this flag is enabled. See [Experimental features](/concepts/experimental-features).

## Skill diet

In `auto` mode, OpenClaw also shortens one oversized learned skill per agent each day. It considers
skills whose `SKILL.md` is over 12 KB and has not changed for a day.

The agent's primary model moves sections that only some runs need into files under `references/`,
adds an index to `SKILL.md`, and tightens the rest. A second model call checks that no rule was lost
or changed. If the result does not pass, the skill stays as it was.

A diet makes two to four model calls and sends the skill's text to that provider. To undo it, run
`openclaw skills workshop restore <name>`, or restore the previous version from the skill's history in
the Control UI.

<a id="learn" />

## `/learn`

```text
/learn
/learn docs/runbook.md; focus on recovery
/learn drafts
/learn drafts deploy-staging keep only the rollback step
```

With no request, the agent saves the reusable lessons from the current conversation. With a request,
it reads the paths, URLs, or notes you name. It updates a skill that already covers the task, or
creates one if none does, and tells you what changed. If there is nothing to learn, it changes nothing.

If your memory plugin supports learning, `/learn` saves guidance for recurring tasks as skills, and
facts, preferences, and decisions as memory. See
[memory runtime](/plugins/sdk-overview/memory-and-context#provider-neutral-memory-runtime).

`/learn` works in every learning mode, but not in sandboxed sessions or when tool policy hides its
tools.

## Agent tool

The agent uses the `skill_workshop` tool to change learned skills. It is part of
`tools.profile: "coding"`. With a stricter policy, add it to `tools.allow` or `tools.alsoAllow`.

| Action        | Parameters                                           | Effect                                                                   |
| ------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ |
| `list`        | —                                                    | Lists live skills, archived skills, and waiting drafts                   |
| `view`        | `name`, optional `file_path`, `version`              | Reads a file, current or from a saved version                            |
| `create`      | `name`, `content` (full `SKILL.md`)                  | Creates a new skill                                                      |
| `patch`       | `name`, `old_text`, `new_text`, optional `file_path` | Replaces one exact, unique span                                          |
| `write_file`  | `name`, `file_path`, `content`                       | Writes a support file, or rewrites `SKILL.md`                            |
| `remove_file` | `name`, `file_path`                                  | Deletes one support file; `SKILL.md` goes only through `archive`         |
| `archive`     | `name`, optional `absorbed_into`, `reason`           | Hides the skill; `absorbed_into` names the live skill that now covers it |
| `restore`     | `name`, optional `version`                           | Restores the newest saved version, or the one named                      |
| `draft`       | `name`, `content` (full `SKILL.md`)                  | Saves a [draft](#drafts) for review; changes no skill                    |
| `view`        | `draft`, optional `file_path`                        | Reads a waiting draft                                                    |
| `discard`     | `draft`                                              | Deletes a reviewed draft; background reviews cannot discard              |

Actions that change a skill accept `reason`, a short line that appears in the history and the notice.

A write is refused when it breaks one of these rules:

- Names use 1-63 lowercase letters, digits, or hyphens and start with a letter or digit.
- `SKILL.md` needs a `name` that matches its directory and a `description` of 1-1024 bytes (aim for
  about 160). Its size limit is `plugins.entries.skill-workshop.config.maxSkillBytes`, and total
  markdown across a skill's files stays within `max(maxSkillBytes, 48000)` bytes.
- Support files go under `references/`, `templates/`, `scripts/`, or `assets/`, up to 256 KiB each.
  Absolute paths, traversal, and symlinks are refused.
- Internal harness wrapper names (host-prefixed or runtime-scoped tool wrappers) are refused in
  markdown files; name the portable tool or CLI command instead.
- Subagent, scheduled cron, and hook runs can read learned skills with `list` and `view`, while
  edits require a live primary or ACP session (or a Workshop-owned background review).
- The security scanner must not find a critical problem, such as a literal secret.

`Advisory (not blocking)` lines in a result are style suggestions. The write succeeded.

## Configuration

```json5
{
  plugins: {
    entries: {
      "skill-workshop": {
        config: {
          autonomous: { mode: "auto" },
          maxSkillBytes: 40000,
        },
      },
    },
  },
}
```

| Setting                                                           | Default  | Effect                                                                                                                                                                            |
| ----------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins.entries.skill-workshop.config.autonomous.mode`           | `"auto"` | `"auto"` enables the background review, unused-skill cleanup, and the [skill diet](#skill-diet). `"propose"` makes the review save [drafts](#drafts). `"off"` disables all three. |
| `plugins.entries.skill-workshop.config.autonomous.channelNotices` | `false`  | Also post background review notices to channel conversations, except Slack.                                                                                                       |
| `plugins.entries.skill-workshop.config.maxSkillBytes`             | `40000`  | Maximum `SKILL.md` size in bytes (1024-200000).                                                                                                                                   |

In every mode, the agent can still create and update learned skills when you ask, through `/learn`, or
in a **Learn from past conversations** session.

## Where files live

```text
<agentDir>/workshop-skills/
  <name>/
    SKILL.md
    references/  templates/  scripts/  assets/
  .archive/
    <name>/<versionId>/     # full copy of the skill before each change
  .drafts/
    <draftId>/SKILL.md      # proposed skill waiting for /learn drafts
```

`<agentDir>` defaults to `<state-dir>/agents/<agentId>/agent`, or
`agents.entries.<id>.agentDir` when set. `<state-dir>` is `~/.openclaw` unless
`OPENCLAW_STATE_DIR` overrides it.

OpenClaw keeps the newest 10 versions of each skill and the newest 500 history entries per agent.

## Operator surfaces

- **Control UI:** open **Plugins → Skill workshop** to read skills, compare versions in **History**,
  restore or archive a skill, review drafts, and change the learning mode. Skills idle for two weeks
  are flagged.
- **CLI:** `openclaw skills workshop list | changes | show | archive | restore`. See
  [Skills CLI](/cli/skills#skill-workshop).
- **Plugins:** the [`skill_changed`](/plugins/hooks/reference#skill-lifecycle) hook reports each
  change.

Gateway methods take an optional `agentId` (default agent when omitted):

| Method                         | Scope            | Params                                     | Returns                                                                                                                                                         |
| ------------------------------ | ---------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills.workshop.list`         | `operator.read`  | —                                          | `agentId`, `mode`, `root`, live `skills` (with `useCount`, `lastUsedAtMs`), `archived` versions, waiting `drafts` (`id`, `skillName`, `summary`, `createdAtMs`) |
| `skills.workshop.changes`      | `operator.read`  | `limit` (up to 500), `beforeMs`            | `changes`, newest first                                                                                                                                         |
| `skills.workshop.read`         | `operator.read`  | `name`, `filePath`, `versionId`, `draftId` | `name`, `filePath`, `content`, `files`                                                                                                                          |
| `skills.workshop.archive`      | `operator.admin` | `name`, `reason`                           | `change`                                                                                                                                                        |
| `skills.workshop.restore`      | `operator.admin` | `name`, `versionId`                        | `change`                                                                                                                                                        |
| `skills.workshop.undo`         | `operator.admin` | `runId` (a review's run id)                | `status` (`undone` or `already-undone`), `changes` made by this call                                                                                            |
| `skills.workshop.applyDraft`   | `operator.admin` | `name`, `draftId`                          | `changes` made by saving the draft; the draft is deleted                                                                                                        |
| `skills.workshop.discardDraft` | `operator.admin` | `name`, `draftId`                          | `changes` (always empty); the draft is deleted                                                                                                                  |

<a id="when-an-older-backup-cannot-be-restored-automatically" />

## Upgrading from earlier releases

Earlier releases saved learned skills as proposals. Run `openclaw doctor --fix` to turn pending
proposals into [drafts](#drafts) and remove the old settings, then review them with `/learn drafts`. See
[State migrations](/cli/doctor/state-migrations).

The `skills.proposals.*` and `skills.curator.*` Gateway methods return an error that names the
replacement. For removed plugin hooks, see
[Removed surfaces](/plugins/sdk-migration/removed-surfaces#skill-workshop-proposal-hooks). OpenClaw does
not restore backups under `<agentDir>/skill-workshop/collection-backups/`. Copy any files you need by
hand.

## Troubleshooting

| Problem                            | Check                                                                                                                                                                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nothing is ever learned            | `plugins.entries.skill-workshop.config.autonomous.mode` is `auto` (or `propose`, then check `/learn drafts`), the conversation is eligible, and tool policy allows `skill_workshop`. See [Self-learning](/tools/self-learning#troubleshooting). |
| Agent cannot call `skill_workshop` | Sandboxed runs do not get the tool. Use a non-sandboxed session or the CLI. Otherwise add the tool to `tools.allow` or `tools.alsoAllow`.                                                                                                       |
| A write is refused                 | The error names the fix: rename the skill, correct the frontmatter, shorten the description or `SKILL.md`, or remove the flagged line.                                                                                                          |
| An unwanted change was made        | Press **Undo** on the notice, say "undo", send `/learn undo <id>`, or run `openclaw skills workshop restore <name>`.                                                                                                                            |
| A skill was archived unexpectedly  | Unused-skill cleanup archives skills with no activity for 30 days. Run `openclaw skills workshop restore <name>`.                                                                                                                               |
| A skill was split into references  | The daily [skill diet](#skill-diet) shrank it. Run `openclaw skills workshop restore <name>` to undo.                                                                                                                                           |

`openclaw doctor` warns when a tool profile or allowlist blocks background reviews. Allowing the tool
does not make it available inside a sandbox.

## Related

- [Self-learning](/tools/self-learning) for the background review
- [Skills](/tools/skills) for load order and visibility
- [Creating skills](/tools/skills#create-a-skill) for hand-written `SKILL.md`
- [Skills config](/tools/skills-config#workshop-settings) for the Workshop settings schema
- [Skills CLI](/cli/skills#skill-workshop) for `openclaw skills workshop`
