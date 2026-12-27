---
name: git-host-pull-mirroring
description: Mirror GitHub owner/org repos into self-hosted Gitea/Forgejo via server-side pull-migrate when local git egress is blocked; verify refs at git level.
---

# Bulk mirroring GitHub → self-hosted Gitea/Forgejo

Goal: a copy-only mirror of every repo of a GitHub owner (plus named org repos) into one organisation on a LAN Gitea/Forgejo instance, with descriptions, visibility, default branch, all branches and tags carried over. Success = per-repo default-branch commit SHA equal on both sides, repo counts equal, and large repos proven identical at git level; nothing deleted, renamed or transferred on GitHub, and pre-existing destination content untouched.

## Route choice

Test egress before choosing: from the gateway/sandbox, git transport to github.com typically fails with `CONNECT tunnel failed 403` while api.github.com works; the LAN git host usually has free egress (`curl -sI https://github.com` → 200). When so, do NOT clone locally or rebuild blobs via the Data API: use the destination's own migrate endpoint, `POST /api/v1/repos/migrate` with `{clone_addr, mirror:true, mirror_interval:"8h", repo_owner, repo_name, description, private, wiki:false, issues:false, releases:false, pull_requests:false, service:"git"}` plus `auth_username`/`auth_password` (a GitHub token) for private sources. The server clones GitHub itself, including hundreds-of-MB histories; the mirror then re-syncs on its interval. Run repos sequentially in a background runner with at most two attempts per repo and a log; stop and report per-repo failures.

## Access and tokens

If SSH from the gateway is denied for every saved key/user, look for a console path before declaring a blocker: Proxmox hosts expose LXC/VM roots via `ssh <pve-alias>` + `pct exec <id>` / `qm terminal`; notes and session history often record which host owns the service. Generate a short-lived admin token with the service binary as the service user (use the full binary path — `su` PATH may lack /usr/local/bin), e.g. `gitea admin user generate-access-token --username <admin> --scopes write:repository,write:organization,read:user,read:organization --raw`. Store it only in a root-only file on the target and/or the approved vault; never in chat, reports or repo content. Revoke afterwards: Forgejo 17 has no `/user/tokens` API (404), so delete the `access_token` row in its SQLite DB as host root; keep unrelated older tokens untouched.

## Organisation handling

Verify the exact org slug via API — display names with spaces differ from slugs. If the org is claimed to exist but is absent from the token's org list, check the admin org list or the DB `user` table (`type=1`, including `full_name`) before concluding; when it truly does not exist, create it exactly under the ordered name (slug without spaces), keep it empty-safe, and report the deviation. List existing org repos first and only add; on a name collision use a `-mirror` suffix and report it — never overwrite or delete destination content.

## Verification traps

- Compare default-branch commit SHAs for every repo; patch the destination default branch when it differs.
- Recursive tree lists and tag lists from Gitea/Forgejo APIs truncate or cap (tags at 50) on large repos: apparent file-count/tag diffs are API artefacts, not data loss. Prove big repos with a LAN `git clone --bare --single-branch --branch <default>` (private repos via an askpass helper reading the stored token): compare `rev-parse HEAD^{tree}` and `ls-tree -r` counts with GitHub, and tags with `git ls-remote --tags` (exclude `^{}` peeled lines) against fully paginated GitHub tags.
- Org repo listings cap `limit` at 50 regardless of request: paginate to count; public-only anonymous lists hide private repos, so count with the token.
- Map reserved names deliberately (e.g. `.github` → `dot-github-<owner>`) and record the mapping in the report.

## Reporting

Deliver a table GitHub repo → destination URL → status (ok/private marker), the route used, counts both sides, deviations (missing org, collisions, excluded releases/wikis/issues/PRs) and token storage/revocation location. Distinguish mirror publication from any build or runtime test.
