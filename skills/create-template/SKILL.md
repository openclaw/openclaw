---
name: create-template
description: Draft a shareable Template for a person to review, either from this agent or from their description of a new one (a role, plugins, automations). Tell the person you are drafting the Template as you load this skill.
user-invocable: true
---

# Create a Template

Stay with this agent in this conversation. Prepare a private draft. The person decides whether to publish it.

1. **Start in chat.** Say “I'm drafting the Template now. I'll check what goes with it.” Run the existing inventory command:

   `node <absolute-skill-directory>/scripts/inventory.mjs <absolute-current-agent-workspace> --agent <this agent's id> --json`

   **Create template** in the agent menu and requests to make a Template from this agent use this command as written. It saves the exact copy. When the person describes a different Template, add `--describe` to inventory available dependencies for the proposal.

   Add `--draft <id>` only for the request-specific `workContext.detail.draftId` supplied by the Control UI. Otherwise the command starts a fresh draft. Keep its `draftId` and `draftPath`. Relay any warnings. If the command result is uncertain, inspect it before retrying.

   Call `screen(action="template_review", draftId="<returned draftId>")` in this conversation. For a copy of the current agent, the files are already saved. Finish with the review card, or explain how to reopen the private review if the card is unavailable. For a described Template, continue below while the card offers sign-in.

2. **Send two short updates, at the decisions they describe.** Use `message(action="send", final=false)` in this chat, with no target. Send each as its own call in its own turn, before the file write. Don't send them as one paragraph, batch them with the write, or wait until the card opens. If messaging is unavailable, use ordinary progress text at the same steps.
   - As you choose skills and plugins, say what you're adding: “I'm adding Calendar Briefs and the Google Calendar plugin for the morning brief.”
   - As you choose automations, do the same: “I'm adding the weekday brief automation.” If none apply, say so briefly.

   These are examples, not a script. Use only facts from this agent, or from the person's description when the Template is a new one. One or two short sentences per message; no role essay, file names, internal terms, personal details, or inventory counts. The three messages should tell the person something new each time.

3. **Write once.** Write the [proposal](#proposal-format) to this request's `draftPath` with one file write. Describe how to do the job, handle uncertainty, and hand work back. Keep conversations, memories, personal details, private URLs, local paths and secret values out of the proposal.

   For a described Template, write the role, scope, instructions and automations from the description. Its automations are new and need not exist on this agent. Leave out this agent's avatar, its automations, and any skill or plugin the person didn't name. For one they did name, use the inventory's ref and version when it has them. The inventory only knows how something was installed here, so a published plugin that was installed from a local file is counted in `notPortable` without a ref. Look that one up with a tool you have, such as `plugins(action="search", query="<name>")`, and declare the package `name` and `latestVersion` it returns. If you can't find an exact published release, say so and leave it out instead of guessing a ref or version.

   A described Template may also need something only its new owner knows, such as a repository or their time zone. That is asked on first run, not now: add a `BOOTSTRAP.md` to `files` that asks for it. Declare an automation that depends on the answers with `enabled: false` and `timezone: UTC`, and have `BOOTSTRAP.md` save the answers, set the owner's time zone on that declared job, and turn it on once they agree, without creating a second job. This first-run setup is only for a described Template. A shared agent's automations keep the schedule and time zone the inventory reports.

4. **Open private review.** After the write succeeds, reuse the card already attached to this draft: it opens review when the draft is ready and sign-in is verified. If no card was attached, call `screen(action="template_review", draftId="<this request's draftId>")` on its own. The review builds and checks the exact archive; no second validation or generic docs lookup is needed. End with the card alone, not a recap or a claim that it rendered. Only the person can publish. If review can't open in the active administrator Control UI, keep the draft and explain the blocker. For revisions, update this draft and open a fresh review; don't upload, print internal paths or IDs, or invent a review link.

## Proposal format

Write one JSON object to `draftPath`:

```json
{
  "name": "research-brief",
  "description": "Turn a question and sources into a cited brief.",
  "version": "0.1.0",
  "scope": {
    "input": "A research question and sources.",
    "job": "Compare the evidence for each answer.",
    "output": "A short brief with links and open questions.",
    "authority": "Read the supplied sources. Ask before contacting anyone."
  },
  "manifest": "---\nschemaVersion: 1\nagent:\n  id: research-brief\n---\nStart with primary sources. Link each claim to its evidence. When sources disagree, show where they differ and say what would resolve it. Lead with the answer and put uncertain findings last.\n",
  "files": []
}
```

- `name` is a lowercase unscoped package slug and must equal `agent.id`; `version` is exact semver, `0.1.0` for a first draft. Do not use the current agent's personal name unless it describes the role.
- `scope` has all four fields, each one or two sentences. Review appends them to `CLAW.md`.
- `manifest` is the complete `CLAW.md` text: YAML frontmatter, then a Markdown body that becomes the new agent's `SOUL.md`. Keep `schemaVersion: 1`. `categories` is an optional top-level frontmatter key beside `agent`: a list of one to three lowercase slugs such as `engineering`, `operations`, `research`, `productivity`, or `personal`.
- Set `agent.id` to the slug. The card derives a display name from it unless you provide `agent.name`, and uses the top-level `description`. Leave out `tools`, `sandbox`, and `model` unless the person asked for them; a tool profile is rejected without an explicit allowlist of concrete tool names, and the new agent otherwise inherits its host's defaults.
- Use `files: []` unless the role needs another file. For a described Template, put newly authored text in `files` and map it in the frontmatter. Give each entry its package-relative path and full text: `{ "path": "skills/portable-checklist/SKILL.md", "content": "---\nname: portable-checklist\n..." }`. Use `workspace.bootstrapFiles` for startup files such as `AGENTS.md` and `workspace.files` (`source`, `path`) for others. The body already supplies `SOUL.md`; do not map `SOUL.md` separately. A first-run script is a file at the path `BOOTSTRAP.md` with no frontmatter entry at all.
- Add dependency sections only when needed:

  ```yaml
  skills:
    - path: skills/portable-checklist
    - ref: "@publisher/skill-name"
      version: 1.2.3
  plugins:
    - ref: "@publisher/plugin-name"
      version: 2.0.0
  automations:
    - id: daily-summary
      name: Daily summary
      schedule: { cron: "0 9 * * *", timezone: UTC }
      session: main
      message: Summarize what changed since yesterday.
  ```

  A bundled skill at `skills/portable-checklist` needs `skills/portable-checklist/SKILL.md`, with a `name` and `description`, in `files`. MCP requirements go in `mcpServers` with environment values left as `${NAME}` references. Review rejects unsafe paths and credential-like content.
