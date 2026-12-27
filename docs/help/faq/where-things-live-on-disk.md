---
summary: "Data locations, AGENTS.md and SOUL.md placement, backups, and uninstalling"
title: "Where things live on disk"
read_when:
  - You need to find, back up, or move OpenClaw data
  - You are deciding where agent instruction files belong
---

## Where things live on disk

<AccordionGroup>
  <Accordion title="Is all data used with OpenClaw saved locally?">
    OpenClaw's **own data is local**, but model providers and chat apps **see what you send through them**.

    - **Local**: sessions, memory, config, and workspace, on the Gateway host.
    - **Sent out**: messages go to your model provider and your chat platform. With a local model, only the chat platform sees them.

    For update checks and statistics, see [What does OpenClaw send to the Foundation?](/help/faq/what-is-openclaw#what-does-openclaw-send-to-the-foundation)

  </Accordion>

  <Accordion title="Where does OpenClaw store its data?">
    Under `$OPENCLAW_STATE_DIR` (default: `~/.openclaw`):

    | Path                                            | Purpose                                                       |
    | ----------------------------------------------- | ------------------------------------------------------------- |
    | `openclaw.json`                                 | Main config (JSON5)                                           |
    | `state/openclaw.sqlite`                         | Shared state, including shared auth profiles                  |
    | `agents/<agentId>/agent/openclaw-agent.sqlite`  | One agent's sessions, transcripts, and own auth profiles      |
    | `credentials/`                                  | Channel logins, such as `whatsapp/<accountId>/creds.json`     |
    | `secrets.json`                                  | Optional file for `file` SecretRef providers                  |
    | `skills/`                                       | Skills shared by all agents                                   |
    | `logs/`                                         | Log files                                                     |

    Older installs can also have `auth-profiles.json`, `auth.json`, `credentials/oauth.json`, or `agents/<agentId>/sessions/`. Run `openclaw doctor --fix` to import them.

    The **workspace** holds AGENTS.md, memory files, and the agent's own skills. On the Gateway host, match any custom `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` settings. Check that `openclaw --profile default config file` prints the Gateway's config path, then run `openclaw --profile default agents list` to see each agent's configured folder. For a named profile, replace `default` in both commands with its name.

  </Accordion>

  <Accordion title="Where should AGENTS.md / SOUL.md / USER.md / MEMORY.md live?">
    In the root of the **agent workspace**. Daily notes go in `memory/YYYY-MM-DD.md`. If you have an old lowercase `memory.md`, `openclaw doctor --fix` can merge it into `MEMORY.md`.

    The default workspace is `~/.openclaw/workspace`. Onboarding can save a separate path for `main`. That path takes precedence over `agents.defaults.workspace`, even if you have only one agent.

    To point `main` at a different folder, copy any files you want to keep there. On the Gateway host, match the Gateway's `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` settings if customized. Replace `work` with the Gateway's profile name in every command. Use `--profile default` to select the default profile explicitly.

    First, run `openclaw --profile work config file`. If the printed path differs from the Gateway's config file, correct the profile or environment before writing.

    ```bash
    openclaw --profile work config set agents.entries.main.workspace ~/my-workspace
    openclaw --profile work agents list
    ```

    The listing shows the saved path. If `config set` asks you to restart the Gateway, restart it before using the new workspace. With automatic reload disabled, the running Gateway keeps the old path until restart.

    If the bot "forgets" after a restart, check that the Gateway uses the same workspace each time. In remote mode, that is the workspace on the **Gateway host**.

    See [Agent workspace](/concepts/agent-workspace).

  </Accordion>

  <Accordion title="Can I make SOUL.md bigger?">
    Yes. By default, each file is cut at `20000` characters, and all startup files together at `60000`. To raise the limits:

    ```json5
    {
      agents: {
        defaults: {
          bootstrapMaxChars: 50000,
          bootstrapTotalMaxChars: 300000,
        },
      },
    }
    ```

    You can also set them for one agent under `agents.entries.*`. Use `/context` to see whether a file was cut. Keep `SOUL.md` about personality, and put rules in `AGENTS.md`.

  </Accordion>

  <Accordion title="Recommended backup strategy">
    Keep the **workspace** in a **private** git repo. It holds the memory and instruction files.

    Do **not** commit anything under `~/.openclaw`; it contains credentials and sessions. For a full restore, back up that directory separately and keep it private. See [Agent workspace](/concepts/agent-workspace).

  </Accordion>

  <Accordion title="How do I completely uninstall OpenClaw?">
    See [Uninstall](/install/uninstall).
  </Accordion>

  <Accordion title="Can agents work outside the workspace?">
    Yes. The workspace is only the **default folder**. Without a sandbox, an agent can use absolute paths anywhere on the host. To prevent that, use [sandboxing](/gateway/sandboxing).

    To use a repo as the workspace for `main`, match the Gateway's `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` settings on the Gateway host. Replace `work` with the Gateway's profile name in both commands, using `--profile default` for the default profile.

    Check that `openclaw --profile work config file` prints the Gateway's config path before you write. Follow any restart instructions from `config set`.

    ```bash
    openclaw --profile work config set agents.entries.main.workspace ~/path/to/my-repo
    ```

  </Accordion>

  <Accordion title="Remote mode: where is the session store?">
    On the **Gateway host**, not on your laptop. See [Session management](/concepts/session).
  </Accordion>
</AccordionGroup>
