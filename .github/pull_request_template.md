<!--
Optional linked context:
Add a visible `Closes #<issue-number>` or `Related: #<issue-number>` line
below this comment.

Write for someone who uses OpenClaw but has not read the code. The title and
opening problem statement should make sense without the diff or linked issue.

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

## User Impact

<!--
What can the affected person do or expect after this change? Name any required
action and material risk, including breaking changes or migrations. For internal
work, describe the workflow outcome and say when there is no user-visible change.
-->

## Why This Change Was Made

<!--
Why address the problem this way? Explain the decision the diff can't show.
For example, why remove the instructions from an error but keep the check that
refused the call? Mention an alternative only if it helps explain that choice.
-->

## Evidence

<!--
Say what you checked, what you observed, and what remains unknown. If you did
not exercise the affected behavior, say so. Report inspection, focused tests,
and CI only for what they showed; a planned check is not a result. Keep gaps
visible and link long output. For visual changes, follow the PR visual-proof standard:
https://github.com/openclaw/openclaw/blob/main/.agents/skills/openclaw-pr-maintainer/references/media.md#pr-visual-proof
-->
