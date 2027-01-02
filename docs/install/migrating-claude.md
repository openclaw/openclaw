---
summary: "Move Claude Code and Claude Desktop local state into OpenClaw with a previewed import"
read_when:
  - You are coming from Claude Code or Claude Desktop and want to keep instructions, MCP servers, and skills
  - You need to understand what OpenClaw imports automatically and what stays archive-only
title: "Migrating from Claude"
---

Import your instructions, MCP servers, skills, and commands from Claude Code and Claude Desktop. You see a preview first, with secrets hidden, and your Claude files do not change. `openclaw migrate` also makes a verified backup of OpenClaw.

<Note>
Onboarding can import only into a fresh OpenClaw setup. If you already use OpenClaw, use `openclaw migrate` instead.
</Note>

## Two ways to import

<Tabs>
  <Tab title="Onboarding wizard">
    The wizard offers Claude when it detects local Claude state.

    ```bash
    openclaw onboard --flow import
    ```

    Or point at a specific source:

    ```bash
    openclaw onboard --import-from claude --import-source ~/.claude
    ```

  </Tab>
  <Tab title="CLI">
    See [`openclaw migrate`](/cli/migrate) for all options.

    ```bash
    openclaw migrate claude --dry-run
    openclaw migrate apply claude --yes
    ```

    Add `--from <path>` to import a specific Claude Code home or project root.

  </Tab>
</Tabs>

## What gets imported

<AccordionGroup>
  <Accordion title="Instructions and memory">
    - Project `CLAUDE.md` and `.claude/CLAUDE.md` content is copied or appended into the OpenClaw agent workspace `AGENTS.md`.
    - User `~/.claude/CLAUDE.md` content is appended into workspace `USER.md`.

  </Accordion>
  <Accordion title="MCP servers">
    MCP server definitions are imported from project `.mcp.json`, Claude Code `~/.claude.json`, and Claude Desktop `claude_desktop_config.json` when present.

    If Claude Code and Claude Desktop define the same server with matching settings, OpenClaw imports it once. If their settings differ, OpenClaw skips that server and imports the rest. Choose the definition you want with [`openclaw mcp set`](/cli/mcp/registry#commands).

    With `--overwrite`, matching definitions from both sources replace the existing OpenClaw server in full. A definition from just one source updates the settings it supplies and keeps other OpenClaw settings, including existing OAuth settings. If that update would switch between a local command and a remote URL, OpenClaw leaves the saved server unchanged. Use `openclaw mcp set` to replace it. `--overwrite` never chooses between conflicting Claude definitions.

    The preview flags settings that do not transfer, including `timeout`, `alwaysLoad`, `oauth`, and `headersHelper`. Check authentication before using a remote server. The preview and report hide MCP configuration values.

  </Accordion>
  <Accordion title="Skills and commands">
    - Claude skills with a `SKILL.md` file are copied into the OpenClaw workspace skills directory.
    - Linked skill folders (symlinks) are skipped, and the preview names each one. To import one, replace the link with a copy of the folder.
    - Claude command Markdown files under `.claude/commands/` or `~/.claude/commands/` are converted into OpenClaw skills with `disable-model-invocation: true`.

  </Accordion>
</AccordionGroup>

## What stays archive-only

These are copied to the migration report for you to review. OpenClaw does **not** use them:

- Claude hooks
- Claude permissions and broad tool allowlists
- Claude environment defaults
- `CLAUDE.local.md`
- `.claude/rules/`
- Claude subagents under `.claude/agents/` or `~/.claude/agents/`
- Claude Code caches, plans, and project history directories
- Claude Desktop extensions and OS-stored credentials

Move what you need by hand.

## Source selection

Without `--from`, OpenClaw reads `~/.claude`, `~/.claude.json`, and the Claude Desktop MCP config on macOS.

To import a copied Claude Code home, select its `.claude` directory, for example `--from /backup/home/.claude` or `--import-source /backup/home/.claude` during onboarding. User-scope Claude Code MCP servers are read from the sibling `/backup/home/.claude.json`, not from the current machine's home. If that file is missing, no user-scope Claude Code MCP servers are imported.

If `--from` is a project directory, OpenClaw imports only that project's Claude files, such as `CLAUDE.md`, `.claude/settings.json`, `.claude/commands/`, `.claude/skills/`, and `.mcp.json`.

## Recommended flow

<Steps>
  <Step title="Preview the plan">
    ```bash
    openclaw migrate claude --dry-run
    ```

    The plan lists everything that will change, plus conflicts and skipped items.

  </Step>
  <Step title="Apply with backup">
    ```bash
    openclaw migrate apply claude --yes
    ```

    OpenClaw creates and verifies a backup before applying.

  </Step>
  <Step title="Run doctor">
    ```bash
    openclaw doctor
    ```

  </Step>
  <Step title="Restart and verify">
    ```bash
    openclaw gateway restart
    openclaw status
    ```

    Check that your instructions, MCP servers, and skills are there.

  </Step>
</Steps>

## Conflict handling

The import stops if a file or config value already exists in OpenClaw.

<Warning>
Rerun with `--overwrite` only when replacing the existing target is intentional.
</Warning>

When you overwrite a skill that came from a Claude command, OpenClaw saves the old one. Its path is in `details.backupPath` in `report.json`.

## JSON output for automation

```bash
openclaw migrate claude --dry-run --json
openclaw migrate apply claude --json --yes
```

Without an interactive terminal, `migrate apply` needs `--yes`.

## Troubleshooting

<AccordionGroup>
  <Accordion title="A Claude file cannot be read">
    The import stops before it changes anything. Fix the file or folder named in the error: check its permissions, and save JSON files as UTF-8. Then try again.
  </Accordion>
  <Accordion title="Claude state lives outside ~/.claude">
    Pass `--from /actual/path` (CLI) or `--import-source /actual/path` (onboarding).
  </Accordion>
  <Accordion title="Onboarding refuses to import on an existing setup">
    Use `openclaw migrate apply claude`.
  </Accordion>
  <Accordion title="MCP servers from Claude Desktop did not import">
    Pass `--from` with the directory that contains `claude_desktop_config.json`.
  </Accordion>
  <Accordion title="Claude commands became skills with model invocation disabled">
    Claude commands run only when you ask for them, so the skills do too. To let the agent use a skill by itself, remove `disable-model-invocation: true` from its frontmatter.
  </Accordion>
</AccordionGroup>

## Related

- [`openclaw migrate`](/cli/migrate): full CLI reference, plugin contract, and JSON shapes.
- [Migration guide](/install/migrating): all migration paths.
- [Migrating from Hermes](/install/migrating-hermes): the other cross-system import path.
- [Onboarding](/cli/onboard): wizard flow and non-interactive flags.
- [Doctor](/gateway/doctor): post-migration health check.
- [Agent workspace](/concepts/agent-workspace): where `AGENTS.md`, `USER.md`, and skills live.
