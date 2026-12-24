---
summary: "Disk layout, cron store, session, model auth, sandbox, and plugin install repairs (checks 3-7b)"
title: "State, session, and plugin repairs"
read_when:
  - Doctor reports a state migration, session lock, or plugin install problem
---

These checks cover old state files, session problems, model logins, sandbox images, and plugin installs.

If a database migration stops, stop the Gateway and keep the database together with its `-wal` and `-shm` files. Fix the cause that Doctor names, then rerun `openclaw doctor --fix`. It is safe to rerun an interrupted repair.

## Legacy data and PostgreSQL

Run `openclaw doctor --fix` before you move SQLite stores to PostgreSQL. The move is refused while migrations are pending. See [PostgreSQL operator guide](/gateway/postgresql#prepare-and-port-to-postgresql).

## Checks 3-7b

<AccordionGroup>
  <Accordion title="3. Legacy state migrations (disk layout)">
    Doctor imports state written by releases from July 1, 2026 or later. `openclaw update` and the official container image run this for you. If you replace the binary yourself, stop the Gateway and run Doctor before you restart. The Gateway does not import old files on its own.

    **Layouts Doctor migrates**

    - Session rows and transcripts: legacy `sessions.json` and JSONL history, from per-agent `sessions/` directories or explicitly configured stores, into `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. Doctor does not find the older `~/.openclaw/sessions/` directory. Set it as a session-store path first.
    - Agent dir: from `~/.openclaw/agent/` to `~/.openclaw/agents/<agentId>/agent/`. See [Legacy agent directory](#legacy-agent-directory).
    - WhatsApp auth state (Baileys): from `~/.openclaw/credentials/*.json` (except `oauth.json`) to `~/.openclaw/credentials/whatsapp/<accountId>/...` (default account id: `default`).
    - Signed device identities: from `~/.openclaw/identity/device.json`, `node-device.json`, and `share-device.json` to `client/credentials.sqlite`. Keys are kept. The Gateway and node hosts do not start until the identity is imported.
    - Skill Workshop proposals: from `<state-dir>/skill-workshop/proposals/` to `<agentDir>/workshop-skills/.drafts/<proposal-id>/`. Review them with `/learn drafts`.

    **Formats that need an intermediate upgrade**

    Doctor leaves these files untouched. Back up the full state directory, install the named release, run its `openclaw doctor --fix`, then upgrade again.

    | Retired source | Upgrade through | Without it |
    | --- | --- | --- |
    | Pre-June `tasks/runs.sqlite`, `flows/registry.sqlite`, `plugin-state/state.sqlite` | [`2026.9.5`](/install/updating#upgrading-very-old-versions) | Old records are not imported. |
    | Session rows needing the `room` → `groupChannel` conversion | `2026.9.5` | Doctor refuses the rows. |

    Doctor archives old JSON files under `delivery-queue/` and `session-delivery-queue/` without sending them, because they may already have been sent. Resend a message yourself if it is still needed.

    The JSON plugin index at `plugins/installs.json` is also retired. Doctor archives it and reports the path; reinstall a missing plugin using its archived package spec.

    **Session repairs**

    Doctor backs up the database, then repairs old session records, titles, and thread keys. You need to act in these cases:

    - **Data at risk**: the same session has conflicting history in two stores. Doctor keeps both originals and backups. Resolve the pending work it names, then retry.
    - **Second store under `~/agents/`**: older systemd installs could create one from a relative `session.store` path. Doctor copies its sessions into the state directory and keeps the original.
    - **Invalid `endedAt` dates**: Doctor leaves them for you to correct.
    - **Provider shown as `***`** in old transcripts: Doctor restores it when the session used only one provider for that model, and counts the rest.
    - **A model runtime that is no longer installed**: Doctor removes that choice from the session.

    **Unreadable or missing session sources**

    An unreadable session index stays in place, and the Gateway does not start. Stop the Gateway, back up its state, repair the file that Doctor names, and run `openclaw doctor --fix`. See the [targeted migration sequence](/cli/doctor#session-sqlite-migration). A missing transcript is only a warning. Rerunning Doctor does not overwrite newer edits or bring back deleted sessions.

    **Sessions owned by a removed `main` agent**

    If you removed the `main` agent, `openclaw doctor --fix` moves its sessions to the new owner: your only agent, or the one in `agents.defaults.sessionStore.agentId`. If two sessions conflict, the extra one is renamed `agent:<owner>:legacy-main-conflict-<n>` with its transcript intact. Session stores of other removed agents stay untouched.

    If an agent has a session database in a directory with a former agent name, Doctor updates outdated session entries in that database and leaves its sessions there. Doctor also replaces model names that are no longer valid there, and updates links to current sessions whose reserved incognito key it renames. Other session repairs skip it, and its sessions are not listed with the current ones. Keep the directory. While it holds `agent:main:*` sessions, you cannot create a new agent called `main`. If that database also has outdated session keys and uses a model provider that has a new name, Doctor keeps the old provider name everywhere and tells you how to finish the change. If a session row there is invalid, Doctor stops before the provider change and names the database and the row: restore the database from a verified backup, or back up the directory and move it out of the state directory. If a current session has the same reserved incognito key as a session in that database, Doctor keeps the key, and you cannot open the current session until you move the directory out of the state directory and run `openclaw doctor --fix` again. Doctor then renames the current session's key, but not saved subagent and watch references to the moved database. If it has reserved incognito session keys, moving to PostgreSQL stops and names the database.

    **Plugin and channel migrations**

    - If a plugin cannot load, Doctor names it, keeps its data, and continues. Repair the plugin, then run `openclaw update repair` or `openclaw doctor --fix`. `openclaw update status` lists the plugins that still wait.
    - If a channel migration fails, the Gateway can start with a warning. Run `openclaw doctor --fix`, then restart the Gateway.

    **Databases and ownership**

    - If a database belongs to a different agent, that agent is unavailable while the others run. On the default agent, the system agent, or the shared state database, the Gateway does not start. Inspect the data, stop OpenClaw, run the quarantine command that Doctor prints, then restart the Gateway. Doctor sets the file aside itself only when it is an exact copy.
    - After an update, rerun `openclaw doctor --fix` by itself. It cleans up invalid and duplicate database registrations that Doctor skips during an update.

    **Recovery copies**

    `.migrated` files and `.media.migrated` directories are backups, not pending messages. Doctor never removes them. Do not rename them back into a queue, because the messages may already have been sent. See [legacy audit recovery](/cli/update/repair-and-recovery#skipped-legacy-audit-recovery) for a quarantined audit archive.

    <a id="legacy-agent-directory" />

    **Legacy agent directory**

    Doctor merges `~/.openclaw/agent/` into the default agent's directory. This applies only to the default profile in `~/.openclaw`, or when you configure that path.

    - `OPENCLAW_AGENT_DIR` always wins.
    - When a file differs, the destination version stays and the old copy goes to `agent.legacy-<timestamp>-<id>` in the state directory. Doctor never deletes these copies. Inspect them before you do.
    - `outcome=deferred` with `sqlite-family` or `owner-mismatch` means the directory holds a database or belongs to another agent. It stays in place and keeps working.

  </Accordion>
  <Accordion title="3a. Legacy plugin manifest migrations">
    Doctor scans installed plugin manifests for deprecated top-level capability keys (`speechProviders`, `realtimeTranscriptionProviders`, `realtimeVoiceProviders`, `mediaUnderstandingProviders`, `imageGenerationProviders`, `videoGenerationProviders`, `webFetchProviders`, `webSearchProviders`) and offers to move them into the `contracts` object in place.
  </Accordion>
  <Accordion title="3b. Legacy cron store migrations">
    Doctor updates old field names in stored cron jobs, such as `jobId`, `schedule.cron`, and top-level `message`, `model`, `deliver`, `channel`, and `to`. It also imports `jobs-quarantine.json`.

    - `openclaw doctor --fix` imports old `jobs.json` and `jobs-state.json` files and archives `runs/*.jsonl` history.
    - Jobs with `notify: true` get webhook delivery from the old `cron.webhook` value. Without a valid webhook, they keep their current delivery.
    - A job without an owner does not run until you run `openclaw doctor --fix`, which assigns the old default agent.
    - The Gateway skips malformed jobs and runs the valid ones. Doctor lists the malformed ones.

    On Linux, Doctor warns when the user's crontab still invokes legacy `~/.openclaw/bin/ensure-whatsapp.sh`, which can log false `Gateway inactive` messages. Remove the entry with `crontab -e`; use `openclaw channels status --probe`, `openclaw doctor`, and `openclaw gateway status` instead.

  </Accordion>
  <Accordion title="3c. Session lock cleanup">
    Doctor lists old session lock files with their path, PID, and age. `--fix` removes a lock when its process is gone or is not OpenClaw. It keeps a lock that a live OpenClaw process holds.
  </Accordion>
  <Accordion title="3d. Session transcript branch repair">
    OpenClaw 2026.4.24 could duplicate branches in transcripts. `--fix` repairs them while it imports the old JSONL files, and archives the originals.
  </Accordion>
  <Accordion title="4. State integrity checks (session persistence, routing, and safety)">
    The state directory holds your sessions, credentials, logs, and config. Back it up. Doctor checks only the state directory of the active profile or `OPENCLAW_STATE_DIR`.

    - **State dir missing**: warns about state loss and prompts to recreate the directory. It cannot recover missing data.
    - **State dir permissions**: verifies writability and offers to repair permissions. A writable directory owned by another user, such as a Kubernetes `fsGroup` volume, is only a warning. Config and backup files need mode `600`.
    - **macOS cloud-synced state dir**: warns when state resolves under iCloud Drive (`~/Library/Mobile Documents/com~apple~CloudDocs/...`) or `~/Library/CloudStorage/...`, which can be slow and cause sync conflicts.
    - **Windows cloud-synced state dir**: warns when state resolves under a OneDrive sync root (from `OneDrive`, `OneDriveConsumer`, or `OneDriveCommercial`). To relocate, stop the Gateway, move the whole state directory, set `OPENCLAW_STATE_DIR` for the Gateway service (not just one shell), restart, and rerun Doctor.
    - **Linux SD or eMMC state dir**: warns when state resolves to an `mmcblk*` mount source, which can be slower and wear faster.
    - **Linux volatile state dir**: warns when state resolves to `tmpfs` or `ramfs`, because all state disappears on reboot.
    - **Session directory permissions**: checks that session directories are writable.
    - **Legacy OAuth directory**: warns when missing, including one selected by `OPENCLAW_OAUTH_DIR`; `--fix` can create it.
    - **Missing transcripts**: warns when old sessions have no transcript, or when the main transcript has only one line.
    - **macOS launch agent**: warns when a `disable-launchagent` marker turns it off.
    - **Remote mode reminder**: if `gateway.mode=remote`, run Doctor on the remote host, where the state lives.
    - **Config file permissions**: warns if the active config file is group/world readable and offers to tighten it to `600`.

  </Accordion>
  <Accordion title="5. Model auth health (OAuth expiry)">
    Doctor warns when a login that cannot renew itself is about to expire, or within 24 hours of a renewable login ending. Sign in again by the date shown. In an interactive terminal, Doctor can offer to refresh a login. For an expired Anthropic login, it suggests an API key or setup token.

    When a refresh fails permanently (for example `refresh_token_reused`, `invalid_grant`, or a provider telling you to sign in again), Doctor reports `refresh_failed` and prints the exact `openclaw models auth login --provider ...` command to run. It also reports logins in cooldown after rate limits or failures, and logins disabled for billing.

    **Legacy catalogs and credentials**

    - `--fix` imports old generated provider catalogs into the database. Correct a null or non-numeric cost at the provider and refresh the catalog.
    - `--fix` removes outdated copies of a plugin's catalog from `models.json`. These could show paid models as free. The previous file is saved as `models.json.bak-<timestamp>`.
    - If an old `auth-profiles.json` references a separate OAuth credential file, Doctor imports it. If it cannot decrypt the file, sign in again with `openclaw models auth login --provider openai`.
    - If an auth file cannot be read or is not valid UTF-8, Doctor names it and leaves it alone. Restore valid JSON from a backup, then retry.

  </Accordion>
  <Accordion title="6. Hooks model validation">
    If `hooks.gmail.model` is set, Doctor validates it against the catalog and allowlist and warns when it will not resolve or is disallowed.
  </Accordion>
  <Accordion title="7. Sandbox image repair">
    When sandboxing is enabled, Doctor warns when a selected container image is missing. Sandboxed turns need it. `openclaw doctor --fix` can build the default Docker image. During an update, Doctor only prints the command. See [Images and setup](/gateway/sandboxing/images-and-setup).
  </Accordion>
  <Accordion title="7b. Plugin install cleanup">
    **Install trust.** Doctor can restore trust for an official ClawHub plugin when its install record matches the catalog. Otherwise, reinstall the plugin. See [Plugin runtime trust refused](/tools/plugin#plugin-runtime-trust-refused).

    **State directory mismatch.** When a local Gateway is unreachable, Doctor compares your state directory with the one the service uses and prints both if they differ. Run Doctor with the `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` of the Gateway. If the service definition cannot be read, follow [native service recovery](/cli/gateway#recover-an-unreadable-native-service-definition).

    **Cleanup.** `--fix` removes broken plugin links and old npm copies that hide a bundled plugin, and repairs the link that npm plugins use to find OpenClaw.

    **Reinstall.** Doctor can reinstall downloadable plugins that your config uses, and update official plugins that must match your OpenClaw version. The Gateway never installs plugins at startup. If a plugin still needs repair after an update, run `openclaw doctor --fix` again, or use the command it prints, for example `openclaw plugins install clawhub:demo@1.2.3 --force`.

  </Accordion>
</AccordionGroup>

## Related

- [Doctor](/gateway/doctor)
- [Config and migration repairs](/gateway/doctor/config-migrations)
- [Session SQLite migration](/cli/doctor#session-sqlite-migration)
