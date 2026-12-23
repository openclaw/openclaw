<!--
Optional linked context:
Add a visible `Closes #<issue-number>` or `Related: #<issue-number>` line
below this comment.

Write for users, maintainers and contributors scanning open PRs. Make the
whole description understandable without reading the diff or following a link.
Use plain language. Omit review-bot instructions, scores, commit lists and
internal workflow notes. Describe private examples without naming private
repositories, linking to them or exposing identifying details.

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
Describe the concrete user, product, or operational problem.
For a reported problem, start in the person's own words:
what were they trying to do, what did they notice, and how did it affect them?
Only describe thoughts or feelings they shared. Save technical explanations
and measurements for the sections below.

Good: "I scrolled back to catch up on the chat, but it kept jumping. I lost
my place and couldn't follow the conversation."
Symptom alone: "Messages briefly disappear when scrolling back."

For features, preventive changes, or internal work, name the task or risk
that prompted the change without inventing an incident.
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
-->

## How It Was Tested

<!--
What did you try, what happened, and what remains unverified? For a fix,
describe how the original failure behaved before and after the change.
Keep the results that help readers judge the change. Link longer public
logs or recordings after removing sensitive details. If you only inspected
the code or ran automated tests, say so.

For visual changes, follow the PR visual-proof standard:
https://github.com/openclaw/openclaw/blob/main/.agents/skills/openclaw-pr-maintainer/references/media.md#pr-visual-proof
-->
