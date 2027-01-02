# Update owner

Read the [update implementation contract](#update-implementation-contract) before behavior changes. `update.run` and `openclaw update` use this owner for Git and global npm, pnpm and Bun installs on Linux, macOS and Windows.

- Keep local fallback before dispatch only. A [lost Gateway acknowledgement](../../docs/install/updating.md#update-openclaw) after dispatch must not start a second update.
- Explain preflight refusals before mutation. Build separately while Gateway serves. Validate config and plugins from the target serving directory.
- Attach serving release and service once via `attach-launcher.ts`. Convert shipped services on first update. Publish, record trial and request one restart. Seeded desktop `update publish-app` never opens state.
- Keep `launcher.ts` frozen. Use Node built-ins only. It starts trials, commits on ready or rolls back. The switched Gateway records outcomes.
- Follow the [source-comment rule](../../AGENTS.md#design) in the updater. Preserve wire records used as inputs and expectations in the [frozen launcher contract tests](frozen-contract.test.ts).
- Fix release updates here. Fix shared [bridge](../cli/update-cli/AGENTS.md) behavior in both owners in one PR.

## Update implementation contract

Update, Doctor, service lifecycle, migration, and plugin-loading changes must
keep these invariants. Paths are relative to the repository root. Implementation
details and rationale are
[optional background](../../contributing/install/updating/implementation-background.md),
not required reading.

- **One update owner.** `src/update/` owns Git and global npm, pnpm, and Bun
  release updates; Gateway `update.run` and `openclaw update` use that owner.
  Keep one owner per responsibility, and ask before new config options or
  intentional schema, durability, retention, or permission changes, as required
  by `AGENTS.md`. Owners: `AGENTS.md`, `src/update/AGENTS.md`,
  `src/update/run.ts`, `src/update/store.ts`.
  Desktop app publication uses the same preparation lock. A matching active app
  trial resumes; a different active trial blocks publication. A serving release
  newer than the app's build is kept and no trial is armed. This path writes
  no update ledger or update-result report, as before.
- **Keep the updater small.** Prefer fixing the existing update path to adding
  a parallel branch that handles the same step.
- **Prepare while the old Gateway serves.** Prepare the candidate separately
  and check it at its serving path with its own loader; candidate checks must
  not write live state the running build still reads.
  Do no update work in the stopped-Gateway window: work needing the new build
  runs in that release. If an older updater replaced bundled files during staging,
  the new release restores them from its own package without fetching that
  release from a registry again. Owners: `src/update/run.ts`,
  `src/update/check-release.ts`, `src/update/check-release.test.ts`.
- **Keep service ownership.** Revalidate the selected installation and native
  service before activation, keep a resident-launcher-owned service on that
  owner, and leave node-only package installs on their existing update route.
  A node-only package that still holds an unstarted pending trial routes to its
  package installer unchanged only when the trial's recorded previous
  installation and the running package resolve to the same physical directory
  when routing runs, including a versioned package-manager directory that has
  not moved; a moved or missing root never qualifies. Before the swap it
  refuses with a retry time until Doctor's run admission treats that identityless
  run as abandoned (30 minutes without activity). The installer settles only the
  trial selected when routing ran, never one published later, as interrupted
  and removes it only when the package transaction completes after verified
  activation, or when an already-current package update finishes without error;
  dry runs, refusals, failed swaps, rollbacks and Git installs keep the receipt
  and its run, and a newer receipt is never touched.
  Dev switches, started trials and real release slots keep the release owner.
  Owners: `src/update/convert-service.ts`, `src/update/convert-service.test.ts`,
  `src/update/cli.system-service.test.ts`, `src/update/installation-identity.ts`.
- **Preserve the launcher boundary.** The launcher's frozen fields and trial IPC
  are pinned by `src/update/frozen-contract.test.ts`; launcher format or IPC
  changes are protocol/version bumps and need explicit approval under `AGENTS.md`.
  The IPC listener must not keep a stopped Gateway alive.
  Owners: `src/update/launcher.ts`, `src/update/gateway-trial.ts`.
- **Let the launcher settle trials.** Commit only when the selected target
  reports ready with its recorded build identity; exit 78 during a trial,
  two failed starts, or an exhausted trial budget triggers launcher rollback.
  The rollback reason lists the last startup phase the launcher observed for each
  candidate attempt, or `unknown` if it saw no matching phase. A candidate the
  launcher stops before it is ready also names its failing readiness checks; the
  recorded startup output lists every startup phase still open. When available,
  it includes the child PID, elapsed time, and exit code or signal. Find these
  details in the launcher log, `openclaw update status`, or `openclaw doctor`.
  The app alert explains the rollback and how to retry instead.
  State preparation and startup share the twenty-minute ceiling, with at most
  ten minutes after state preparation. Owners: `src/update/launcher.ts`,
  `src/update/launcher.test.ts`.
- **Migrate only after exclusive handoff.** The old Gateway must stop and close
  its state readers, writers, and identity descriptors before the successor
  mutates live state; ordinary starts and trials use canonical in-place migration
  owners, not a new private-tree Doctor or file-swap flow.
  Owners: `src/state/state-upgrade.ts`, `src/state/state-upgrade-databases.ts`,
  `src/gateway/server-close.ts`.
- **Keep the update window independent of stored history.** Startup after an
  update and update-driven Doctor runs (`OPENCLAW_UPDATE_IN_PROGRESS=1`) do work
  that scales with the change, not with database size: no whole-database copy,
  snapshot or backup, and no full SQLite integrity check. The one exception is
  the reader-floor recovery image below. A data repair that must scan every
  session, decompress archives or back up a database runs only from explicit
  `openclaw doctor`. A full copy of a 124 GB agent database once kept a team
  Gateway down for 7 minutes, so judge startup work on the largest real store,
  not a small fixture. Owners: `src/commands/doctor-startup-migrations.ts`,
  `src/commands/doctor-session-transcripts.ts`.
- **Publish recovery before mutation.** Before a reader-floor increase or
  repaired config write, durably record independent original images and the
  complete target-owned `.restore` manifest; retries reuse originals, and
  compatible schema steps need no database image.
  Refuse an uncovered raised-floor path before stopping the old Gateway and
  retain recovery for published targets without a manifest.
  Owners: `src/state/state-upgrade-restore.ts`,
  `src/state/state-upgrade-restore.test.ts`,
  `src/state/state-upgrade-databases.test.ts`, `src/update/rollback-source.ts`.
- **Restore only recorded state.** Keep the restore manifest's existing
  `{v:1,runId,files:[{live,preimage}]}` contract: absolute paths, null preimages
  removed before image renames, and interrupted renames replayed from the same
  record; malformed records fail visibly.
  Never restore a stale backup over newer data.
  Owners: `src/update/rollback-source.ts`,
  `src/update/frozen-contract.test.ts`, `src/infra/update-doctor-result.ts`.
- **Keep database admission honest.** Preserve exclusive custody, source-change
  checks, scoped migration integrity and foreign-key checks, full recovery-image
  verification, and each store's own schema admission.
  A running Gateway reuses its shared-state integrity admission when recording a
  new update run. Candidate startup checks its state or reuses a current seal.
  A quick or schema-only check is not full verification, and held or
  plugin-owned stores must not be checked as active agent databases.
  Owners: `src/state/state-upgrade.ts`,
  `src/state/openclaw-agent-db-schema.ts`,
  `src/infra/sqlite-index-schema.ts`, `src/cli/update-cli/schema-preflight.ts`.
- **Keep core and plugin results separate.** Settle the core run at core
  readiness through the launcher's acknowledgment and the serving Gateway;
  run normal plugin maintenance only after core readiness and trial settlement.
  Plugin work uses its existing lifecycle and capability consent, reports its own
  warnings, and must not delay or rewrite core success, send a second notice,
  or trigger core rollback. Reload receipts hash the same JSON form as the
  installed-index writer; a record changed by another operation is still refused.
  A reload refused with `retryActivation` (a drain timeout before commit) is
  queued by the Gateway until running work ends; the step completes with that
  pending note, records no new debt and settles none. Beside a load warning, the
  note only goes to the log. An uncertain result becomes the plugin warning.
  Owners: `src/update/gateway-trial.ts`,
  `src/gateway/stale-install.ts`, `src/update/plugins.test.ts`.
- **Updates always work.** Treat operator state as input, record recoverable
  failures as warnings, and refuse destructive work only for a named data risk
  with a visible next step; add no prompts.
  Every run must reach a recorded outcome naming the serving version, without
  claiming that restored files, a run ID, or an unavailable health probe prove
  a serving Gateway. Owners: `src/update/run.ts`,
  `src/update/gateway-trial.ts`, `src/update/cli.ts`.
- **Keep shipped-updater contracts.** The installed updater runs first and
  cannot gain fixes from its candidate; preserve its candidate entry points,
  serialized command contracts, and existing execution authority.
  Fix a shared release-path defect in its current owner too.
  Owners: `src/cli/update-cli/AGENTS.md`,
  `scripts/lib/update-compat-inventory.json`,
  `src/cli/update-cli/update-command-migrated-input.ts`.
- **Prove the real upgrade.** Behavior changes need an upgrade from latest stable
  through `update-restart-auth` or `published-upgrade-survivor`, plus one or two
  regression tests red on the base and green with the fix.
  The source-built `release-update-survivor` lane supplements, not replaces,
  published-driver proof; schema changes also need real launcher rollback,
  preserved seeded data, and the migration bulk-access gate.
  Owners: `AGENTS.md`, `scripts/lib/docker-e2e-scenarios.mts`,
  `scripts/e2e/upgrade-survivor-docker.sh`, `.github/workflows/ci.yml`.
- **Keep proof attributable.** Record the tested commit, published baseline,
  route, native service definition, serving build, trial outcome, schema,
  and seeded data; installed-updater changes need `T → T+1 → T+2`.
  Cover Linux systemd and container, macOS LaunchAgent, and Windows Scheduled
  Task paths; missing proof is unproven and blocks stable release.
  Owners: `scripts/e2e/lib/upgrade-survivor/release-update.mjs`,
  `scripts/e2e/lib/upgrade-survivor/schema-downgrade-run.mjs`,
  `.github/workflows/ci.yml`.
