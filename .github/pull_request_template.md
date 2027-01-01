<!--
Optional linked context:
Add a visible `Closes #<issue-number>` or `Related: #<issue-number>` line
below this comment.

Use the headings below as a guide. Adapt them to the change.
Write for people scanning open PRs who haven’t read the diff or linked issue.
Keep private repositories, identifying details, review-bot output and routine
test logs out of the description.

Required PR title:
type: <what changes for the person affected>
Types: feat, fix, improve, refactor, docs, chore.
Use a parenthesized scope only when it helps that reader.

Name the affected task and the symptom or outcome, not the implementation:
Good: fix: keep automations running when you open another chat
Bad: fix(cron): guard missing session IDs during authority restoration
Good: fix: let users sign in again after their session expires
Bad: fix(auth): add a null check to the token refresh handler

For internal-only work, name the actual developer or operator workflow affected.

For fork branch edits, follow CONTRIBUTING.md.
-->

## What Problem This Solves

<!--
What was someone trying to do? What happened, and how did it affect them?
For example, “When I scrolled up to read earlier messages, the chat jumped
back to the bottom and I lost my place.”

For new features or preventive work, describe the need or risk.
-->

## What Changed

<!--
Describe what OpenClaw does differently now. Use a concrete before-and-after
example if it helps. Mention a design choice only when it explains a tradeoff
readers would otherwise miss.
-->

## User Impact

<!--
What can people do now? Call out any steps they need to take, compatibility
changes, risks or limits. For internal work, describe whose workflow changes
and how. If nothing changes for users, say so.

Include an observation or testing gap when it helps readers judge the change.
Run the required checks before submitting. Leave routine results in CI.

For a new or retired product workflow, identify its taxonomy.yaml coverage and
maturity review. Add missing workflows as unscored until they are assessed.

For visual changes, follow the PR visual-proof standard:
https://github.com/openclaw/openclaw/blob/main/.agents/skills/openclaw-pr-maintainer/references/media.md#pr-visual-proof
-->
