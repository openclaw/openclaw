---
summary: "Disk layout, cron store, session, model auth, sandbox, and plugin install repairs (checks 3-7b)"
title: "State, session, and plugin repairs"
read_when:
  - Doctor reports a state migration, session lock, or plugin install problem
  - You are changing on-disk state layout or state integrity checks
---

Checks 3-7b cover legacy on-disk state migrations, session integrity, model
auth health, sandbox images, and plugin installs.

If a state or agent database migration refuses to continue, Doctor reports the
cause and any native SQLite error codes. Stop the Gateway, preserve the database
and its SQLite sidecars, resolve the cause, then rerun `openclaw doctor --fix`
against the same state and configuration. Repairs can be interrupted and rerun.

## Legacy data and PostgreSQL

Run `openclaw doctor --fix` before porting SQLite stores to PostgreSQL. Port
preflight names any pending declared legacy migrations and refuses until they
are complete. This covers native Codex task assignments, Matrix inbound dedupe,
and legacy memory index sidecars.

For families already using PostgreSQL, Doctor skips these SQLite-only migrations.
Legacy memory sidecars stay unchanged; normal reindexing rebuilds the PostgreSQL
index from the memory sources and may re-embed them. See
[PostgreSQL operator guide](/gateway/postgresql#prepare-and-port-to-postgresql).

## Checks 3-7b

<AccordionGroup>
  <Accordion title="3. Legacy state migrations (disk layout)">
    Supported upgrade sources are state shapes written by releases shipped on or after July 1, 2026. Legacy imports and repairs run only in Doctor, including the Doctor pass inside `openclaw update`. Gateway startup checks readiness but does not import legacy files. If you replace a binary without the updater, stop the Gateway and run Doctor against the same state and config before restarting. The official container image runs this repair pass when it starts the Gateway.

    **Layouts Doctor migrates**

    - Session rows and transcripts: legacy `sessions.json` and JSONL history, from per-agent `sessions/` directories or explicitly configured stores, into `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. The pre-agent `~/.openclaw/sessions/` layout is not discovered automatically; configure it as an explicit session-store path.
    - Agent dir: from `~/.openclaw/agent/` to `~/.openclaw/agents/<agentId>/agent/`. See [Legacy agent directory](#legacy-agent-directory).
    - WhatsApp auth state (Baileys): from `~/.openclaw/credentials/*.json` (except `oauth.json`) to `~/.openclaw/credentials/whatsapp/<accountId>/...` (default account id: `default`).
    - Signed device identities: from `~/.openclaw/identity/device.json`, `node-device.json`, and `share-device.json` into the `primary`, `node`, and `shareExtension` rows in `client/credentials.sqlite`. Keys are preserved. Gateway and node-host startup refuse an unimported identity instead of creating a replacement.
    - Skill Workshop proposals: each pending or quarantined draft is exported to `<agentDir>/workshop-skills/.drafts/<proposal-id>/` (review with `/learn drafts`), drafts an earlier Doctor exported move to `.archive/.retired-proposals/` there, and `<state-dir>/skill-workshop/proposals/` is removed. A failed export keeps the originals and warns.

    **Formats that need an intermediate upgrade**

    Doctor leaves these files untouched. Back up the full state directory, install the named release, run its `openclaw doctor --fix`, then upgrade again.

    | Retired source | Upgrade through | Without it |
    | --- | --- | --- |
    | Pre-June `tasks/runs.sqlite`, `flows/registry.sqlite`, `plugin-state/state.sqlite` | [`2026.9.5`](/install/updating#upgrading-very-old-versions) | Old records are not imported. |
    | Session rows needing the `room` → `groupChannel` conversion | `2026.9.5` | Doctor refuses the rows. |
    | JSON files under `delivery-queue/` and `session-delivery-queue/` (last written before July 1, 2026) | `2026.9.7` | Doctor and startup stop. Include queue-owned media in the backup. |

    The JSON plugin index at `plugins/installs.json` is also retired. Doctor archives it and reports the path; reinstall a missing plugin using its archived package spec.

    **Session repairs**

    - Rows with legacy `provider` and `lastProvider` aliases are refused with a migration-required error until `openclaw doctor --fix` backs up the database and rewrites them.
    - ISO-8601 `endedAt` strings with an explicit UTC or numeric offset become epoch milliseconds after a database backup. Invalid dates, timestamps without a timezone, and values needing sub-millisecond precision are left for offline repair.
    - Relative `session.store` paths resolve against the active state directory. Older versions used the Gateway's working directory, which could create a second store under `~/agents/` in a systemd installation. Doctor backs up the stores and copies sessions and history into the state-relative store. The original database and its backup remain available.
    - Conflicting conversations with distinct session IDs are kept under recovered session keys. If the same session ID has conflicting history or membership, repair stops with a data-at-risk message and keeps both originals and backups. Resolve any named pending work before retrying. If an old store was not included in an update rehearsal, run standalone `openclaw doctor --fix` before updating.
    - Historical inline assistant directives (reply, audio, TTS, reaction markers) in transcripts are normalized, including by plain `openclaw doctor --non-interactive`.
    - Assistant transcript rows whose provider was stored as `***` before 2026.10.12 are restored when the session recorded exactly one provider for that model. Restored rows are recorded in migration metadata (`historical-transcript-masked-provider-restored-v1`). Other rows stay `***` and Doctor reports their count.
    - Matrix DM thread session keys lowercased by older releases are restored so replies continue in that thread.
    - Stored worker session placements with the retired worker-turn execution mode move to Gateway-owned turns (`remote-exec`). A placement with a turn in progress moves on a later run.
    - An explicit user-selected model and runtime is kept when the installed, enabled runtime supports that model. Doctor removes a runtime selection whose plugin is unavailable or that is invalid.
    - Missing historical session titles are filled from the first user request. Explicit names are kept; running, incognito, and native sub-agent sessions are skipped.
    - Historical wake-generated display names are removed when the first transcript input corroborates the same wake and no explicit naming field overrides them. Unrelated names and names without that transcript evidence are unchanged.
    - Surrounding whitespace is removed from historical task run IDs and child session keys. If distinct IDs would collide, Doctor changes nothing and reports the conflict.
    - Missing workspace metadata on managed-worktree sessions is restored.

    **Unreadable or missing session sources**

    An unreadable legacy session index and its transcripts stay in place, and startup refuses readiness with the Doctor command for the active profile. Stop the Gateway, back up its state, repair the named source, and run `openclaw doctor --fix` before restarting. The [targeted migration sequence](/cli/doctor#session-sqlite-migration) provides inspection and validation evidence. A missing transcript is only a warning when the available history and metadata were imported. Later runs never replay imported sources over current edits or deletions; a transcript that reappears is preserved and reported as a source conflict.

    **Sessions owned by a removed `main` agent**

    When an explicit roster no longer contains `main`, `openclaw doctor --fix` migrates durable `agent:main:*` rows only if the new owner is unambiguous: the sole roster member or `agents.defaults.sessionStore.agentId`. It keeps the winning primary-session claim and renames each losing claim to `agent:<owner>:legacy-main-conflict-<n>` with its transcript intact. Stores of retired agents stay untouched, with a warning naming each path.

    **Plugin and channel migrations**

    - If a plugin's migration contract cannot load, Doctor names the plugin and error, leaves its data in place, and continues unrelated repairs. Once it loads, run `openclaw update repair` or `openclaw doctor --fix`. `openclaw update status` and Doctor list deferred plugin repairs.
    - Legacy session files an unavailable plugin still needs are kept after the core import.
    - A failed channel migration plan does not stop unrelated ones. Advisory warnings let the Gateway start degraded; `openclaw status` and `openclaw doctor` show them. Run `openclaw doctor --fix`, then restart the Gateway. State that is unsafe to read still refuses startup.
    - If plugin cleanup reports retained resources, the repair fails. Resolve that process's cleanup failure before restarting the Gateway.

    **Databases and ownership**

    - If an agent schema upgrade is interrupted after the database commits, rerun `openclaw doctor --fix` with a compatible build.
    - If an agent database belongs to a different agent, Doctor sets aside a misplaced copy only when it is byte-identical, using a `.corrupt-<timestamp>` filename, and the agent starts with a fresh database. Divergent copies stay in place. A secondary agent with a mismatch is unavailable while healthy agents run, and `openclaw agents list`, status, and Doctor report it; a mismatch on the default or system agent, or the shared state database, blocks startup. Doctor prints the quarantine command. Inspect the data, stop OpenClaw, repair or quarantine the copy, then restart the Gateway.
    - Standalone `openclaw doctor --fix` removes invalid database registrations derived from the `(multiple)` session-store marker, deleting only verified empty files. On Windows it also merges registrations that use both ordinary and extended-length (`\\?\` or `\\?\UNC\`) paths. Doctor skips both during an update; rerun it afterwards.
    - Stop other OpenClaw writers before retrying a media persistence repair that lost maintenance ownership.

    **Recovery copies**

    Existing `.migrated` JSON files and `.media.migrated` directories are recovery artifacts, not pending messages, and are never removed automatically. Review recipients, text, and attachments before sending a new message; do not rename archived files back into a queue. A rewritten or truncated legacy audit raw archive is quarantined beside itself without stopping repair. See [legacy audit recovery](/cli/update/repair-and-recovery#skipped-legacy-audit-recovery).

    <a id="legacy-agent-directory" />

    **Legacy agent directory**

    Standalone SDK installations from 2026.9.x keep using a nonempty `~/.openclaw/agent/` until Doctor records a completed migration in `.legacy-agent-dir-migration.json` at the destination. This applies only to the default profile with the OS-home `~/.openclaw` state directory, or when that path is explicitly configured. A different profile, `OPENCLAW_STATE_DIR`, or `OPENCLAW_HOME` does not inherit that data.

    - `OPENCLAW_AGENT_DIR` always wins. Doctor never drains the selected directory and merges other legacy sources into it.
    - If the config is missing, unreadable, or invalid, the SDK warns once and uses the default directory decision.
    - Doctor merges recursively. Differing files keep the destination version and preserve the legacy copy under `agent.legacy-<timestamp>-<id>` in the state directory. Doctor hints at quarantines older than 30 days but never deletes them; inspect them before removing.
    - A source containing SQLite, or owned by a different agent, stays in place. Doctor reports `outcome=deferred` with reason `sqlite-family` or `owner-mismatch`. Keep using the existing store; relocation requires a later release. Missing non-database files are still copied, and differing files keep both originals.
    - Without an agent owner or a selected install directory, search tools use system binaries on `PATH`. Downloading managed binaries requires an owner or `OPENCLAW_AGENT_DIR`.

  </Accordion>
  <Accordion title="3a. Legacy plugin manifest migrations">
    Doctor scans installed plugin manifests for deprecated top-level capability keys (`speechProviders`, `realtimeTranscriptionProviders`, `realtimeVoiceProviders`, `mediaUnderstandingProviders`, `imageGenerationProviders`, `videoGenerationProviders`, `webFetchProviders`, `webSearchProviders`) and offers to move them into the `contracts` object in place.
  </Accordion>
  <Accordion title="3b. Legacy cron store migrations">
    Doctor repairs supported historical shapes in SQLite cron rows and imports supported `jobs-quarantine.json` sidecars. Retired `jobs.json`, `jobs-state.json`, and `runs/*.jsonl` files require an intermediate upgrade through `2026.9.7`; Doctor preserves them and stops before cron repair. See the [retention policy](/gateway/doctor/config-migrations#retention-policy).

    Current cron cleanups include:

    - `jobId` → `id`
    - `schedule.cron` → `schedule.expr`
    - top-level payload fields (`message`, `model`, `thinking`, ...) → `payload`
    - top-level delivery fields (`deliver`, `channel`, `to`, `provider`, ...) → `delivery`
    - payload `provider` delivery aliases → explicit `delivery.channel`
    - legacy `notify: true` webhook fallback jobs → explicit webhook delivery from the retired raw `cron.webhook` value when valid; announce jobs keep their chat delivery and get `delivery.completionDestination`. Doctor then removes the old config key. Without a usable legacy webhook, it removes the inert `notify` marker and keeps existing delivery.
    - missing interval anchors

    An ownerless job whose config still has a legacy default marker waits for repair: it does not run, consume its due occurrence, or disable a one-shot. Manual runs, updates, and removal require `openclaw doctor --fix`. Doctor assigns the historical owner, or the first agent in a legacy `agents.list` without a default marker. Explicitly owned jobs continue normally.

    The Gateway quarantines malformed cron rows at load time so valid jobs keep running. Doctor reports those records.

    On Linux, Doctor warns when the user's crontab still invokes legacy `~/.openclaw/bin/ensure-whatsapp.sh`, which is unmaintained and can write false `Gateway inactive` messages to `~/.openclaw/logs/whatsapp-health.log`. Remove the entry with `crontab -e`; use `openclaw channels status --probe`, `openclaw doctor`, and `openclaw gateway status` instead.

  </Accordion>
  <Accordion title="3c. Session lock cleanup">
    Doctor scans agent session directories for legacy write-lock files and reports each lock's path, PID, whether the PID is alive, age, and whether it is stale (dead PID, malformed owner metadata, older than 30 minutes, or a live PID proven to belong to a non-OpenClaw process). `--fix` / `--repair` removes locks with dead, orphaned, recycled, malformed-old, or non-OpenClaw owners. Old locks owned by a live OpenClaw process are reported but kept.
  </Accordion>
  <Accordion title="3d. Session transcript branch repair">
    `--fix` / `--repair` repairs duplicated branches created by the 2026.4.24 prompt transcript rewrite bug in legacy JSONL files while importing them into SQLite. It also drops redundant session headers that differ only in `timestamp`; headers with conflicting identity or metadata are kept. The raw JSONL file stays unchanged and is archived after import.
  </Accordion>
  <Accordion title="4. State integrity checks (session persistence, routing, and safety)">
    If the state directory vanishes, you lose sessions, credentials, logs, and config unless you have backups elsewhere. Doctor checks only the active state directory selected by the profile or `OPENCLAW_STATE_DIR`; separate profiles keep separate histories.

    - **State dir missing**: warns about state loss and prompts to recreate the directory. It cannot recover missing data.
    - **State dir permissions**: verifies writability and offers to repair permissions (with a `chown` hint on owner/group mismatch). A writable state root owned by another user, such as a Kubernetes `fsGroup` volume with mode `2775`, is kept and reported as a warning. Config and backup files still require mode `600`.
    - **macOS cloud-synced state dir**: warns when state resolves under iCloud Drive (`~/Library/Mobile Documents/com~apple~CloudDocs/...`) or `~/Library/CloudStorage/...`, which can cause slower I/O and lock/sync races.
    - **Windows cloud-synced state dir**: warns when state resolves under a OneDrive sync root (from `OneDrive`, `OneDriveConsumer`, or `OneDriveCommercial`). To relocate, stop the Gateway, move the whole state directory, set `OPENCLAW_STATE_DIR` for the Gateway service (not just one shell), restart, and rerun Doctor.
    - **Linux SD or eMMC state dir**: warns when state resolves to an `mmcblk*` mount source, which can be slower and wear faster.
    - **Linux volatile state dir**: warns when state resolves to `tmpfs` or `ramfs`, because all state disappears on reboot. Docker `overlay` mounts are not flagged.
    - **Session directory permissions**: checks existing session and store directories for writability.
    - **Legacy OAuth directory**: warns when missing, including one selected by `OPENCLAW_OAUTH_DIR`; `--fix` can create it.
    - **Legacy transcript mismatch**: warns when recent legacy session entries have missing transcript files.
    - **Legacy main session "1-line JSONL"**: flags an unimported main transcript with only one line (history was not accumulating).
    - **Profile workspace**: a named profile may migrate only `~/.openclaw/workspace-<active-profile>` into its own workspace.
    - **macOS launch agent**: warns when the active state directory's `disable-launchagent` marker disables it.
    - **Remote mode reminder**: if `gateway.mode=remote`, run Doctor on the remote host, where the state lives.
    - **Config file permissions**: warns if the active config file is group/world readable and offers to tighten it to `600`.

  </Accordion>
  <Accordion title="5. Model auth health (OAuth expiry)">
    Automatically renewable OAuth stays healthy when its access token expires. If the provider supplies a refresh-grant expiry, Doctor warns within 24 hours and reports the account as expired when the grant ends. Sign in again by the displayed date.

    OAuth without automatic refresh and static tokens warn or expire based on their access-token expiry. Doctor can refresh credentials when safe, prompting only in an interactive TTY; `--non-interactive` skips refresh attempts. For a stale Anthropic OAuth/token profile it suggests an Anthropic API key or the setup-token path.

    When a refresh fails permanently (for example `refresh_token_reused`, `invalid_grant`, or a provider telling you to sign in again), Doctor reports `refresh_failed` and prints the exact `openclaw models auth login --provider ...` command to run. It also reports profiles that are unusable due to short cooldowns (rate limits/timeouts/auth failures) or longer disables (billing/credit failures).

    **Legacy catalogs and credentials**

    - `openclaw doctor --fix` imports legacy generated provider catalogs (`plugins/*/catalog.json`) into agent SQLite, removes generated model rows whose transport API cannot be derived, and completes missing numeric cost rates with zero. Null or non-numeric costs need correction at the provider source and a catalog refresh.
    - When a provider already has an API-key or token SecretRef in its effective auth store, Doctor does not import plaintext keys from its generated catalogs. Explicit literal keys in `models.providers` still migrate.
    - `--fix` removes a provider from an agent's root `models.json` only when it is an exact copy of a plugin's generated catalog block, config does not declare the id, and it carries no credentials or overrides. These stale copies could show unpriced models as free. The previous file is saved as `models.json.bak-<timestamp>`; the repaired file drops comments.
    - OAuth credential sidecar imports are retired. If a legacy `auth-profiles.json` still references a sidecar, Doctor refuses the migration: upgrade through `2026.9.7` and run `openclaw doctor --fix` from an interactive terminal on the original host before retrying. See [retention policy](/gateway/doctor/config-migrations#retention-policy).
    - If a legacy auth file cannot be read or parsed, Doctor skips that agent's stale OAuth cleanup and warns with the path; inspect or restore it before retrying.
    - Legacy auth-profile JSON, retired `identity/*device-auth.json` files, and `logs/config-health.json` must contain valid UTF-8. Doctor refuses malformed bytes and reports the path. Keep the original and restore valid JSON from a verified backup; do not use a lossy conversion.

  </Accordion>
  <Accordion title="6. Hooks model validation">
    If `hooks.gmail.model` is set, Doctor validates it against the catalog and allowlist and warns when it will not resolve or is disallowed.
  </Accordion>
  <Accordion title="7. Sandbox image repair">
    When sandboxing is enabled, Doctor warns when a selected container image is missing, including after an update changes the default image. This does not block updates, but sandboxed turns still require the image. `openclaw doctor --fix` can build the default Docker image; updater-driven non-interactive Doctor only reports the command. Doctor does not switch to an older image with different contents. See [Images and setup](/gateway/sandboxing/images-and-setup).
  </Accordion>
  <Accordion title="7b. Plugin install cleanup">
    **Install trust.** `--fix` backfills source authority on legacy official ClawHub install records only when the original spec and every recorded package identity agree with the official catalog. Otherwise, reinstall the plugin to obtain trust for restricted runtime capabilities. See [Plugin runtime trust refused](/tools/plugin#plugin-runtime-trust-refused).

    **State directory mismatch.** When a local Gateway is unreachable, Doctor compares the CLI state directory with the installed service's environment and prints both when they differ, or reports that the service paths could not be verified. Inspect them with `openclaw gateway status --deep`, and run Doctor with the Gateway's `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH`. If an unreadable service definition blocks installation or self-update, follow [native service recovery](/cli/gateway#recover-an-unreadable-native-service-definition), preserving service-only environment values first.

    **Cleanup.** Doctor keeps shared plugin runtime caches, because another installation or profile can depend on them. `--fix` / `--repair`:

    - removes global plugin-runtime symlinks whose targets no longer exist
    - removes orphaned or recovered managed npm copies of bundled `@openclaw/*` plugins that can shadow the bundled manifest
    - relinks the host `openclaw` package into managed npm plugins that declare `peerDependencies.openclaw`, so `openclaw/plugin-sdk/*` imports resolve
    - retires stale managed npm generations for pruning after Gateway shutdown

    The `core/doctor/legacy-plugin-dependencies` lint selector shipped in v2026.8.1 is deprecated and only informational. Use `--severity-min info` to display its notice.

    **Reinstall.** Doctor can reinstall missing downloadable plugins that config references (material `plugins.entries`, configured channel/provider/search settings, configured agent runtimes). It avoids this while an update is swapping the core package; run `openclaw doctor --fix` again afterwards if a plugin still needs recovery. Gateway startup and config reload never repair packages. For an incomplete recorded install, the hint preserves the recorded selector, for example `openclaw plugins install clawhub:demo@1.2.3 --force`.

    Doctor also refreshes stale official runtime plugins bound to the current OpenClaw release; an exact npm pin becomes the exact replacement version. Capability consent still applies.

  </Accordion>
</AccordionGroup>
