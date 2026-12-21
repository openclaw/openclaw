---
summary: "Gateway service, pairing, security, workspace status, auth, health, and supervisor checks (checks 8-17)"
title: "Gateway, service, and security checks"
read_when:
  - Doctor reports a gateway service, supervisor, pairing, or auth problem
  - You are changing gateway service migrations or runtime diagnostics
---

Checks 8-17 cover gateway service migrations, device pairing, security warnings, workspace status, gateway auth and health, and supervisors.

**App-owned installs.** When a valid `openclaw-install-owner.json` marker is at the package root, Doctor leaves the package, service, and startup to that app and prints its update hint. Update OpenClaw.app to update its Gateway. When that Gateway is offline, standalone `openclaw doctor --fix` can still repair the same account's config and state; restart the Gateway through the app.

**Slow startup after a repair.** If the service is running but not listening yet, Doctor completes with a warning and exit code 0. Check `openclaw gateway status` in a minute. A stopped or failed service still reports a restoration failure.

## Checks 8-17

<AccordionGroup>
  <Accordion title="8. Gateway service migrations and cleanup hints">
    Run `openclaw doctor` interactively to review legacy and extra gateway services (launchd/systemd/schtasks). Doctor names the services it can stop and remove; press Enter or choose **No** to keep them. `--fix` skips this cleanup. Use `openclaw gateway install` when the intended service is missing.

    - Cleanup covers only your own services and recognized legacy OpenClaw launchers. Profile-named OpenClaw services are not flagged as extra. Review Windows services, unrecognized Linux units, and system-wide services manually.
    - If Doctor reports incomplete inspection or skipped cleanup, restore access to the reported path and rerun it. If stopping or disabling a Linux service fails, its unit file is kept.
    - Custom systemd settings and `X-` metadata are reported and left unchanged. Unknown keys, or keys in the wrong section, produce a warning.
    - An older system Gateway under another account blocks schema migration when it uses, or might use, the same database. Restore inspection access or run Doctor as the service account.
    - On Linux, Doctor does not install a user service when a system-level OpenClaw service exists. Inspect with `openclaw gateway status --deep` or `openclaw doctor --deep`, then remove the duplicate, or set `OPENCLAW_SERVICE_REPAIR_POLICY=external` when a system supervisor owns the Gateway.

  </Accordion>
  <Accordion title="8b. Startup Matrix migration">
    With `--fix`, `--repair`, or `--yes`, Doctor snapshots and then migrates legacy Matrix state and encrypted state. Errors are logged and do not block startup.
  </Accordion>
  <Accordion title="8c. Device pairing and auth drift">
    Doctor reports pairing problems but does not approve requests or rotate tokens:

    | Finding | Fix |
    | --- | --- |
    | Pending first-time pairing, or a role or scope upgrade | `openclaw devices list`, then `openclaw devices approve <requestId>` |
    | Missing active token, token scopes outside the approved pairing, or a stale local cached token | `openclaw devices rotate --device <deviceId> --role <role>` |
    | Device identity no longer matches the approved record | `openclaw devices remove <deviceId>`, then approve again |
    | Retired `identity/device-auth.json` | Stop the Gateway and run `openclaw doctor --fix` |
    | Retired `devices/*.json` and `nodes/*.json` | Stop the Gateway and run `openclaw doctor --fix`. Existing SQLite records take precedence, and the originals are archived. |

    Node-hosting checks run only when your config requests node execution, a browser node target, node commands, or remote pairing.

  </Accordion>
  <Accordion title="9. Security warnings">
    Doctor prints a Security note only for a problem, such as a provider open to DMs without an allowlist, or a literal credential in config. Use `openclaw security audit` for the full inventory.

    If Doctor reports missing DM routing ownership for multiple agents, configure the reported account binding before expecting that route to work.

  </Accordion>
  <Accordion title="10. systemd linger (Linux)">
    For a systemd user service, Doctor enables lingering so the Gateway stays alive after logout.

    Doctor also warns when the user manager's host-shutdown timeout is below 90 seconds. Reinstalling the Gateway cannot change this host policy. See [Linux](/platforms/linux#gateway-service-systemd).

  </Accordion>
  <a id="11-workspace-status-skills-plugins-and-taskflows" />
  <Accordion title="11. Workspace status (skills and plugins)">
    Doctor prints only problems for the default agent:

    - **Skills**: allowed but unusable skills. Run `openclaw skills check` for requirements and full counts.
    - **Plugins**: errored plugins, compatibility warnings, and load diagnostics. Run `openclaw plugins list` for the inventory.
    - **Claude CLI**: binary, authentication, profile, workspace, or project-directory problems.

  </Accordion>
  <Accordion title="11b. Bootstrap file size">
    Doctor compares `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `BOOTSTRAP.md`, and `MEMORY.md` with the configured character budget. This includes files with those names from the bundled `bootstrap-extra-files` hook. Root `BOOTSTRAP.md` is excluded after setup completes.

    It reports raw and injected sizes, the truncation cause (`max/file` or `max/total`), and files dropped completely. A truncated file reaches the model as start and end excerpts, with a policy digest for `AGENTS.md` when available. Raise `agents.defaults.bootstrapMaxChars` or `agents.defaults.bootstrapTotalMaxChars`, or shorten the file. `USER.md` has a fixed 4,000-character cap; compact it instead. See [User model](/concepts/user-model).

  </Accordion>
  <Accordion title="11c. Shell completion">
    Doctor checks tab completion for the current shell (zsh, bash, fish, or PowerShell). It replaces slow `source <(openclaw completion ...)` profile lines with a cached file, regenerates a missing cache, and offers to install completion in interactive mode. Run `openclaw completion --write-state` to regenerate the cache manually.
  </Accordion>
  <Accordion title="11d. Stale channel plugin cleanup">
    When `openclaw doctor --fix` removes a missing channel plugin, it also removes config that references it: `channels.<id>` entries, heartbeat targets that name the channel, and `agents.*.models["<channel>/*"]` overrides.
  </Accordion>
  <Accordion title="11e. Project clone shape">
    Doctor checks project clones that OpenClaw created (`source: "cloned"`) for shallow history. Agent workspaces and manually registered checkouts are not checked.

    With `--fix` and access to `origin`, Doctor runs `git fetch --unshallow --filter=blob:none origin` with a 30-minute timeout per clone. Busy clones are skipped; retry later. If `origin` is itself shallow, Doctor reports incomplete history. This does not reclaim space; for clones with at least 1,000 packs, Doctor suggests a separate repack.

    For a read-only report:

    ```bash
    openclaw doctor --lint --only core/doctor/project-clone-shape --json
    ```

    The check also runs in ordinary Doctor and `--lint --all`, but not in the default lint profile.

  </Accordion>
  <Accordion title="12. Gateway auth checks (local token)">
    - If token mode has no token, Doctor offers to generate one.
    - If `gateway.auth.token` is an unavailable SecretRef, Doctor warns and does not overwrite it with plaintext.
    - `openclaw doctor --generate-gateway-token` reports when a healthy SecretRef makes generation unnecessary.
    - If a store-backed token resolves to a redaction placeholder, `--fix` or `--generate-gateway-token` backs up the database and regenerates the entry, then prints restart and re-pair guidance. Replace other external secrets at their source.

  </Accordion>
  <Accordion title="12b. Read-only SecretRef-aware repairs">
    Some repairs use configured credentials, such as resolving Telegram `@username` entries in `allowFrom` and `groupAllowFrom`. If a SecretRef credential is unavailable in the current shell, Doctor reports it as configured but unavailable and skips that lookup.
  </Accordion>
  <Accordion title="13. Gateway health check + restart">
    Guided Doctor checks health and can offer to recover a local Gateway. A failed remote check never triggers local recovery, even when the remote URL is a loopback SSH tunnel; recover the Gateway on its own host.

    Doctor resumes the matching service it stopped. After a successful standalone `openclaw doctor --fix`, it also starts an already-stopped managed Gateway that targets the current installation. During an update, the updater handles restarts.

  </Accordion>
  <Accordion title="13b. Memory search readiness">
    Doctor checks the configured embedding provider for the default agent:

    - **Local provider**: needs a local model file or a recognized downloadable model URL.
    - **Remote provider** (`openai`, `voyage`, and others): needs an API key in the environment or auth store.
    - **`memorySearch.provider: "auto"`**: treated as OpenAI; `doctor --fix` rewrites it to `provider: "openai"`.

    Doctor does not contact the provider. Run `openclaw memory status --deep` for a live check. If embeddings are unavailable, the Gateway still starts and the existing semantic index is kept.

  </Accordion>
  <Accordion title="14. Channel status warnings">
    If the Gateway is healthy, Doctor checks channel status and reports warnings with suggested fixes.
  </Accordion>
  <Accordion title="15. Supervisor config audit + repair">
    Doctor checks the installed launchd, systemd, or schtasks config for missing or outdated defaults.

    | Command | Effect on the service |
    | --- | --- |
    | `openclaw doctor` | Asks before rewriting. Declining maintenance continues with read-only checks and changes nothing. |
    | `openclaw doctor --force` | Allows aggressive repair choices, but still asks. |
    | `openclaw doctor --yes` | Accepts default non-service repairs and enters maintenance. |
    | `openclaw doctor --fix` (alias `--repair`) | Applies recommended repairs without prompts. Stops the matching managed Gateway, repairs, and restarts it once, even when nothing changed. Reconciles [eligible installation drift](/cli/doctor/recovery#gateway-service-recovery). Adding `--force` follows the same rules. |
    | `openclaw gateway install --force` | Replaces the launcher and managed environment. Run it from the intended installation. |

    **What Doctor never does**

    - Rewrite operator-owned systemd drop-ins or unrecognized custom settings.
    - Repair a service from an older OpenClaw binary when a newer version last wrote the config. See [Gateway troubleshooting](/gateway/troubleshooting#split-brain-installs-and-newer-config-guard).
    - Adopt native services for custom state directories, or stop a Gateway that is its own parent process.
    - Write resolved SecretRef tokens into service metadata. It also moves values that older installs embedded inline back to their runtime source.

    **Externally managed Gateways**

    `OPENCLAW_SERVICE_REPAIR_POLICY=external` disables all service changes, while health reporting and non-service repairs still run. Have the deployment owner stop the Gateway, run Doctor as the account that owns the state, then restart through that owner. See [Existing system LaunchDaemons](/gateway#existing-system-launchdaemons).

    **When repair is refused or blocked**

    | Cause | What to do |
    | --- | --- |
    | The service can't be inspected, or another service may still be running | Stop it through its owner, then rerun Doctor. |
    | A live `update --no-restart` repair | Stop the service through its owner, then retry the update. |
    | macOS: a system LaunchDaemon uses the same label | `--force` does not bypass this. See [Existing system LaunchDaemons](/gateway#existing-system-launchdaemons). |
    | Linux: a drop-in overrides the command or working directory | Inspect with `systemctl --user cat <unit>.service`, then update or remove the drop-in. `Environment=` drop-ins remain supported. |
    | `[unsafe-permissions]` on a drop-in | Remove group and world write permission from the named file or directory only. Keep its content, and do not change permissions recursively. |
    | Linux: no user session bus | Check `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, and `dbus-user-session`. See [Gateway and service recovery](/cli/doctor/recovery). |
    | The token SecretRef is unresolved | Make the secret available, then rerun Doctor. |
    | Both `gateway.auth.token` and `gateway.auth.password` are set | Set `gateway.auth.mode` explicitly. |
    | A backup or migration may still be writing | Verify that the work stopped before replacing the Gateway process. Doctor does not clear this on a timeout. |

    **Ports, tokens, and environment**

    - Doctor updates a service command that still pins an old `--port` after `gateway.port` changes.
    - If only the environment or old service holds the token, Doctor asks before saving it as a protected store entry and writing its SecretRef to `gateway.auth.token`. The default is No, and non-interactive runs skip it. If the config write then fails, keep the store entry, fix the failure, and rerun Doctor.
    - Linux token checks read both `Environment=` and `EnvironmentFile=`. `OPENCLAW_SERVICE_MANAGED_ENV_KEYS` lists values that OpenClaw regenerates; it does not preserve your own values. Reinstall keeps existing safe PATH entries.
    - Before a Linux maintenance stop, Doctor refreshes outdated unit settings so that `TimeoutStopSec` covers shutdown (currently 330 seconds).

  </Accordion>
  <Accordion title="16. Gateway runtime + port diagnostics">
    Doctor reports the service PID and last exit status, and warns when the service is installed but not running. It also checks for port collisions on the Gateway port (default `18789`) and names likely causes, such as another Gateway or an SSH tunnel.
  </Accordion>
  <Accordion title="17. Gateway runtime best practices">
    Doctor warns when the service runs on an unsupported Bun or a version-managed Node (`nvm`, `fnm`, `volta`, `asdf`, and others). Version-manager paths can break after upgrades because the service does not load your shell init.

    | Service runtime | What Doctor does |
    | --- | --- |
    | Bun 1.4.4+ with WAL-reset-safe `node:sqlite` | Keeps it. |
    | Unsupported Bun, not pinned | Offers a supported system Node, with approval. If none is available, the service stays on Bun with a warning. |
    | Version-managed Node, not pinned | Can offer a supported system Node (Homebrew/apt/choco). |
    | Pinned runtime | Never migrates it, but still checks it. |

    Updates never migrate the runtime. To replace or remove an invalid pin, run `openclaw gateway install --runtime-path <path> --force` or `openclaw gateway install --runtime node --force`. Choosing Node explicitly fails if no supported Node is available.

    macOS LaunchAgents use a fixed PATH (`/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`) instead of your shell PATH. Linux services keep explicit environment roots (`NVM_DIR`, `FNM_DIR`, `VOLTA_HOME`, `ASDF_DATA_DIR`, `BUN_INSTALL`, `PNPM_HOME`) and stable user-bin directories.

  </Accordion>
</AccordionGroup>
