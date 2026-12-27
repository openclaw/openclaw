---
name: github-funding-sponsors-button
description: When a GitHub Sponsor/donate button must appear or is missing (FUNDING.yml, PayPal custom link), write the default file and separate profile approval from file errors.
---

# GitHub funding / sponsor button

Goal: a repo (or all repos of an account) offers a sponsor/donate button, and any missing button is attributed to the right cause.

## Where the file lives

- Account-wide default: `FUNDING.yml` in the **repository root** of the `OWNER/.github` repository. Note the missing leading dot inside that repo — it is `FUNDING.yml`, not `.github/FUNDING.yml`, because that repo's root _is_ the `.github` folder.
- Verify it sits in the default branch (`gh api repos/OWNER/.github --jq .default_branch`) and write to that branch explicitly.
- Do **not** copy the file into individual repos. The account default applies to every repo that has no own funding file; only add a per-repo file when a repo must differ.

## Recognised keys

`github`, `patreon`, `open_collective`, `ko_fi`, `tidelift`, `community_bridge`, `liberapay`, `issuehunt`, `lfx_crowdfunding`, `polar`, `buy_me_a_coffee`, `thanks_dev`, `custom` (up to 4 URLs). Lines for inactive platforms must stay commented out — an uncommented empty key can make GitHub ignore or warn on the file.

Example:

```yaml
github: [OWNER]
custom: ["https://www.paypal.com/donate/?hosted_button_id=XXXX"]
```

## Writing it

- Use the contents API (PUT `/repos/OWNER/.github/contents/FUNDING.yml`) with the current blob `sha` and `branch`; that keeps history linear without a clone. A stale `sha` returns 409 — refetch it rather than overwriting blindly.
- Re-read the raw URL afterwards and parse the YAML (e.g. `yaml.safe_load`) instead of trusting the write response.

## Why the button can still be missing

Two independent gates, and only one of them is the file:

1. **File gate:** reachable, valid YAML, in the default branch. Check with the raw URL (`HTTP 200`) — the raw CDN can lag a few seconds after the commit.
2. **Account gate:** the sponsor/funding profile must be enabled. `GET https://github.com/sponsors/OWNER` answers `302` while the profile is not approved and `200` once live. Repo pages then still emit `"showSponsorButton":false` in their embedded JSON, and no amount of file editing changes that.

So: when a valid funding file exists but the button is absent, report account approval as the blocker and name who must act; do not rewrite or shuffle the file to "make it appear". A later commit in `OWNER/.github` only refreshes a cache — it is not a fix for the account gate.

Check the rendered state with the repo page HTML, e.g. `grep -o '"showSponsorButton":\(true\|false\)'`, and treat the `github.com/sponsors/...` status as the authoritative signal.

## Donation URLs are not broken when they answer 403

`paypal.com/donate/?hosted_button_id=...` returns **403** to curl and to a spoofed desktop browser UA, together with a captcha interstitial. This is bot protection, not a dead link. Report the status and the reason instead of rewriting the URL or hunting for a redirect. A real check needs an interactive browser session; if none is available, say the link is unverified rather than failing the task.

## Scope

Funding changes are configuration, not content. Leave README, description, topics and licences untouched unless asked; never put e-mail addresses or unpublishable keys in the file, and add only the URLs the owner named.
