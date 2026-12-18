---
summary: "The remaining doctor checks and repairs, from Nix mode to plugins, sandbox, and channels"
title: "Other checks and repairs"
read_when:
  - You want to know whether doctor covers a specific check or repair
  - Doctor reported a check you do not recognise
---

These are the remaining checks and repairs `openclaw doctor` performs, beyond the
postures and maintenance modes documented on the other pages.

<a id="notes" />

## Modes and prompting

- In Nix mode (`OPENCLAW_NIX_MODE=1`), read-only doctor checks still work, but `doctor --fix`, `doctor --repair`, `doctor --yes`, and `doctor --generate-gateway-token` are disabled because `openclaw.json` is immutable. Edit the Nix source for this install instead; for nix-openclaw, use the agent-first [Quick Start](https://github.com/openclaw/nix-openclaw#quick-start).
- Interactive prompts (keychain/OAuth fixes, etc.) only run when stdin is a TTY and `--non-interactive` is **not** set. Headless runs (cron, Telegram, no terminal) skip prompts.
- Standalone non-interactive mode skips prompts, not provider-catalog or runtime-tool validation. Update-time optional checks can be [deferred with warnings](/cli/doctor/running#postures). See [Development debugging](</help/debugging#dev-profile-%2B-dev-gateway-(--dev)>) for built-checkout runs.
- `--lint` is stricter than `--non-interactive`: always read-only, never prompts, never applies safe migrations. Use `doctor --fix` or `doctor --repair` when you want doctor to make changes.
- Doctor does not execute `exec` SecretRefs while checking secrets by default. Use `--allow-exec` (with or without `--lint`) only when you intentionally want doctor to run those configured secret resolvers.
- An explicitly empty agent roster produces no workspace suggestions. Config validation still reports that at least one configured agent is required.

## Choosing which findings to address

The final Doctor summary separates current problems from optional improvements.
The category describes what needs attention; the diagnostic severity remains
available to lint and automation.

| Finding                                                    | Priority and next step                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gateway mode or authentication is incomplete               | **Fix now.** Set the mode and credentials described in [Gateway configuration](/gateway/configuration), then rerun Doctor.                                                                                                                                                                                               |
| A workspace alias points to a different folder             | **Fix now.** Restore the original link, or run `openclaw doctor --fix` and confirm only if the same workspace moved. Do not transfer records between unrelated workspaces.                                                                                                                                               |
| Device auth or an existing pairing record is inconsistent  | **Fix now.** Inspect `openclaw devices list`, reconnect the device to request its intended access, and approve the exact request only after reviewing it. See [Devices](/cli/devices).                                                                                                                                   |
| A new device or access upgrade is awaiting approval        | **Recommended improvement.** Approve it if you want to grant the requested access; reject an unrecognized request. A pending request alone does not mean existing Gateway access is broken.                                                                                                                              |
| A managed project clone has shallow history                | **Recommended improvement.** Run `openclaw doctor --fix` to fetch full history (keeping `blob:none`) from the recorded repository URL. Busy clones are skipped. Private repositories that need authentication require an approved operator repair; Git cannot prompt. A missing or unreadable clone needs attention now. |
| Bootstrap files exceed the context budget                  | **Recommended improvement.** Shorten them to include more of their instructions in each turn, or adjust the supported agent budgets. See [Agent workspace](/concepts/agent-workspace). The Gateway can keep running with the configured truncation.                                                                      |
| Old plugin installation generations remain                 | **Recommended improvement.** Run `openclaw doctor --fix` to retire unused generations for safe pruning after restart. The current plugin installation remains authoritative.                                                                                                                                             |
| WhatsApp pressure and local terminal clients were observed | **Recommended improvement.** Export [Gateway diagnostics](/gateway/diagnostics) before choosing an action. This observation does not prove those clients caused the pressure.                                                                                                                                            |
| A Gmail hook model cannot be resolved                      | **Fix now.** Run `openclaw models list`, choose a configured provider/model for `hooks.gmail.model`, or remove the override to use the agent default. Check [Gmail automation](/automation/cron-jobs/gmail).                                                                                                             |

A skipped or failed repair keeps its next step visible. Recommended improvements
do not require stopping a healthy Gateway.

## Gmail watcher dependency

For configured Gmail hooks, `core/doctor/gmail-gog` checks whether the selected Gog executable supports child-only token environment sources, and reports an older build, an inconclusive check, or a missing executable. Older Gog keeps working with a warning, but its token arguments stay visible to other local users with process access.

Explicit `openclaw doctor --repair` can upgrade an unpinned Homebrew Gog formula that owns the selected executable; custom wrappers and other installs need manual upgrades. Doctor run by `openclaw update` only reports. Restart the watcher or Gateway after upgrading; see [Gog compatibility and upgrades](/cli/webhooks#webhooks-gmail-run).

## Config writes and backups

Update-history inspection is best-effort: a failure prints a warning and other repairs continue.

If a snapshot worker cannot start, the error names the runtime and working directory; check executable permissions and directory access for the service user (for example after `sudo -u`). Disk-space or `XDG_CACHE_HOME` guidance applies only to snapshot storage failures.

After its checks, `doctor --fix` removes abandoned updater runtimes. A runtime is kept while the update that created it is still running, or while any process runs from it (by executable, arguments or working directory). Doctor names the holder PIDs; let their work finish, then rerun `openclaw doctor --fix`. A running Gateway does not hold an old runtime unless it runs from it.

- On npm global installs, Doctor reports retained `.openclaw.package-backup-*.databases` (and `.openclaw-package-backup-*.databases`) directories beside the package, with their size (a lower bound if the scan is incomplete) and a quoted removal command for each. If inspection fails before finding any, list the npm global root manually, including hidden entries. This is warning-only, even with `--fix`: confirm no update or recovery needs them before removing them. Updater-driven Doctor skips this check; run standalone Doctor after the update.
- Any config write (including a `--fix` repair) rotates a backup to `~/.openclaw/openclaw.json.bak` (with a numbered `.bak.1`..`.bak.4` ring). `--fix` also drops unknown config keys reported by schema validation, listing each removal, except while an update is in progress.
- If `openclaw.json` cannot be parsed and no last-known-good config can be recovered, `doctor --fix` leaves the file unchanged and exits with an error instead of writing a partial replacement. The error points to `openclaw config validate` for the exact parse position and explains how to edit or regenerate the config.

## Gateway and service repairs

Current startup, WAL, runtime, secret, plugin, channel, and service repair failures appear in **Fix now** with a status or repair command. Use the same installation, profile, account, and configuration when following that command. A completed installation replacement is **Historical recovery notices**: no action is needed when the current Gateway is healthy. Channel/exporter diagnostics that time out after a successful status reply appear in **Recommended improvements** with a retry command; they do not prove the Gateway is unhealthy. Healthy telemetry results and service repair previews still appear as progress.

“Gateway restarted and verified” means the Gateway is healthy, not that every repair succeeded. Check the remaining findings; permission errors identify the file or directory to fix.

An enabled install policy is informational. Static policy configuration errors or a failed-closed deep check appear in **Fix now**: correct `security.installPolicy.exec`, command permissions, and the reported command error, then run `openclaw doctor --deep`. Covered installs remain blocked until the policy works. A synthetic request that the policy deliberately blocks proves the command ran; it does not require repair. A policy warning appears in **Recommended improvements**: review and explicitly approve each real install only if intended. Doctor does not approve an install or bypass policy. See [install policy](/gateway/security/tool-permissions#plugins).

- Set `OPENCLAW_SERVICE_REPAIR_POLICY=external` when another supervisor owns the gateway lifecycle. Have that owner stop the Gateway, run Doctor as the state-owning account, then restart through the owner. Doctor skips native maintenance inspection and service mutations, including install/start/restart/bootstrap and legacy service cleanup; it keeps Gateway/state coordinators and agent-database lease checks, reports service health, and applies non-service repairs. See [Existing system LaunchDaemons](/gateway#existing-system-launchdaemons).
- Doctor and `gateway status --deep` distinguish an unavailable launchd domain, a missing systemd user bus, and native check access denial. See [Gateway and service recovery](/cli/doctor/recovery) for runtime-environment, `dbus-user-session`, and external-supervisor guidance.
- Doctor reports the managed Gateway's applied heap limit and the adaptive derivation used for the current host or container memory limit. Use `openclaw gateway status` for the same report outside a repair pass.
- Doctor and `openclaw gateway status` skip systemd content repair advice when the manager reports a masked or otherwise unloaded unit. Loaded-unit checks, readable-file fallback after a failed manager query, and unrelated backup or credential diagnostics remain active.
- On Linux, doctor ignores inactive extra gateway-like systemd units and does not rewrite command/entrypoint metadata while a systemd gateway service is active; explicit repair stops an eligible service before reconciling installation drift. Use `openclaw gateway install --force` to rewrite the managed base unit. If a systemd drop-in overrides `ExecStart=` or `WorkingDirectory=`, inspect it with `systemctl --user cat <unit>.service` and update or remove that drop-in yourself; reinstalling the base does not replace it. `Environment=` drop-ins remain supported.
- Doctor, `openclaw gateway status`, and gateway startup report when a version-managed service Node and the installed package live under different Node versions, and when that package path is gone while the service Node binary still exists. A running service is left unchanged. Doctor keeps a supported recorded Node and any explicit runtime pin, so `openclaw doctor --fix` reinstalls that same Node. Stop the service and run `openclaw gateway install --runtime-path <path> --force` to select the Node that owns the install. An `ExecStart` drop-in still has to be updated by hand.
- `doctor --fix --non-interactive` preserves the installed launcher and environment except for [eligible installation drift in a previously running service](/cli/doctor/recovery#gateway-service-recovery). Linux policy refresh is described in [Repair runs](/cli/doctor/running#repair-runs). Run `openclaw gateway install` for a missing service, or `openclaw gateway install --force` from the intended installation to replace its launcher and managed environment.

## Session state and cron

- When moving a session between stores, `doctor --fix` leaves both copies in place if it cannot read a saved input result it needs to compare. It repairs unrelated sessions before reporting that the repair is incomplete.

- `doctor --fix` removes obsolete usage-cost cache rows; current usage caches and session history are kept.
- State integrity checks detect orphan transcript files in the sessions directory. Archiving them as `.deleted.<timestamp>` requires interactive confirmation; `--fix`, `--yes`, and headless runs leave them in place.
- Doctor scans historical `~/.openclaw/cron/jobs.json` stores and previously configured legacy store locations for old cron job shapes, imports jobs and quarantine records into SQLite, and archives the migrated JSON files.
- Doctor reports cron jobs with an explicit `payload.model` override, including provider-namespace counts and mismatches against `agents.defaults.model`, so scheduled jobs that do not inherit the default model are visible during auth or billing investigations.
- Doctor reports cron jobs still marked in-flight (`state.runningAtMs`), which can make `openclaw cron list` show them as `running`. This check is read-only: if no Gateway is currently executing a marked job, the next cron service startup records the interrupted run and clears the marker.

## Tool and channel policy

- Doctor checks each agent's active tool schemas, policy and selected model. Failed plugin registrations produce findings without hiding healthy agents. If a model needs live provider discovery, Doctor reports that its schema check was deferred; normal authenticated use performs that discovery.
- Doctor reports legacy image-inspection policy entries named `image`. `openclaw doctor --fix` rewrites supported config allow/deny surfaces and persisted automation `toolsAllow` entries to `view_image`; old-only wildcard patterns such as `image*` are preserved and gain an explicit `view_image`, while patterns that already cover both names remain unchanged. Runtime exposes only the current name.
- For configs written before the `skill_library` split, Doctor reports tool policies that name `skill_workshop` but not `skill_library`. `openclaw doctor --fix` adds `skill_library` beside it once, including a matching `tools.gatewayPolicy` grant limited to the personal actions it already allowed, then records `meta.migrations.skillLibraryToolSplit`. See [Skill library tool split](/gateway/doctor/config-migrations#skill-library-tool-split).
- On Linux, doctor warns when the user's crontab still runs the unmaintained legacy `~/.openclaw/bin/ensure-whatsapp.sh`, which can misreport `Gateway inactive` when cron lacks the systemd user-bus environment.
- When WhatsApp is enabled, doctor can report Gateway pressure and detected local TUI clients. These observations do not identify the cause or connect a client to that Gateway. Inspect [Gateway diagnostics](/gateway/diagnostics) before deciding whether to close clients; Doctor does not stop them.
- When HTTP(S) proxy environment variables are present but `tools.web.fetch.useTrustedEnvProxy` is disabled, doctor explains that `web_fetch` still uses direct routing, runs a short direct TLS connectivity check, and names the explicit opt-in. It never enables proxy trust automatically.

## Models and auth

- Doctor resolves model aliases (including agent-specific ones) before checking model schemas, provider tool policies and cron model comparisons, so an alias and its target do not produce a false mismatch. Aliases are not changed.

- Doctor rewrites legacy `codex/*` and `openai-codex/*` model refs to current `openai/*` refs across primary models, fallbacks, model allowlists, image/video generation models, heartbeat/subagent/compaction overrides, hooks, channel model overrides, cron payloads, and stale session/transcript route pins. `--fix` also merges legacy `models.providers.codex` and `models.providers.openai-codex` config when safe, migrates legacy `openai-codex:*` auth profiles and `auth.order.openai-codex` entries to `openai:*`, moves Codex intent onto provider/model-scoped `agentRuntime.id: "codex"` entries, removes stale whole-agent/session runtime pins, and keeps repaired OpenAI agent refs on Codex auth routing instead of direct OpenAI API-key auth.
- Doctor also repairs retired model names in preferred media selections and converts CLI-encoded model references across fallback lists, model maps, media slots, and session provider/model pairs. Migrated agent selections keep per-model runtime choices; explicit current runtimes and session runtime overrides win. Current entries win collisions while missing nested settings are retained. These reference repairs preserve account pins, custom namespaced model IDs, and session bindings.
- Doctor reports an info finding when an active model reference names a known provider but is missing from that provider's local conversational catalog. Providers that contribute no conversational rows offline (for example OpenRouter, whose chat catalog is discovered at runtime) are skipped, because an unlisted id there is not evidence of a typo. Decision-only catalog rows do not make a provider's chat catalog available offline.
- `doctor --fix` moves the old Claude-only conversation ID into the provider-keyed session binding. Existing bindings win. Empty or ambiguous bindings stay with a reconciliation warning. Run this repair after upgrading before resuming sessions that only have the old field.
- `doctor --fix` migrates retired auth provider and profile identifiers in shared and agent SQLite stores and legacy JSON imports. It keeps credentials and account metadata, picks unused profile IDs on collision, and updates config references and rotation state together. A changed account is not adopted on retry. Explicit empty config orders stay empty. Unreadable stores and unresolved credential realms stay unchanged with diagnostics.
- Doctor reports nonempty `auth.order.<provider>` lists whose profiles are all gone while compatible stored credentials exist. `doctor --fix` deletes only those stale overrides, restoring automatic credential selection; explicit empty orders, partially live lists and orders without a compatible credential stay unchanged. If a store cannot be read or its owning agent does not match, Doctor warns and leaves the order. Restart a running Gateway before rechecking auth status if its config reload mode does not apply the write.
- When `doctor --fix` removes a stale agent-local OAuth copy so the agent inherits the shared account, the account keeps its place in the agent's auth order. Local cooldown and success state for the removed copy are cleared.

## Plugins and skills

- If a bundled plugin's saved install path is missing, Doctor shows the path. Run `openclaw plugins install --bundled <id>` to select the copy included with OpenClaw.
- Doctor migrates legacy plugin manifest capability keys only when the manifest is valid UTF-8. It leaves undecodable files unchanged and prints a warning naming the file; preserve the original bytes and convert a copy to UTF-8 before retrying. Other plugin manifests can still be repaired.
- `doctor --fix` reclaims abandoned legacy plugin captures and retained updater runtimes. A process that may use a runtime, including a runtime process whose working directory or package metadata cannot be read, keeps it, with one warning naming its PID and reason. If process enumeration is incomplete, cleanup is skipped with a warning.
- First-write native session catalog privacy preferences do not enable plugins or expand `plugins.allow`. Doctor warns when an enabled Codex entry contains only the catalog opt-out and matches the possible accidental enablement from OpenClaw 2026.9.3/9.4. This signature cannot distinguish the old automatic write from an intentional choice, so `--fix` preserves it. If you did not enable Codex, set `plugins.entries.codex.enabled` to `false` and remove `codex` from `plugins.allow` if present, preserving the other entries.
- Doctor removes dangling plugin-runtime symlinks (keeping shared caches other installs may use) and relinks the host `openclaw` package for managed npm plugins that declare it as a peer dependency. It also reinstalls missing downloadable plugins referenced by config (`plugins.entries`, configured channels, provider/search settings, agent runtimes), including official providers selected by their documented API-key environment variables. Unattended runs (`--non-interactive` or no terminal) without `--fix`, `--repair`, or `--yes` print the next command instead of downloading. During package updates, rerun `openclaw doctor --fix` afterward if a configured plugin still needs recovery. A failed download is reported and the plugin entry is kept.
- `doctor --fix` also updates drifted official npm plugins to the installed OpenClaw release, like `openclaw update`. Non-default tags and pins newer than the release's plugin cohort are kept. A plugin that cannot be fetched stays a warning; third-party plugins are unchanged. Follow the printed restart command when Doctor does not restart the Gateway (see [Gateway maintenance and restart policy](/cli/doctor/running#postures)).
- Doctor repairs stale plugin config by removing missing plugin ids from `plugins.allow`/`plugins.deny`/`plugins.entries`, plus matching dangling channel config, heartbeat targets, and channel model overrides, when plugin discovery is healthy.
- Doctor quarantines invalid plugin config by disabling the affected `plugins.entries.<id>` entry and removing its invalid `config` payload. Gateway startup already skips only that bad plugin so other plugins and channels keep running.
- Doctor removes the retired `plugins.entries.codex.config.codexDynamicToolsProfile`; the Codex app-server always keeps Codex-native workspace tools native.
- Doctor auto-migrates legacy flat Talk config (`talk.voiceId`, `talk.modelId`, and friends) into `talk.provider` + `talk.providers.<provider>`.
- Doctor includes a memory-search readiness check and can recommend `openclaw configure --section model` when embedding credentials are missing.
- Doctor reports when no channel command owner is configured. Local Control UI/WebChat clients with `operator.admin` already have owner authority; no external channel or `commands.ownerAllowFrom` entry is required. Run `openclaw dashboard` on the Gateway host and open its link to obtain or restore administrator access. For a connected browser with limited access, use **Settings > Profile > Your access > Request admin**, then approve the displayed device request on the Gateway host. See [Control UI pairing and access recovery](/web/control-ui/connect-and-pair). For external channels, the command owner is the human operator account allowed to run owner-only commands and approve dangerous actions. DM pairing alone only lets someone talk to the bot; if you approved a sender before first-owner bootstrap existed, set `commands.ownerAllowFrom` explicitly.
- Doctor reports an info note when Codex-mode agents are configured and personal Codex CLI assets exist in the operator's Codex home. Local Codex app-server launches use isolated per-agent homes; install the Codex plugin first if needed, then use `openclaw migrate plan codex` to inventory assets that should be promoted deliberately.
- Doctor warns when skills allowed for the default agent are unavailable in the current runtime environment (missing bins, env vars, config, or OS requirements). `doctor --fix` can disable those unavailable skills with `skills.entries.<skill>.enabled=false` and lists the changes without asking you to repeat the repair. Updater-driven repair leaves optional skill enablement unchanged. Install/configure the missing requirement instead if you want to keep the skill active.
- If an older Doctor run disabled a working `sag` skill, re-enable it with `openclaw config set skills.entries.sag.enabled true`.

## Sandbox

- On Ubuntu 24.04, when a local Codex workspace-write sandbox fails its namespace check, plain interactive Doctor offers to [load the packaged Bubblewrap AppArmor profile](/plugins/codex-harness/approval-and-sandbox#linux-codex-tools-fail-before-the-command-starts). The default is **No**. `--fix` and `--yes` show the instructions without applying this host change.
- Missing sandbox images are retained in update warnings. For the default Docker image, run `openclaw doctor --fix`; the npm package includes its builder and Dockerfile. Updates do not build images automatically or substitute an older default.
- If sandbox mode is enabled but Docker is unavailable, doctor reports a high-signal warning with remediation (`install Docker` or `openclaw config set agents.defaults.sandbox.mode off`).
- Doctor identifies per-agent `agents.entries.<id>.sandbox` Docker, browser, and prune overrides ignored under shared scope. It also warns when an agent's explicit primary model omits fallbacks and therefore disables the defaults' fallback chain; both diagnostics use current agent paths after legacy roster normalization.
- Doctor reports retired sandbox registry files and shard directories (`~/.openclaw/sandbox/containers.json`, `~/.openclaw/sandbox/browsers.json`, `~/.openclaw/sandbox/containers/`, and `~/.openclaw/sandbox/browsers/`). Run `openclaw doctor --fix` to archive them. Doctor preserves the original file contents and reports the archive paths, which end in `.migrated` or a numbered variant such as `.migrated.2`. Sandbox containers are recreated on demand. Check the archives for old container names before manually removing unused containers. See [legacy state migration](/cli/doctor/state-migrations).

## Secrets and channel credentials

- If `gateway.auth.token`/`gateway.auth.password` are SecretRef-managed and unavailable in the current command path, doctor reports a read-only warning and does not write plaintext fallback credentials. For exec-backed SecretRefs, doctor skips execution unless `--allow-exec` is present.
- If channel SecretRef inspection fails in a fix path, doctor continues and reports a warning instead of exiting early.
- After state-directory migrations, doctor warns when enabled default Telegram or Discord accounts depend on env fallback and `TELEGRAM_BOT_TOKEN` or `DISCORD_BOT_TOKEN` is unavailable to the doctor process.
- Telegram `allowFrom` username auto-resolution (`doctor --fix`) requires a resolvable Telegram token in the current command path. If token inspection is unavailable, doctor reports a warning and skips auto-resolution for that pass.
