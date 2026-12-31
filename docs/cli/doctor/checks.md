---
summary: "The remaining doctor checks and repairs, from Nix mode to plugins, sandbox, and channels"
title: "Other checks and repairs"
read_when:
  - You want to know whether doctor covers a specific check or repair
  - Doctor reported a check you do not recognise
---

What Doctor's findings mean and what to do about them. For how to run Doctor, see [Run doctor](/cli/doctor/running).

<a id="notes" />

## Modes and prompting

- **Nix** (`OPENCLAW_NIX_MODE=1`): checks work, but `--fix`, `--yes`, and `--generate-gateway-token` are disabled. Edit the Nix source instead; see the [nix-openclaw Quick Start](https://github.com/openclaw/nix-openclaw#quick-start).
- **No terminal, or `--non-interactive`:** Doctor does not ask questions, but it can still update old state.
- **`exec` secrets:** Doctor does not run these commands unless you pass `--allow-exec`.

## Choosing which findings to address

**Fix now** needs action. **Recommended improvements** do not require stopping a healthy Gateway.

| Finding                                                 | Next step                                                                                                                                                                  |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway mode or authentication is incomplete            | Set them as described in [Gateway configuration](/gateway/configuration), then run Doctor again.                                                                           |
| A workspace alias points to a different folder          | Restore the original link. If the same workspace moved, keep your original profile or container and confirm the move with `doctor --fix`.                                  |
| Device auth or a pairing record is inconsistent         | Reconnect the device, then review and approve its request. See [Devices](/cli/devices#doctor-pairing-findings).                                                            |
| A new device or access upgrade is waiting               | Approve it if you recognize it. Reject it if not.                                                                                                                          |
| A Gmail hook model cannot be resolved                   | Choose a model from `openclaw models list` for `hooks.gmail.model`, or remove the setting to use the agent's default. See [Gmail automation](/automation/cron-jobs/gmail). |
| A project clone has shallow history                     | Run `openclaw doctor --fix` to fetch the full history. A private repository that needs a sign-in must be repaired by hand.                                                 |
| Bootstrap files are too large                           | Shorten them, because the agent does not see the part that is cut off. See [Agent workspace](/concepts/agent-workspace).                                                   |
| Old plugin installations remain                         | Run `openclaw doctor --fix`, then restart the Gateway.                                                                                                                     |
| WhatsApp pressure and local terminal clients were found | Export [Gateway diagnostics](/gateway/diagnostics) before you act. The clients are not proven to be the cause.                                                             |
| **Secret runtime degradation**                          | Fix the listed secret source, then run `openclaw secrets reload`.                                                                                                          |
| Failed incoming channel messages                        | Inspect them with [`openclaw channels dead-letters list`](/cli/channels#inbound-dead-letters).                                                                             |
| Session usage cost could not be refreshed               | Totals can be too low. Check the Gateway logs and request the usage again.                                                                                                 |

For a moved workspace, use the same directory and repeat any environment settings you supplied with the command. Keep your profile or container option and its value even if they follow `doctor`. For example, if you checked the link with `openclaw --profile work doctor --lint`, run `openclaw --profile work doctor --fix`. Dropping `--profile work` can change files in the default profile and leave the link in the work profile unrepaired.

## Gmail watcher dependency

Doctor checks whether your Gog version can keep the Gmail token hidden from other users on the machine. An older Gog still works, but other local users can see its token arguments. `openclaw doctor --repair` can upgrade Gog from Homebrew. Upgrade other installations yourself, then restart the watcher or the Gateway. See [Gog compatibility and upgrades](/cli/webhooks#webhooks-gmail-run).

## Config writes and backups

- Every config change keeps a backup in `~/.openclaw/openclaw.json.bak`, with four older ones in `.bak.1` to `.bak.4`.
- `--fix` removes unknown config keys and lists each one.
- If `openclaw.json` cannot be read and no good copy exists, Doctor leaves it alone. Run `openclaw config validate` to find the error.
- For old update backups next to an npm installation (`.openclaw.package-backup-*.databases`), Doctor prints a removal command. Make sure that no update or recovery needs them before you run it.
- Old updater files stay while a process uses them. Doctor names the process; let it finish, then run `openclaw doctor --fix` again.

## Gateway and service repairs

"Gateway restarted and verified" means that the Gateway is healthy, not that every repair worked. Check the remaining findings.

- **Another supervisor runs the Gateway:** set `OPENCLAW_SERVICE_REPAIR_POLICY=external`. Stop the Gateway there, run Doctor as the account that owns the state, then start the Gateway again. See [Existing system LaunchDaemons](/gateway#existing-system-launchdaemons).
- **The service uses another Node version:** stop the service and run `openclaw gateway install --runtime-path <path> --force`.
- **A systemd drop-in overrides `ExecStart=` or `WorkingDirectory=`:** inspect it with `systemctl --user cat <unit>.service` and change it yourself. A reinstall does not replace it.
- **Install policy errors:** correct `security.installPolicy.exec`, then run `openclaw doctor --deep`. Installs stay blocked until the policy works. See [install policy](/gateway/security/tool-permissions#plugins).

For other service problems, see [Gateway and service recovery](/cli/doctor/recovery).

## Session state and cron

- Transcript files without a session can be archived, but only after you confirm.
- Old `~/.openclaw/cron/jobs.json` files are imported into the database.
- Doctor lists cron jobs with their own `payload.model`. Check these when scheduled jobs use another provider or account than your chats.
- A cron job that is still marked as running after a crash is cleared when the Gateway starts.

## Tool and channel policy

- `--fix` changes the old tool name `image` to `view_image` in tool policies and cron jobs.
- For older configs, `--fix` adds `skill_library` to policies that name `skill_workshop`. See [Skill library tool split](/gateway/doctor/config-migrations#skill-library-tool-split).
- On Linux, remove `~/.openclaw/bin/ensure-whatsapp.sh` from your crontab if Doctor finds it. It can wrongly report `Gateway inactive`.
- If proxy variables are set but `tools.web.fetch.useTrustedEnvProxy` is off, `web_fetch` still connects directly. Doctor tells you how to change this.
- **No channel command owner:** set `commands.ownerAllowFrom` to your own channel account. Only owners can run owner commands and approve dangerous actions; pairing alone does not give that right. You do not need this for the Control UI. For administrator access there, run `openclaw dashboard`, or see [Control UI pairing](/web/control-ui/connect-and-pair).

## Models and auth

- `--fix` changes old `codex/*` and `openai-codex/*` models and sign-ins to `openai/*`, and keeps your Codex sign-in. It also repairs renamed and retired model names.
- A model that is missing from its provider's catalog can be a typing error. Check it with `openclaw models list`.
- If `auth.order.<provider>` lists only profiles that no longer exist, and you have other credentials for that provider, `--fix` removes the list. Restart the Gateway if it does not reload config by itself.
- Run `--fix` after an upgrade, before you resume old Claude sessions.

For sign-in findings, see [Auth and browser findings](/cli/doctor/running#auth-and-browser-findings).

## Plugins and skills

- **A bundled plugin's path is missing:** run `openclaw plugins install --bundled <id>`.
- **A configured plugin is missing or outdated:** `--fix` installs missing plugins and updates official ones. Update other plugins yourself. Restart the Gateway if Doctor tells you to.
- **A plugin is no longer available:** `--fix` removes it from your config, including its channel settings.
- **A plugin has invalid settings:** `--fix` turns it off and removes its settings. Other plugins keep working.
- **A plugin manifest is not UTF-8:** keep the original, convert a copy to UTF-8, and try again.
- **Codex was turned on by OpenClaw 2026.9.3 or 2026.9.4:** if you did not want this, set `plugins.entries.codex.enabled` to `false` and remove `codex` from `plugins.allow`.
- **Memory search has no credentials:** run `openclaw configure --section model`.
- **You have Codex CLI files of your own:** OpenClaw does not use them. Run `openclaw migrate plan codex` to see what you can move.
- **A skill is unavailable:** install what it needs, or let `--fix` turn it off. To turn it on again, run `openclaw config set skills.entries.<skill>.enabled true`.

## Sandbox

- **Docker is not available:** install it, or run `openclaw config set agents.defaults.sandbox.mode off`.
- **The default Docker image is missing:** run `openclaw doctor --fix`.
- **Codex tools fail on Ubuntu 24.04:** Doctor offers to [load an AppArmor profile](/plugins/codex-harness/approval-and-sandbox#linux-codex-tools-fail-before-the-command-starts). It does this only after you confirm.
- **Sandbox settings of one agent are ignored:** with shared scope, `agents.entries.<id>.sandbox` Docker, browser, and prune settings have no effect.
- **An agent has its own model but no fallbacks:** the default fallbacks do not apply to it. Add fallbacks to the agent if you want them.
- **Old sandbox registry files:** `--fix` archives them. Check the archives for container names before you remove unused containers. See [legacy state migration](/cli/doctor/state-migrations).

## Secrets and channel credentials

- If a SecretRef for `gateway.auth.token` or `gateway.auth.password` cannot be read, Doctor warns and never writes the value in plain text.
- If Telegram or Discord uses `TELEGRAM_BOT_TOKEN` or `DISCORD_BOT_TOKEN`, Doctor must have the same variable.
- `--fix` can change Telegram usernames in `allowFrom` to IDs. It needs a working Telegram token for this.

## Related

- [Doctor CLI](/cli/doctor)
- [Gateway doctor](/gateway/doctor)
