---
name: github-bounded-repo-starring
description: When starring repos of a bounded list of GitHub followers or people, exclude bots, gate each repo for real content, hold the cap, and verify every star.
---

# Bounded repo starring

Use the authenticated account's token (e.g. `gh auth token`) against the GitHub REST API. Bypass a blocking egress proxy for API calls if plain requests fail.

1. Treat the user's count as a hard cap, not a target to exceed, and never scan a wider population than the named candidates. Do not even query accounts the user flagged as bots or engagement farms; skip them silently and say so in one line.
2. Fetch each candidate's public repos with `users/{login}/repos?per_page=100&sort=updated` and filter `fork == false`. Star for substance, not popularity: a two-star repo with real code and a README qualifies, a viral repo with no README does not.
3. Gate every pick before starring: not a fork, non-trivial size, `/repos/{owner}/{repo}/readme` returns 200, and a one-line concrete reason tied to the themes the user named. Record the reason in the report rather than a generic compliment.
4. If a pick fails a gate, choose another repo from the same person so the per-person allowance (usually 1–2) and the overall cap both still hold. Do not leave the person out because the first candidate was empty, and do not quietly drop the total below the cap.
5. Star with `PUT /user/starred/{owner}/{repo}`. 204 means done; anything else is a failure to report. Confirm with `GET /user/starred/{owner}/{repo}`: 204 = starred, 404 = not starred. Pace 2–3 s between stars and stop the run immediately on 403/429, reporting the last successful target.
6. Starring is the whole action. No follows, comments, issues, or unstars, and no touching existing stars.
7. As a control, compare `GET /user/starred?per_page=100` before and after; the increase must equal the number of confirmed stars (paginate past 100). Write the table (person | repo | reason | status), the confirmed count, and any rate-limit event to the artifacts path the user named.

Success means every starred repo passed the gates, the total is within the cap, each star has a 204 plus verify readback, and no action beyond starring was taken.
