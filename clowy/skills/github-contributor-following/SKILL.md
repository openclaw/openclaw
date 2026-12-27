---
name: github-contributor-following
description: When asked to follow contributors of a GitHub repository, enumerate them completely, apply the requested human/bot scope, and verify follow actions.
---

# GitHub contributor following

1. Resolve the exact owner/repository and fetch contributor lists page by page until the API indicates no further page. Never treat a full page as the complete list; record total pages/accounts and deduplicate logins.
2. Apply the user's scope literally. If they request humans only, exclude accounts that GitHub identifies as bots (including explicit \[bot\] accounts); do not infer that a bot-like username is a bot or a real person. If API metadata is ambiguous, inspect the account profile before following or ask about unresolved accounts. If they request both, include all contributor accounts.
3. Following is an external account action. Act only when the user explicitly requests it. Prefer one follow per unique eligible login; record successes and failures, and do not claim completion for any account that was not processed.
4. Report the exact number followed and any skipped/failed accounts. Success means all pages were exhausted and each intended account's follow action returned success.
