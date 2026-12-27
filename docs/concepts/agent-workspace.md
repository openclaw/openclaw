---
summary: "Agent workspace: location, layout, and backup strategy"
read_when:
  - You need to explain the agent workspace or its file layout
  - You want to back up or migrate an agent workspace
title: "Agent workspace"
sidebarTitle: "Agent workspace"
---

The workspace is the agent's home: the working directory used for file tools
and workspace context. Keep it private and treat it as memory.

This is separate from `~/.openclaw/`, which stores config, credentials, and sessions.

<Warning>
The workspace is the **default cwd**, not a hard sandbox. Tools resolve relative paths against the workspace, but absolute paths can still reach elsewhere on the host unless sandboxing is enabled. If you need isolation, use [`agents.defaults.sandbox`](/gateway/sandboxing) (and/or per-agent sandbox config).

When sandboxing is enabled and `workspaceAccess` is not `"rw"`, tools use a sandbox workspace under `~/.openclaw/sandboxes`, not your host workspace. `agents.defaults.sandbox.workspaceRoot` changes that location.
</Warning>

When file tools are limited to the workspace, they can also use Git worktrees that
belong to the workspace's repository. Sandboxed agents do not get this access.

## Default location

- Default: `~/.openclaw/workspace`
- If `OPENCLAW_PROFILE` is set and not `"default"`, the default becomes `~/.openclaw-<profile>/workspace`.
- `OPENCLAW_WORKSPACE_DIR` overrides both of the above when set.
- With a non-default `OPENCLAW_STATE_DIR`, the default is `<state-dir>/workspace`.
- With several agents, an agent without its own `workspace` uses `<agents.defaults.workspace>/<agentId>`, or `<state-dir>/workspace-<agentId>` if `agents.defaults.workspace` is not set.

On the Gateway host, use the same profile and environment as the Gateway. Match
any custom `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` settings. Replace `work`
with the profile name in both commands below. Use `--profile default` for the
default profile.

```bash
openclaw --profile work config file
openclaw --profile work agents list
```

Confirm that the first command prints the Gateway's config path before relying
on the workspace paths in the listing or editing the file. If the path differs,
check the profile and environment first.

To change the shared default, edit that config file.

```json5
{
  agents: {
    defaults: {
      workspace: "~/.openclaw/workspace",
    },
  },
}
```

An agent's own `agents.entries.<agentId>.workspace` takes precedence over
`agents.defaults.workspace`, even for a single agent. Onboarding can set this
path for `main`. To move that agent, update `agents.entries.main.workspace`.
The listing shows the configured path. If `config set` requests a Gateway
restart, restart it to apply the change.

When you add a second agent, set `agents.entries.main.workspace` to keep `main` in its current folder. See [Agent roster migration](/gateway/doctor/config-migrations#agent-roster-migration).

`openclaw onboard`, `openclaw configure`, and `openclaw setup` create the workspace and any missing bootstrap files. They do not overwrite existing files.

When a sandbox workspace is created, symlinks and hardlinks that point outside the source workspace are not copied.

If you manage the workspace files yourself, turn off bootstrap file creation:

```json5
{ agents: { defaults: { skipBootstrap: true } } }
```

## Sharing generated memory files

Bundled memory creates imported session files as private (`0600`). It ignores
`agents.defaults.workspaceFileMode` and
`agents.entries.<agentId>.workspaceFileMode`. Existing files keep their
permissions. Review excerpts before you share them.

## Extra workspace folders

An agent uses only one workspace. If you still have another folder, such as
`~/openclaw` from an older install, its files are not merged in.

To switch back to an older folder:

1. Stop the Gateway.
2. Set the workspace path in your config.
3. Run [`openclaw doctor --fix`](/cli/doctor).
4. Start the Gateway.

## Workspace file map

Edit these files on disk, or in the Control UI under **Settings → Agents → Files**.

<AccordionGroup>
  <Accordion title="AGENTS.md - operating instructions">
    Rules and priorities, loaded at the start of each session. If you switch memory plugins, remove any old memory instructions from this file. Template: [AGENTS.md](/reference/templates/AGENTS).
  </Accordion>
  <Accordion title="SOUL.md - persona and tone">
    Persona, tone, and boundaries. Loaded every session. Guide: [SOUL.md personality guide](/concepts/soul).
  </Accordion>
  <Accordion title="USER.md - directive-based user model (optional)">
    Stable preferences, communication style, relationships, and active-project context. Write current directives without dates or status labels. Loaded every session with a separate 4,000-character budget. See [User model](/concepts/user-model). Template: [USER.md](/reference/templates/USER).
  </Accordion>
  <Accordion title="IDENTITY.md - name, vibe, emoji">
    The agent's name, vibe, and emoji. Created/updated during the bootstrap ritual. Template: [IDENTITY.md](/reference/templates/IDENTITY).

    Write each field as `- Label: value`. For `Avatar`, use a workspace-relative path like `avatars/openclaw.png`, an `http(s)` URL, or a data URI. `openclaw agents set-identity` can read this file; it uses the first of `Theme`, `Creature`, and `Vibe` as the theme. Changing the identity in the Control UI may update `Name`, `Theme`, `Emoji`, and `Avatar` here.

  </Accordion>
  <Accordion title="AGENTS.md Tools section - local tool conventions">
    The `## Tools` section holds local environment notes and conventions. It does not control tool availability; it is only guidance. Template: [AGENTS.md Tools section](/reference/templates/AGENTS#tools).
  </Accordion>
  <Accordion title="BOOT.md - startup checklist">
    Optional checklist that runs when the Gateway starts, if the [boot-md hook](/automation/hooks/bundled-hooks#boot-md) is enabled. Keep it short, and use the message tool to send anything. Template: [BOOT.md](/reference/templates/BOOT).
  </Accordion>
  <Accordion title="BOOTSTRAP.md - first-run ritual">
    One-time first-run ritual. Only created for a brand-new workspace. Delete it after the ritual is complete. Template: [BOOTSTRAP.md](/reference/templates/BOOTSTRAP).
  </Accordion>
  <Accordion title="memory/YYYY-MM-DD.md - daily memory log">
    Daily memory log (one file per day). Recommended to read today + yesterday on session start.
  </Accordion>
  <Accordion title="MEMORY.md - curated long-term memory (optional)">
    Curated long-term memory: durable non-profile facts, decisions, and short summaries. Keep detailed logs in `memory/YYYY-MM-DD.md` so memory tools can retrieve them on demand without injecting them into every prompt. Only load `MEMORY.md` in the main, private session (not shared/group contexts). See [Memory](/concepts/memory) for the workflow and automatic memory flush.
  </Accordion>
  <Accordion title="skills/ - workspace skills (optional)">
    Skills for this workspace. They win over skills with the same name from any [other location](/concepts/agent#skills).
  </Accordion>
</AccordionGroup>

<Note>
Long files are cut when they are added to the prompt. Change the limits with `agents.defaults.bootstrapMaxChars` (default: `20000` per file) and `agents.defaults.bootstrapTotalMaxChars` (default: `60000` in total). `USER.md` has its own 4,000-character limit. If a required file is missing, run `openclaw setup` to recreate it.
</Note>

The Control UI editor and `agents.files.set` accept files up to 2 MiB, or 4 MiB for `IDENTITY.md`. Larger saves are rejected.

## What is NOT in the workspace

These live under `~/.openclaw/` and should NOT be committed to the workspace repo:

- `~/.openclaw/openclaw.json` (config)
- `~/.openclaw/state/openclaw.sqlite` (shared state)
- `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` (model sign-ins, sessions, transcripts, and memory index)
- `~/.openclaw/agents/<agentId>/agent/codex-home/` (the agent's Codex account, config, skills, plugins, and threads)
- `~/.openclaw/credentials/` (channel and provider credentials)
- `~/.openclaw/agents/<agentId>/sessions/` (archives and older session files)
- `~/.openclaw/skills/` (managed skills)

If you need to migrate sessions or config, copy them separately and keep them out of version control.

If Doctor reports an `openclaw-workspace-state.json` or `.attested` file from an
older release, run `openclaw doctor --fix` to import it.

If your workspace has a `.openclaw/workspace-state.json` file, first upgrade to
`2026.9.7` and run `openclaw doctor --fix` there, then update to the current
release. See the
[retention policy](/gateway/doctor/config-migrations#retention-policy).

## Git backup (recommended, private)

Put the workspace in a **private** git repo so that you can recover it. Git is optional. Run these steps on the machine where the Gateway runs.

<Steps>
  <Step title="Initialize the repo">
    If git is installed, brand-new workspaces are initialized automatically. If this workspace is not already a repo, run:

    ```bash
    cd ~/.openclaw/workspace
    git init
    git add AGENTS.md SOUL.md IDENTITY.md USER.md memory/
    git commit -m "Add agent workspace"
    ```

  </Step>
  <Step title="Add a private remote">
    <Tabs>
      <Tab title="GitHub web UI">
        1. Create a new **private** repository on GitHub.
        2. Do not initialize with a README (avoids merge conflicts).
        3. Copy the HTTPS remote URL.
        4. Add the remote and push:

        ```bash
        git branch -M main
        git remote add origin <https-url>
        git push -u origin main
        ```
      </Tab>
      <Tab title="GitHub CLI (gh)">
        ```bash
        gh auth login
        gh repo create openclaw-workspace --private --source . --remote origin --push
        ```
      </Tab>
      <Tab title="GitLab web UI">
        1. Create a new **private** repository on GitLab.
        2. Do not initialize with a README (avoids merge conflicts).
        3. Copy the HTTPS remote URL.
        4. Add the remote and push:

        ```bash
        git branch -M main
        git remote add origin <https-url>
        git push -u origin main
        ```
      </Tab>
    </Tabs>

  </Step>
  <Step title="Ongoing updates">
    ```bash
    git status
    git add .
    git commit -m "Update memory"
    git push
    ```
  </Step>
</Steps>

## Do not commit secrets

<Warning>
Even in a private repo, avoid storing secrets in the workspace:

- API keys, OAuth tokens, passwords, or private credentials.
- Anything under `~/.openclaw/`.
- Raw dumps of chats or sensitive attachments.

If you must store sensitive references, use placeholders and keep the real secret elsewhere (password manager, environment variables, or `~/.openclaw/`).
</Warning>

Suggested `.gitignore` starter:

```gitignore
.DS_Store
.env
**/*.key
**/*.pem
**/secrets*
```

## Moving the workspace to a new machine

On each machine, use the Gateway's profile and match its `OPENCLAW_STATE_DIR` and
`OPENCLAW_CONFIG_PATH` settings if customized. Replace `work` in the commands below
with the profile name. Use `--profile default` for the default profile.

<Steps>
  <Step title="Restore sessions (optional)">
    To keep your chats, use the [backup and restore procedure](/install/backups).
    For [PostgreSQL stores](/gateway/postgresql#backup-and-restore), include
    the server data as well as the local files.

    Once the files are in place, keep the destination Gateway stopped through
    the repairs and workspace checks below. If you moved the sign-ins,
    [keep the old Gateway stopped](/install/migrating) too.

  </Step>
  <Step title="Check the destination config">
    On the new machine, confirm that `openclaw --profile work config file`
    prints the destination Gateway's config path. Use the same shell for the
    remaining commands.

    If you restored a backup, run `openclaw --profile work doctor` and complete
    any required offline config repairs. Defer service starts and restarts
    until you verify the workspace. Choose a [Doctor mode](/gateway/doctor/running)
    that keeps the Gateway stopped.

    For a legacy `agents.list` roster, follow
    [Agent roster migration](/gateway/doctor/config-migrations#agent-roster-migration).
    A root `$include` or a roster split across files may need manual preparation.

    Run `openclaw --profile work config validate`. Resolve any errors before
    editing the workspace.

  </Step>
  <Step title="Set the workspace">
    Use the restored folder or clone your workspace repo to the desired path.
    Set `agents.entries.<agentId>.workspace` to that folder in the config file
    that defines the agent, which may be an [included file](/gateway/config-secrets-env).
  </Step>
  <Step title="Verify the workspace">
    Run `openclaw --profile work config validate` again. Once it passes,
    run `openclaw --profile work agents list` and check that the intended
    agent lists the new folder. If the path is wrong, check the profile,
    config path, and agent ID before starting the Gateway.
  </Step>
  <Step title="Finish the move">
    Once the path is correct, resume the restore procedure after the Doctor
    step and finish the remaining steps, including Gateway startup. If you moved
    only the workspace, start the destination Gateway now. You do not need
    to run onboarding again.
  </Step>
</Steps>

<a id="advanced-notes" />

## Related

- [Backups](/install/backups) - archives, per-database snapshots, scheduling, and offsite copies of state and workspace
- [Bootstrapping](/start/bootstrapping) - the first-run ritual that seeds a new workspace and its identity files
- [Default AGENTS.md](/reference/AGENTS.default) - the default agent instructions and skills roster placed in the workspace
- [Heartbeat](/gateway/heartbeat) - heartbeat monitors and cron scratch
- [Sandboxing](/gateway/sandboxing) - workspace access in sandboxed environments
- [Session](/concepts/session) - session storage paths
- [Standing orders](/automation/standing-orders) - persistent instructions in workspace files
- [System prompt](/concepts/system-prompt) - where workspace files are injected into the prompt
