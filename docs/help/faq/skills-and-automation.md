---
summary: "Customizing skills, per-task models, subagents, cron jobs, and background runs"
title: "Skills and automation"
read_when:
  - You are customizing, loading, or installing skills
  - A cron job, reminder, or subagent did not behave
---

## Skills and automation

<AccordionGroup>
  <Accordion title="How do I customize skills without keeping the repo dirty?">
    Copy the skill to `~/.openclaw/skills/<name>/SKILL.md` and edit it there. Your copy wins over the bundled one. To use it in one workspace only, put it in `<workspace>/skills` instead. See [Skills](/tools/skills) for the full order.
  </Accordion>

  <Accordion title="Can I load skills from a custom folder?">
    Yes. Add the folder to `skills.load.extraDirs` in `~/.openclaw/openclaw.json`. If the same skill exists elsewhere, the other copy wins. To limit which agents see it, use `agents.defaults.skills` or `agents.entries.*.skills`.
  </Accordion>

  <Accordion title="How can I use different models or settings for different tasks?">
    - **Per job**: set `model` on an isolated cron job.
    - **Per agent**: create agents with different models and settings, as below.
    - **Per session**: send `/model <model>`. It changes only the current session [by default](/help/faq-models#how-do-i-switch-models-without-wiping-my-config).

    ```json5
    {
      agents: {
        ownership: "explicit",
        entries: {
          coder: {
            model: "xiaomi/mimo-v2.6-pro",
            thinkingDefault: "high",
            params: { temperature: 0.1 },
          },
          chat: {
            model: "xiaomi/mimo-v2.6-pro",
            thinkingDefault: "off",
            params: { temperature: 0.8 },
          },
        },
      },
    }
    ```

    See [Agent config](/gateway/config-agents) and [Cron jobs](/automation/cron-jobs).

  </Accordion>

  <Accordion title="The bot freezes while doing heavy work. How do I offload that?">
    Ask it to "spawn a sub-agent for this task". The work runs in its own session, and your chat stays responsive. To save cost, set a cheaper model in `agents.defaults.subagents.model`. See [Sub-agents](/tools/subagents).

  </Accordion>

  <Accordion title="How do thread-bound subagent sessions work on Discord?">
    A Discord thread can be tied to a sub-agent, so messages in the thread go to it.

    - Ask the agent to start a sub-agent in a thread (`sessions_spawn` with `thread: true`).
    - `/agents` shows which threads are bound.
    - `/session unbind` detaches the thread. The agent session keeps running.
    - `/session idle <duration|off>` and `/session max-age <duration|off>` set when it detaches by itself.

    | Key | Default | Purpose |
    | --- | --- | --- |
    | `session.threadBindings.enabled` | `true` | Turn thread binding on or off |
    | `session.threadBindings.idleHours` | `24` | Detach after this idle time; `0` disables |
    | `session.threadBindings.maxAgeHours` | `0` | Detach after this age; `0` means no limit |
    | `session.threadBindings.spawnSessions` | `true` | Bind a thread when a sub-agent starts |

    See [Discord](/channels/discord).

  </Accordion>

  <Accordion title="A subagent finished, but the completion update went to the wrong place or never posted. What should I check?">
    In the chat that started it, run `/subagents list`, then `/subagents log <id|#>`. This shows whether it finished and what it returned. Then check the Gateway logs for a delivery failure; "finished" does not mean "delivered".

    The result goes to the bound thread if there is one, otherwise to the chat that asked. If neither can be reached, it waits in the session instead of being posted. See [Sub-agents](/tools/subagents).

  </Accordion>

  <Accordion title="Cron or reminders do not fire. What should I check?">
    Run `openclaw automations status` first. If it shows `"enabled": false`, the Gateway's scheduler is off. A manual run can still succeed and send the reminder again.

    Check that the Gateway was running at the scheduled time and that the automation's time zone (`--tz`) is correct. Include disabled automations in the list, then use the ID to check the run history.

    ```bash
    openclaw automations list --all
    openclaw automations runs <jobId>
    ```

    See [Cron troubleshooting](/automation/cron-jobs/troubleshooting).

  </Accordion>

  <Accordion title="Cron fired, but nothing was sent to the channel. Why?">
    - The job may have delivery turned off (`--no-deliver` or `delivery.mode: "none"`).
    - The target (`channel` or `to`) may be missing or wrong.
    - The channel may have rejected the send. Look for `unauthorized` or `Forbidden`.
    - The agent may have replied `NO_REPLY`, which means it had nothing to report.

    Check the job's history:
    ```bash
    openclaw automations runs <jobId> --limit 50
    ```

    See [Automation delivery](/automation/cron-jobs/delivery).

  </Accordion>

  <Accordion title="Why did an isolated cron run switch models or retry once?">
    The model was switched while the job was running, so OpenClaw started the run again with the new model. This happens at most twice, then the run stops. It is not a duplicate job.

    Check the job's history:
    ```bash
    openclaw automations runs <jobId> --limit 50
    ```

    See [Cron jobs](/automation/cron-jobs).

  </Accordion>

  <Accordion title="How do I install skills on Linux?">
    Find skills at [https://clawhub.ai](https://clawhub.ai) or search from the CLI:

    ```bash
    openclaw skills search "calendar"
    openclaw skills install @owner/<skill-slug>
    openclaw skills update --all
    openclaw skills list --eligible
    openclaw skills check
    ```

    Skills go into the current workspace. Add `--global` to install for all local agents. See [Skills CLI](/cli/skills).

  </Accordion>

  <Accordion title="Can OpenClaw run tasks on a schedule or continuously in the background?">
    Yes. Create an [automation job](/automation/cron-jobs). Jobs survive restarts, and can use your main session or their own, and post results to a chat.

  </Accordion>

  <Accordion title="Can I run Apple macOS-only skills from Linux?">
    Not directly. Skills such as `apple-notes`, `apple-reminders`, and `things-mac` need a Mac. You have three options:

    **Run the Gateway on a Mac (simplest).** Connect to it from Linux in [remote mode](/help/faq/gateway-ports-and-remote-mode#gateway-ports-already-running-and-remote-mode) or over Tailscale.

    **Pair a Mac as a node.** Keep the Gateway on Linux, pair the macOS app, and set **Node Run Commands** on the Mac to "Always Ask" or "Always Allow". The skills become available when their binaries exist on the Mac.

    **Run the Mac binary over SSH (advanced).**

    1. Create an SSH wrapper for the binary (example: `memo` for Apple Notes). SSH sends a command string for the remote shell to parse, so quote each argument to preserve spaces and shell characters:
       ```bash
       #!/usr/bin/env bash
       set -euo pipefail
       remote_command=/opt/homebrew/bin/memo
       for arg in "$@"; do
         remote_command+=" '${arg//\'/\'\\\'\'}'"
       done
       exec ssh -T user@mac-host "$remote_command"
       ```
    2. Put the wrapper on `PATH` on the Linux host (for example `~/bin/memo`).
    3. Copy the skill to your workspace or `~/.openclaw/skills` and allow Linux:
       ```markdown
       ---
       name: apple-notes
       description: Manage Apple Notes via the memo CLI on macOS.
       metadata: { "openclaw": { "os": ["darwin", "linux"], "requires": { "bins": ["memo"] } } }
       ---
       ```
    4. Start a new session.

  </Accordion>

  <Accordion title="Do you have a Notion or HeyGen integration?">
    Notion: yes, with the bundled `notion` skill. It needs a Notion API token.

    HeyGen: not built in. Look for a skill on [ClawHub](/clawhub), write your own [skill](/tools/skills), or let the agent use the website through the browser.

  </Accordion>

  <Accordion title="How do I use my existing signed-in Chrome with OpenClaw?">
    Use the built-in `user` browser profile:

    ```bash
    openclaw browser --browser-profile user tabs
    openclaw browser --browser-profile user snapshot
    ```

    To use another name, create a profile:

    ```bash
    openclaw browser create-profile --name chrome-live --driver existing-session
    openclaw browser --browser-profile chrome-live tabs
    ```

    If the Gateway runs elsewhere, run a [node host](/nodes/node-host) on the machine with the browser.

    This mode cannot export PDFs, intercept downloads, or run batch actions. See [Existing session](/tools/browser/existing-session#existing-session-via-chrome-devtools-mcp) for all limits.

  </Accordion>
</AccordionGroup>
