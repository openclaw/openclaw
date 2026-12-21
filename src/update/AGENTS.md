# Update owner

Read the [update contract](../../docs/install/updating.md#update-implementation-contract) before behavior changes. `update.run` and `openclaw update` use this owner for Git and global npm, pnpm and Bun installs on Linux, macOS and Windows.

- Keep local fallback before dispatch only. A [lost Gateway acknowledgement](../../docs/install/updating.md#update-openclaw) after dispatch must not start a second update.
- Explain preflight refusals before mutation. Build separately while Gateway serves. Validate config and plugins from the target serving directory.
- Attach serving release and service once via `attach-launcher.ts`. Convert shipped services on first update. Publish, record trial and request one restart. Seeded desktop `update publish-app` never opens state.
- Keep `launcher.ts` frozen. Use Node built-ins only. It starts trials, commits on ready or rolls back. The switched Gateway records outcomes.
- Follow the [source-comment rule](../../AGENTS.md#design) in the updater. Preserve wire records used as inputs and expectations in the [frozen launcher contract tests](frozen-contract.test.ts).
- Fix release updates here. Fix shared [bridge](../cli/update-cli/AGENTS.md) behavior in both owners in one PR.
- **Keep the update window independent of stored history.** Startup after an
  update and update-driven Doctor runs (`OPENCLAW_UPDATE_IN_PROGRESS=1`) do work
  that scales with the change, not with database size: no whole-database copy,
  snapshot or backup, and no full SQLite integrity check. The one exception is
  the reader-floor recovery image. A data repair that must scan every
  session, decompress archives or back up a database runs only from explicit
  `openclaw doctor`. A full copy of a 124 GB agent database once kept a team
  Gateway down for 7 minutes, so judge startup work on the largest real store,
  not a small fixture. Owners: `src/commands/doctor-startup-migrations.ts`,
  `src/commands/doctor-session-transcripts.ts`.
