# Legacy update code (bridge)

This directory, `src/infra/update-*` and `src/infra/package-update-*` bridge v2026.11.7, v2026.11.10-beta.1 and earlier. Owned installs use [`src/update/`](../../update/AGENTS.md).

## What still runs here

- Shipped updaters first install in place using old code. Preserve new-release contracts: migrated-finalize worker (`--check` and capabilities), candidate `update` with `OPENCLAW_UPDATE_POST_CORE=1`, `dist/cli/daemon-cli.js` exports and `scripts/lib/update-compat-inventory.json` chunks.
- Remaining routes: `openclaw update --dry-run` including install switches, historical package-to-Git switches, package `--tag main`, immutable installs, `update repair`, `update status` and `assertUpdateRecoveryAdmission`. Forward package-to-dev hands the built worktree to `src/update/`.
- Gateway status, history, reporting and recovery remain here. `update.run` uses the release updater.

## Rules

- Follow the [source-comment rule](../../../AGENTS.md#design) in the bridge. Preserve capability strings, flag names and exports consumed by shipped updaters.
- No features. Name the affected route. Preserve shipped contracts. Fix shared behavior in `src/update/` in the same PR.
- Only a stable backport reaches steps before new code starts. Name that stable line in the PR. Main alone affects only the routes above.
- Migrate remaining routes first. Delete the bridge only once the oldest supported source uses `src/update/`.
