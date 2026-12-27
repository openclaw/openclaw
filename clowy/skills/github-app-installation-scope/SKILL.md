---
name: github-app-installation-scope
description: When granting a GitHub App access to repositories, verify installation ownership and scope; guide cross-owner access through the target owner's own installation.
---

# GitHub App installation scope

Grant the app access only through an installation owned by the repository's account or organization. Before adding a repository, verify the installation owner and the target repository owner. An installation created under a personal account cannot be extended to repositories owned by another user or organization.

If owners differ, do not retry adding the repository to the existing installation. Have an administrator of the target organization install or approve the app there, then verify the new installation's repository selection and required permissions. After that, configure any webhook receiver or automation to recognize only the explicitly authorized repository and its installation ID.

Verify the grant from the API, not from the owner's report of clicked buttons. With an App JWT, `GET /app/installations` lists one entry per installation (`account.login`, `target_type`, `repository_selection`, `permissions`); the target owner's installation must appear there before any write through it. `GET /app` reflects a saved app-level permission change immediately, but existing installations keep their previous permission set until each installation approves the update — an old set on an installation nobody re-approved is expected, not evidence of a failed click. A missing target-owner entry means the install flow never completed for that owner (often it landed on the configure page of an account where the app is already installed); re-check after the owner retries instead of assuming propagation delay.

Give the owner a target-pinned install link so account selection cannot land on the wrong owner: `https://github.com/apps/<slug>/installations/new/permissions?target_id=<ownerId>&suggested_target_id=<ownerId>` (owner id from `GET /orgs/<org>` or `GET /users/<user>`). Have them confirm the target account shown on the page, the repository selection, and the permission list before confirming.

Name the exact permissions in the click instructions for org-level writes through an installation token — repository permission Administration write for creating repositories in the org (`POST /orgs/<org>/repos`), organization permission Administration write for org profile fields (`PATCH /orgs/<org>`), and contents write for file uploads. After an app permission change, the install or approval flow must accept the new permission version; an installation that never accepted it cannot use the new scopes.

## Diagnose org-access failures before choosing a route

A 403 whose message cites "OAuth App access restrictions" is an org-side policy per OAuth app, not a membership or scope problem: it persists even when the token's user is an org owner. Lift it only by the org owner approving that OAuth app (or setting third-party access to "No restrictions"), or bypass it for the task with a GitHub App installation token or a classic PAT, which the restriction does not govern. While it is active, user-scoped reads (`GET /user/orgs`, `GET /user/memberships/orgs`) can return empty or filtered lists and the single-membership GET can 403, so an empty list is not proof of non-membership; before treating any successful read as evidence of token access, check whether the same endpoint answers unauthenticated — public data proves nothing about the token.

Detect an unpublished app by comparing unauthenticated `GET /apps/<slug>` (404) with `GET /app` under an app JWT (200). Private apps install only on the owner's own account and on orgs the owner owns; if the target org is absent from the install dropdown or a target-pinned install link 404s, the acting login is not an owner of that org — verify which login the browser actually uses before retrying the flow.

Success means the target repository appears in the target owner's installation with the minimum required permissions, and any automation is scoped to that repository and installation; a failed add attempt is not evidence that access was granted.
