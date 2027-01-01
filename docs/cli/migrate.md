---
summary: "Import memory, skills, settings, and credentials from Claude, Codex, or Hermes with `openclaw migrate`"
read_when:
  - You want to migrate from Hermes or another agent system into OpenClaw
  - You are adding a plugin-owned migration provider
title: "Migrate"
---

# `openclaw migrate`

Import data from Claude, Codex CLI, or Hermes into OpenClaw. Plugins can add other
sources. For step-by-step guides, see
[Migrating from Claude](/install/migrating-claude) and
[Migrating from Hermes](/install/migrating-hermes).

Stop the Gateway first. The command does not start while the Gateway runs.

```bash
openclaw migrate list
openclaw migrate hermes --dry-run
openclaw migrate hermes
```

Run the Doctor command printed by the import.

## Commands

| Command                             | What it does                                                      |
| ----------------------------------- | ----------------------------------------------------------------- |
| `openclaw migrate list`             | List the available sources.                                       |
| `openclaw migrate <provider>`       | Show the plan, then ask before importing.                         |
| `openclaw migrate plan <provider>`  | Show the plan only.                                               |
| `openclaw migrate apply <provider>` | Show the plan, then ask before importing. Use `--yes` in scripts. |

```bash
openclaw migrate apply hermes --include-secrets --yes
openclaw migrate apply codex --yes --skill gog-vault77-google-workspace
openclaw migrate apply codex --yes --plugin google-calendar
```

| Flag                     | Description                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `--dry-run`              | Show the plan and change nothing. `apply` rejects it; use `plan`.                                                 |
| `--from <path>`          | Folder to import from. See each provider below for its default.                                                   |
| `--agent <id>`           | Agent to import into. Defaults to the default agent.                                                              |
| `--include-secrets`      | Import credentials without asking. Required to import them with `--yes`. macOS can still ask for Keychain access. |
| `--no-auth-credentials`  | Do not import credentials, and do not ask.                                                                        |
| `--overwrite`            | Replace existing items that conflict.                                                                             |
| `--yes`                  | Do not ask for confirmation. Required without a terminal.                                                         |
| `--skill <name>`         | Import only this skill, by name or item ID. Repeatable.                                                           |
| `--plugin <name>`        | Import only this Codex plugin, by name or item ID. Repeatable.                                                    |
| `--item <id>`            | Import only this item from the plan, for example `auth:openai`. Repeatable.                                       |
| `--verify-plugin-apps`   | Codex only. Check that the apps of each plugin are accessible before importing it. Slower.                        |
| `--backup-output <path>` | File or folder for the backup. Defaults to the current directory.                                                 |
| `--no-backup`            | Skip the backup. Needs `--force` when you already have OpenClaw data.                                             |
| `--force`                | Confirm `--no-backup`.                                                                                            |
| `--json`                 | Print JSON. Without `--yes`, `apply` prints the plan and changes nothing.                                         |

You can put flags before or after the subcommand. The one after it wins.

## Safety model

- **Plan first.** The plan lists every item, conflict, and skipped item. Secrets are
  hidden in plans and reports.
- **Backup.** OpenClaw makes and checks a [backup](/cli/backup) before importing, if you
  already have data. Imports from the Control UI or onboarding save it in your home
  directory. If your home directory is part of the backup, they use the current
  directory.
- **Conflicts.** The import stops when something already exists. Check the plan, then
  use `--overwrite` if you want to replace it.
- **Credentials.** In a terminal, OpenClaw asks before importing credentials. The
  default answer is yes.
- **Source files** are not moved or deleted.

If some items fail or conflict, the command exits with code 1. Check `summary` and
`items` in the JSON output.

## Claude provider

Reads `~/.claude`. Use `--from <path>` for another Claude Code home or a project folder.

### What Claude imports

| From                                                                           | To                                        |
| ------------------------------------------------------------------------------ | ----------------------------------------- |
| Auto-memory in `~/.claude/projects/*/memory` and your `autoMemoryDirectory`    | `memory/imports/claude-code/`, searchable |
| Project `CLAUDE.md` and `.claude/CLAUDE.md`                                    | `AGENTS.md` in the workspace              |
| `~/.claude/CLAUDE.md`                                                          | Added to `USER.md`                        |
| MCP servers in `.mcp.json`, `~/.claude.json`, and `claude_desktop_config.json` | MCP servers in OpenClaw                   |
| Skills with a `SKILL.md`, from your home and the project                       | Workspace skills                          |
| Commands in `~/.claude/commands` and `.claude/commands`                        | Skills that run only when you call them   |

### Archive and manual-review state

These are listed or copied in the migration report for you to check, not activated:
hooks, permissions, environment defaults, `CLAUDE.local.md`, `.claude/rules`, `agents/`
folders, and project history. Claude sign-ins are not imported.

## Codex provider

Reads `~/.codex`, or `CODEX_HOME` when set. Agents that use the
[Codex harness](/plugins/codex-harness) have their own Codex home, so they do not see
your personal Codex skills and credentials until you import them.

In a terminal, you choose skills first, then plugins. Press Space to select, and Enter to
continue. Items that already exist start unselected. **Skip for now** skips the skills;
in the plugin list, it stops the import.

### What Codex imports

- Your ChatGPT sign-in or OpenAI API key, only when you agree or use
  `--include-secrets`.
- `MEMORY.md` and `memory_summary.md` from `$CODEX_HOME/memories`, into
  `memory/imports/codex/`.
- Skills in `$CODEX_HOME/skills` and `$HOME/.agents/skills`, into the agent's workspace.
- Installed plugins from the `openai-curated` marketplace. They work only in sessions
  that use the Codex harness.

Sessions and chat history are not imported.

To import only the OpenAI credentials for one agent:

```bash
openclaw migrate plan codex --from <codex-home> --agent <agent-id> --include-secrets --item auth:openai
openclaw migrate apply codex --from <codex-home> --agent <agent-id> --include-secrets --item auth:openai --yes
```

Even a dry run can make Codex ask for Keychain access when it lists your plugins.

### Imported plugin config

For each plugin, OpenClaw adds an entry with `marketplaceName: "openai-curated"` and
`pluginName`. It also sets:

- `plugins.entries.codex.enabled: true`
- `plugins.entries.codex.config.codexPlugins.enabled: true`
- `plugins.entries.codex.config.codexPlugins.allow_destructive_actions: true`

### Skipped plugins

| Reason                                                                         | Meaning                                                                       |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `codex_subscription_required`                                                  | The plugin uses apps, which need a ChatGPT subscription account in Codex.     |
| `codex_account_unavailable`                                                    | Your Codex account could not be read.                                         |
| `plugin_disabled`                                                              | The plugin is off in Codex.                                                   |
| `plugin_read_unavailable`                                                      | The plugin details could not be read.                                         |
| `app_inaccessible`, `app_disabled`, `app_missing`, `app_inventory_unavailable` | An app that the plugin needs is not usable. Only with `--verify-plugin-apps`. |
| `auth_required`                                                                | Installed, but turned off until you sign in to its app again and enable it.   |

### Manual-review Codex state

Codex `config.toml`, `hooks/hooks.json`, and plugins from other marketplaces are not
activated. Check them in the migration report.

## Hermes provider

Reads `$HERMES_HOME` and the active profile, or else `~/.hermes`
(`%LOCALAPPDATA%\hermes` on Windows).

### What Hermes imports

- The default model from `config.yaml`. With `--agent <id>`, only that agent changes.
- Model providers and custom OpenAI-compatible endpoints.
- MCP servers. Settings that OpenClaw does not support are listed for review.
- `SOUL.md` and `AGENTS.md`, into the workspace.
- `memories/MEMORY.md` and `memories/USER.md`, added to the workspace memory files. The
  memory import in onboarding and the Control UI puts them in `memory/imports/hermes/`
  instead.
- File memory settings. External memory providers such as Honcho are listed for review.
- Skills with a `SKILL.md`, their settings, and which ones are disabled.
- With your consent or `--include-secrets`: OpenAI sign-ins from Hermes and OpenCode, and
  API keys from Hermes `.env` and OpenCode `auth.json`.

<Warning>
Do not keep using the same imported OpenAI sign-in in both Hermes and OpenClaw.
</Warning>

### Supported `.env` keys

`AI_GATEWAY_API_KEY`, `ALIBABA_API_KEY`, `ALIBABA_CODING_PLAN_API_KEY`, `ANTHROPIC_API_KEY`, `ARCEEAI_API_KEY`, `CEREBRAS_API_KEY`, `CHUTES_API_KEY`, `CLOUDFLARE_AI_GATEWAY_API_KEY`, `COPILOT_GITHUB_TOKEN`, `DASHSCOPE_API_KEY`, `DEEPINFRA_API_KEY`, `DEEPSEEK_API_KEY`, `FIREWORKS_API_KEY`, `GEMINI_API_KEY`, `GLM_API_KEY`, `GOOGLE_API_KEY`, `GROQ_API_KEY`, `HF_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `KILOCODE_API_KEY`, `KIMICODE_API_KEY`, `KIMI_API_KEY`, `KIMI_CN_API_KEY`, `KIMI_CODING_API_KEY`, `MINIMAX_API_KEY`, `MINIMAX_CN_API_KEY`, `MINIMAX_CODING_API_KEY`, `MISTRAL_API_KEY`, `MODELSTUDIO_API_KEY`, `MOONSHOT_API_KEY`, `NVIDIA_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`, `OPENCODE_GO_API_KEY`, `OPENCODE_ZEN_API_KEY`, `OPENROUTER_API_KEY`, `QIANFAN_API_KEY`, `QWEN_API_KEY`, `TOGETHER_API_KEY`, `VENICE_API_KEY`, `XAI_API_KEY`, `XIAOMI_API_KEY`, `ZAI_API_KEY`, `Z_AI_API_KEY`.

### Archive-only state

These are copied to the migration report for review and are not used: `plugins/`,
`sessions/`, `logs/`, `cron/`, `mcp-tokens/`, `plans/`, `workspace/`, `skins/`,
`kanban/`, pairing and gateway state, and Hermes databases.

<a id="after-applying" />

Run the Doctor command printed by the import. It includes the profile or container you selected.

## Onboarding integration

You can also import while you set up OpenClaw:

```bash
openclaw onboard --flow import
openclaw onboard --import-from claude --import-source ~/.claude
openclaw onboard --import-from hermes --import-source ~/.hermes
```

This needs a fresh setup. If you already have config, credentials, sessions, or a
workspace, use `openclaw migrate` or [reset](/cli/reset) first. If onboarding is
interrupted, run it again to finish or undo the import.

## Plugin contract

To add a source, declare its ID in `openclaw.plugin.json` and call
`api.registerMigrationProvider(...)` in your plugin:

```json
{
  "contracts": {
    "migrationProviders": ["hermes"]
  }
}
```

- Implement `detect`, `plan`, and `apply`. `apply(ctx, plan)` receives the plan that the
  user approved; use it as is.
- OpenClaw handles prompts, backups, conflicts, and JSON output.
- For effects outside OpenClaw, set `applyPhase: "after-promotion"` on the item and
  declare `deferredApply: { retrySafe: true }`. The effect must be safe to run twice. If
  it is already done, return the item with `deferredCompletion: true`.
- Use `deferredApply.retryGuidance()` to list the exact warnings and next steps that
  should expire on retry, including earlier wording. To show a listed message in the
  current report, return it from `apply` while it still applies. Setup keeps other
  provider instructions across retries.
- If your plan includes a Doctor step, use `formatDoctorNextStep(command)` to render
  its sentence. On resume, setup replaces only the exact sentence for `openclaw doctor`
  with the one for the selected profile or container.
- Use `openclaw/plugin-sdk/migration` to build items and
  `openclaw/plugin-sdk/migration-runtime` to copy files and write reports.
- When you call the Codex provider from code,
  `providerOptions.allowKeychainPrompt: false` turns off all credential import, even with
  `includeSecrets: true`.

## Related

- [Migrating from Hermes](/install/migrating-hermes)
- [Migrating from Claude](/install/migrating-claude)
- [Migrating](/install/migrating)
- [Doctor](/gateway/doctor)
- [Plugins](/tools/plugin)
