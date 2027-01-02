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

    When you chat as the shared owner, OpenClaw can send your display name to the model provider with your message. By default, this can be the full name of the account that runs the Gateway.

    To use a different name for new messages, change it in [Settings → Profile → Identity](/web/control-ui/settings#personal-identity). Earlier messages can still include the old name.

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

    The **workspace** holds AGENTS.md, memory files, and the agent's own skills. An agent's own `agents.entries.<agentId>.workspace` takes precedence over `agents.defaults.workspace`.

  </Accordion>

  <Accordion title="Where should AGENTS.md / SOUL.md / USER.md / MEMORY.md live?">
    In the root of the **agent workspace**. Daily notes go in `memory/YYYY-MM-DD.md`. OpenClaw does not load a lowercase root `memory.md`. If both `memory.md` and `MEMORY.md` exist, `openclaw doctor --fix` can merge them. If you only have `memory.md`, rename it to `MEMORY.md` yourself. On a case-insensitive disk, rename it to a temporary name first, then to `MEMORY.md`.

    On a standard install, the default workspace is `~/.openclaw/workspace`. Onboarding can save that same path in `agents.entries.main.workspace`. When it does, changing `agents.defaults.workspace` leaves `main` in the old folder, even if it's your only agent.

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
    Yes. By default, each file is cut at `20000` characters, and all startup files together at `60000`. `USER.md` has a fixed 4,000-character cap that these settings cannot raise. To raise the limits for other files:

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
