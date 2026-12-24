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

    The **workspace** holds AGENTS.md, memory files, and the agent's own skills. Set it with `agents.defaults.workspace` (default: `~/.openclaw/workspace`). An agent's own `agents.entries.<agentId>.workspace` overrides the default, and onboarding saves one for the first agent (`main`), so changing only the default does not move that agent.

  </Accordion>

  <Accordion title="Where should AGENTS.md / SOUL.md / USER.md / MEMORY.md live?">
    In the root of the **agent workspace**. Daily notes go in `memory/YYYY-MM-DD.md`. If you have an old lowercase `memory.md`, `openclaw doctor --fix` can merge it into `MEMORY.md`.

    The default workspace is `~/.openclaw/workspace`. To change it:

    ```json5
    {
      agents: { defaults: { workspace: "~/.openclaw/workspace" } },
    }
    ```

    If an agent has its own `agents.entries.<agentId>.workspace` (onboarding saves one for `main`), it wins over the default. Move that agent with `openclaw config set agents.entries.<agentId>.workspace <path>`.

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
    Yes. The workspace is only the **default folder**. Without a sandbox, an agent can use absolute paths anywhere on the host. To prevent that, use [sandboxing](/gateway/sandboxing). To work in a repo by default, set it as the workspace:

    ```json5
    {
      agents: {
        defaults: {
          workspace: "~/path/to/my-repo",
        },
      },
    }
    ```

    `agents.entries.<agentId>.workspace` is exact: that agent uses the folder you set (onboarding saves one for `main`), and changing the shared default does not move it. Agents without their own workspace land in `<workspace>/<agentId>` under this folder — except a sole agent, or the agent marked `default: true` in a legacy roster, which uses the root directly. When you want an exact folder, set `agents.entries.<agentId>.workspace` for each agent; see [Default location](/concepts/agent-workspace#default-location) for the inheritance rules.

  </Accordion>

  <Accordion title="Remote mode: where is the session store?">
    On the **Gateway host**, not on your laptop. See [Session management](/concepts/session).
  </Accordion>
</AccordionGroup>
