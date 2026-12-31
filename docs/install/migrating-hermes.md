---
summary: "Move from Hermes to OpenClaw with a previewed, reversible import"
read_when:
  - You are coming from Hermes and want to keep your model config, prompts, memory, and skills
  - You want to know what OpenClaw imports automatically and what stays archive-only
  - You need a clean, scripted migration path (CI, fresh laptop, automation)
title: "Migrating from Hermes"
---

Import your models, MCP servers, prompts, memory, and skills from Hermes. You see a preview first, with secrets hidden, and your Hermes files do not change. `openclaw migrate` also makes a verified backup of OpenClaw.

OpenClaw looks for your active Hermes profile in `HERMES_HOME`, then `~/.hermes` on macOS and Linux or `%LOCALAPPDATA%\hermes` on Windows. `--from` overrides this.

<Note>
Onboarding can import only into a fresh OpenClaw setup. If you already use OpenClaw, use `openclaw migrate` instead.
</Note>

## Two ways to import

<Tabs>
  <Tab title="Onboarding wizard">
    ```bash
    openclaw onboard --flow import
    ```

    Or point at a specific source:

    ```bash
    openclaw onboard --import-from hermes --import-source ~/.hermes
    ```

  </Tab>
  <Tab title="CLI">
    See [`openclaw migrate`](/cli/migrate) for all options.

    ```bash
    openclaw migrate hermes --dry-run    # preview only
    openclaw migrate apply hermes --yes  # apply with confirmation skipped
    ```

  </Tab>
</Tabs>

## What gets imported

<AccordionGroup>
  <Accordion title="Model configuration">
    - Default model selection from Hermes `config.yaml`. With `--agent <id>`, only that agent gets the model.
    - Model providers and custom endpoints from `model`, `providers`, and `custom_providers`.

  </Accordion>
  <Accordion title="MCP servers">
    Servers from `mcp_servers` or `mcp.servers`. Environment variables and headers with literal values are imported only if you agree to import credentials. Settings that OpenClaw does not have are listed for manual review.

    OpenClaw tool filters support exact names and `*`, not Hermes `?` and bracket patterns. If an exclude filter uses those, the server is imported disabled. Fix the filter, then enable the server.

  </Accordion>
  <Accordion title="Workspace files">
    - `SOUL.md` and `AGENTS.md` are copied into the OpenClaw agent workspace.
    - `memories/MEMORY.md` and `memories/USER.md` are **appended** to the matching OpenClaw memory files instead of overwriting them.
    - The memory import pages in onboarding and the Control UI instead copy these two files to `memory/imports/hermes/`.

  </Accordion>
  <Accordion title="Memory configuration">
    OpenClaw file memory is set up. External memory providers such as Honcho are listed for manual review.
  </Accordion>
  <Accordion title="Skills">
    Skills with a `SKILL.md` file under `skills/`, with their support files, `skills.config` values, and `skills.disabled` state. For organization skills, only the active organization is imported. Use `--skill` to import only some skills.
  </Accordion>
  <Accordion title="Auth credentials">
    Only if you agree. See [Secrets](#secrets).
  </Accordion>
</AccordionGroup>

## What stays archive-only

These are copied to the migration report for you to review. OpenClaw does **not** use them:

- `plugins/`
- `sessions/`
- `logs/`
- `cron/`
- `mcp-tokens/`
- `plans/`, `workspace/`, `skins/`, and `kanban/`
- `pairing/` and `platforms/` stores, plus gateway routing/process state
- `state.db`, `hermes_state.db`, `projects.db`, `response_store.db`, `memory_store.db`, `verification_evidence.db`, `kanban.db`, and `retaindb_queue.db`

Move what you need by hand.

## Recommended flow

<Steps>
  <Step title="Preview the plan">
    ```bash
    openclaw migrate hermes --dry-run
    ```

    The plan lists everything that will change, plus conflicts and skipped items.

  </Step>
  <Step title="Apply with backup">
    ```bash
    openclaw migrate apply hermes --yes
    ```

    OpenClaw makes a verified backup first. With `--yes`, credentials are not imported unless you add `--include-secrets`.

  </Step>
  <Step title="Run doctor">
    Run the Doctor command printed by the import so you check the same profile or container.

  </Step>
  <Step title="Restart and verify">
    ```bash
    openclaw gateway restart
    openclaw status
    ```

    Check that your model, memory, and skills are there.

  </Step>
</Steps>

## Conflict handling

The import stops if a file or config value already exists in OpenClaw. The plan shows each conflict.

<Warning>
Rerun with `--overwrite` only when replacing the existing target is intentional.
</Warning>

If one item fails during the import, the others still continue. Fix it and run the import again. Memory is not duplicated.

## Secrets

Interactive `openclaw migrate` asks whether to import detected auth credentials, with yes selected by default.

- OpenClaw can import Hermes OpenAI Codex OAuth entries, OpenCode OpenAI OAuth and GitHub Copilot entries, and the [supported `.env` keys](/cli/migrate#supported-env-keys).
- Use `--no-auth-credentials`, or answer no at the prompt, to import non-secret state only.
- Use `--include-secrets` to import credentials in an unattended `--yes` run.
- Use `--import-secrets` with onboarding.
- After you import an OAuth sign-in, Hermes and OpenClaw cannot both use it. Sign in again in one of them before you run both.

## JSON output for automation

```bash
openclaw migrate hermes --dry-run --json
openclaw migrate apply hermes --json --yes
```

`openclaw migrate hermes --json` without `--yes` only prints the plan. Without an interactive terminal, `migrate apply` needs `--yes`. If some items fail, it exits with code `1` and prints the full report.

## Troubleshooting

<AccordionGroup>
  <Accordion title="A Hermes file cannot be read">
    The import stops before it changes anything. Fix the file or folder named in the error: check its permissions, and save config, `.env`, and credential files as UTF-8. Then try again.
  </Accordion>
  <Accordion title="Hermes lives outside ~/.hermes">
    Pass `--from /actual/path` (CLI) or `--import-source /actual/path` (onboarding).
  </Accordion>
  <Accordion title="Onboarding refuses to import on an existing setup">
    Use `openclaw migrate apply hermes`.
  </Accordion>
  <Accordion title="API keys did not import">
    Agree to the credential question, or pass `--include-secrets` (CLI) or `--import-secrets` (onboarding). Only the [supported `.env` keys](/cli/migrate#supported-env-keys) are imported.
  </Accordion>
</AccordionGroup>

## Related

- [`openclaw migrate`](/cli/migrate): full CLI reference, plugin contract, and JSON shapes.
- [Onboarding](/cli/onboard): wizard flow and non-interactive flags.
- [Migrating](/install/migrating): move an OpenClaw install between machines.
- [Doctor](/gateway/doctor): post-migration health check.
- [Agent workspace](/concepts/agent-workspace): where `SOUL.md`, `AGENTS.md`, and memory files live.
