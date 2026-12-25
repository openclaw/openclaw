---
summary: "Migration hub: cross-system imports, machine-to-machine moves, and plugin upgrades"
read_when:
  - You are moving OpenClaw to a new laptop or server
  - You are coming from another agent system and want to keep state
  - You are upgrading an in-place plugin
title: "Migration guide"
---

OpenClaw supports three migration paths: importing from another agent system, moving an existing install to a new machine, and upgrading a plugin in place.

## Import from another agent system

Bundled migration providers bring instructions, MCP servers, skills, model config, and (opt-in) API keys into OpenClaw. You preview the plan before anything changes, and reports redact secrets. `openclaw migrate` creates a verified backup first.

<CardGroup cols={2}>
  <Card title="Migrating from Claude" href="/install/migrating-claude" icon="brain">
    Import Claude Code and Claude Desktop state, including `CLAUDE.md`, MCP servers, skills, and project commands.
  </Card>
  <Card title="Migrating from Hermes" href="/install/migrating-hermes" icon="feather">
    Import Hermes config, providers, MCP servers, memory, skills, and supported `.env` keys.
  </Card>
</CardGroup>

The CLI entry point is [`openclaw migrate`](/cli/migrate). Onboarding can also offer migration when it detects a known source (`openclaw onboard --flow import`).

## Move OpenClaw to a new machine

Copy the **state directory** (`~/.openclaw/` by default) and your **workspace** to preserve:

- **Config** — `openclaw.json` and all gateway settings.
- **Auth** — shared and per-agent SQLite auth stores (API keys plus OAuth), plus any channel or provider state under `credentials/`.
- **Sessions** — conversation history and agent state.
- **Channel state** — WhatsApp login, Telegram session, and similar.
- **Workspace files** — `MEMORY.md`, `USER.md`, skills, and prompts.

<Tip>
Run `openclaw status` on the old machine to confirm your state directory path. Custom profiles use `~/.openclaw-<profile>/` or a path set via `OPENCLAW_STATE_DIR`.
</Tip>

After moving or renaming the state directory, run `openclaw gateway restart`; a
reload is not enough. Then run `openclaw doctor` to confirm the CLI and Gateway
use the same state directory. Use the intended profile or `OPENCLAW_STATE_DIR`
for both commands.

### Migration steps

<Steps>
  <Step title="Stop the gateway and back up">
    On the **old** machine, stop the Gateway, then create and verify a backup
    archive:

    ```bash
    openclaw gateway stop
    mkdir -p ~/Backups/openclaw
    openclaw backup create --output ~/Backups/openclaw --verify
    ```

    Do not copy the state directory while the Gateway runs: the SQLite files can
    end up mismatched. If you use multiple profiles, run the backup once per profile.

  </Step>

  <Step title="Install OpenClaw on the new machine">
    [Install](/install) the CLI (and Node if needed) on the new machine. It is fine if onboarding creates a fresh `~/.openclaw/` — you overwrite it next.
  </Step>

  <Step title="Transfer and restore to staging">
    Transfer the generated `.tar.gz` archive via `scp`, an external drive, or
    another protected channel. On the new machine, restore it to a fresh
    staging directory:

    ```bash
    openclaw backup restore <archive.tar.gz> --target ~/openclaw-restored
    ```

    Restore never activates in place. With the Gateway stopped, use the
    restored `manifest.json` mapping to move the state and workspace to
    their recorded destinations, or point `OPENCLAW_STATE_DIR` at the restored
    state. The user that runs the Gateway must own the files.

    Absolute symbolic links keep their original targets. Check them before you
    start the Gateway; see the
    [backup symbolic-link caveat](/cli/backup#what-gets-backed-up).

    <Warning>
    Full archives contain saved model sign-ins and channel credentials. Store and
    transfer them encrypted. You cannot use `--exclude-secrets` with a full archive;
    see [Secrets in full archives](/cli/backup#secrets-in-full-archives).

    Keep the old Gateway stopped after moving its sign-ins. Running both copies can
    invalidate OAuth sign-ins that rotate refresh tokens. If both hosts must run,
    sign in separately on each.

    Restoring older state can break WhatsApp and similar sessions. It also rolls back
    approvals and message delivery records, and you must reinstall plugin
    `node_modules`. See [Restore a full archive](/install/backups#restore-a-full-archive).
    </Warning>

  </Step>

  <Step title="Run doctor and verify">
    On the new machine, run [Doctor](/gateway/doctor) to apply config migrations and repair services:

    ```bash
    openclaw doctor
    openclaw gateway restart
    openclaw status
    ```

  </Step>
</Steps>

If Telegram or Discord uses the default env fallback (`TELEGRAM_BOT_TOKEN` or `DISCORD_BOT_TOKEN`), verify the migrated state-dir `.env` contains those keys without printing the secret values:

```bash
awk -F= '/^(TELEGRAM_BOT_TOKEN|DISCORD_BOT_TOKEN)=/ { print $1 "=present" }' ~/.openclaw/.env
```

`openclaw doctor` also warns when an enabled default Telegram or Discord account has no token.

<a id="secrets-in-backups" />

### Common pitfalls

<AccordionGroup>
  <Accordion title="Profile or state-dir mismatch">
    If the old gateway used `--profile` or `OPENCLAW_STATE_DIR` and the new one does not, channels will appear logged out and sessions will be empty. Launch the gateway with the **same** profile or state-dir you migrated, then rerun `openclaw doctor`.
  </Accordion>

  <Accordion title="Copying only openclaw.json">
    The config file alone is not enough. Model auth, sessions, and channel state live in other files. Always migrate the **entire** state directory using the backup and restore flow above.
  </Accordion>

  <Accordion title="Permissions and ownership">
    If you copied as root or switched users, the gateway may fail to read credentials. Check that the state directory and workspace are owned by the user running the gateway.
  </Accordion>

  <Accordion title="Remote mode">
    If your UI points at a **remote** gateway, the remote host owns sessions and workspace. Migrate the gateway host itself, not your local laptop. See [FAQ](/help/faq#where-things-live-on-disk).
  </Accordion>
</AccordionGroup>

### Verification checklist

On the new machine, confirm:

- [ ] `openclaw status` shows the gateway running.
- [ ] Channels are still connected (no re-pairing needed).
- [ ] The dashboard opens and shows existing sessions.
- [ ] Before pairing a new device, review `plugins.entries.device-pair.config.publicUrl` if set.
      Keep a custom proxy URL that still routes to the new Gateway. If you use
      [managed Tailscale Serve](/gateway/tailscale) and the override still points to the
      old machine, remove only that setting, then generate a fresh setup code on the new Gateway.
- [ ] Workspace files (memory, configs) are present.

## Upgrade a plugin in place

An in-place upgrade keeps the plugin id and config keys. Plugin-specific upgrade guides:

- [Matrix migration](/channels/matrix-migration): encrypted-state recovery limits and manual recovery commands.

## Related

- [`openclaw migrate`](/cli/migrate): CLI reference for cross-system imports.
- [Install overview](/install): all installation methods.
- [Doctor](/gateway/doctor): post-migration health check.
- [Updating](/install/updating): updating an existing install in place, plus rollback strategy.
- [Uninstall](/install/uninstall): removing OpenClaw cleanly.
- [`openclaw backup`](/cli/backup) — create the archive this migration restores
