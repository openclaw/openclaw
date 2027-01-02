---
summary: "End-to-end guide for running OpenClaw as a personal assistant with safety cautions"
read_when:
  - Onboarding a new assistant instance
  - Reviewing safety/permission implications
title: "Personal assistant setup"
---

OpenClaw is a self-hosted gateway that connects Discord, Google Chat, iMessage, Matrix, Microsoft Teams, Signal, Slack, Telegram, WhatsApp, Zalo, and more to AI agents. This guide covers the "personal assistant" setup: a dedicated WhatsApp number that behaves like your always-on AI assistant. This is a personal claw. Setting up one gateway for a whole team instead? See [Multiplayer](/start/multiplayer).

## Good defaults first

A connected agent is a capable one: depending on your tool policy it can run commands, work with files in its workspace, and message people on your behalf. The defaults keep that power scoped to you; a few settings are worth confirming up front:

- Always set `channels.whatsapp.allowFrom` (never run open-to-the-world on your personal Mac).
- Use a dedicated WhatsApp number for the assistant.
- Review the jobs in `openclaw automations list --all`. Fresh setup leaves the **Proactive check** disabled; see [Proactive automations](#proactive-automations). Keep tool policy and sandboxing conservative until you trust the setup.

## Prerequisites

- OpenClaw installed and onboarded - see [Getting Started](/start/getting-started) if you haven't done this yet
- The WhatsApp plugin installed, or WhatsApp chosen during onboarding. WhatsApp is an official plugin that installs on demand. See [WhatsApp](/channels/whatsapp)
- A second phone number (SIM/eSIM/prepaid) for the assistant

## The two-phone setup (recommended)

You want this:

```mermaid
flowchart TB
    A["<b>Your Phone (personal)<br></b><br>Your WhatsApp<br>+1-555-YOU"] -- message --> B["<b>Second Phone (assistant)<br></b><br>Assistant WA<br>+1-555-ASSIST"]
    B -- linked via QR --> C["<b>Your Mac (openclaw)<br></b><br>AI agent"]
```

If you link your personal WhatsApp to OpenClaw, every message to you becomes "agent input". That's rarely what you want.

## 5-minute quick start

1. Scan the QR code with the assistant phone:

```bash
openclaw channels login --channel whatsapp
```

2. To enable DMs, list your number and any others to keep:

```bash
openclaw config set channels.whatsapp '{"dmPolicy":"allowlist","allowFrom":["+15555550123"]}' --merge
```

3. Start the Gateway and leave it running:

```bash
openclaw gateway --port 18789
```

Message the assistant from your phone.

To open the dashboard, run `openclaw dashboard`. If the dashboard asks for a token, run `openclaw gateway auth-token --show` in an interactive terminal on the Gateway host and paste the output into **Gateway secret**. If it asks for a password, enter the value of `gateway.auth.password` (or `OPENCLAW_GATEWAY_PASSWORD`) there. If the dashboard asks for a token and none is configured yet, follow the [Dashboard](/web/dashboard) recovery steps.

## Give the agent a workspace (AGENTS)

OpenClaw reads operating instructions and memory from its workspace, `~/.openclaw/workspace` by default. Onboarding or the first agent run creates it with starter `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and `USER.md` files. Put notes about your tools in the `## Tools` section of `AGENTS.md`. `MEMORY.md` is optional. Subagents get only `AGENTS.md`.

<Tip>
Treat this folder like OpenClaw's memory and make it a git repo (ideally private) so your `AGENTS.md` and memory files are backed up. If git is installed, brand-new workspaces are auto-initialized with `git init`.
</Tip>

To create the workspace and config folders without running the full onboarding wizard:

```bash
openclaw setup --baseline
```

Full workspace layout + backup guide: [Agent workspace](/concepts/agent-workspace)
Memory workflow: [Memory](/concepts/memory)

Optional: choose a different workspace with `agents.entries.main.workspace` (supports `~`). If your agent's ID isn't `main`, use its ID instead. Copy any files you want to keep to the new folder first; the [FAQ](/help/faq/where-things-live-on-disk) has the full steps.

```json5
{
  agents: {
    entries: {
      main: {
        workspace: "~/my-workspace",
      },
    },
  },
}
```

If you already ship your own workspace files from a repo, you can disable bootstrap file creation entirely:

```json5
{
  agents: {
    defaults: {
      skipBootstrap: true,
    },
  },
}
```

## The config that turns it into "an assistant"

OpenClaw defaults to a good assistant setup, but you'll usually want to tune:

- persona/instructions in [`SOUL.md`](/concepts/soul)
- thinking defaults (if desired)
- proactive automation jobs (once you trust it)

Example:

```json5
{
  logging: { level: "info" },
  agents: {
    defaults: {
      workspace: "~/.openclaw/workspace",
      thinkingDefault: "high",
      timeoutSeconds: 1800,
    },
    entries: {
      main: {
        groupChat: {
          mentionPatterns: ["@openclaw", "openclaw"],
        },
      },
    },
  },
  channels: {
    whatsapp: {
      allowFrom: ["+15555550123"],
      groups: {
        "*": { requireMention: true },
      },
    },
  },
  session: {
    scope: "per-sender",
    resetTriggers: ["/new", "/reset"],
    reset: {
      mode: "daily",
      atHour: 4,
      idleMinutes: 10080,
    },
  },
}
```

## Sessions and memory

- Sessions and transcripts are stored in `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. See [Session state on disk](/reference/session-management-compaction/store).
- `/new` or `/reset` starts a fresh session for that chat (configurable via `session.resetTriggers`).
- `/compact [instructions]` compacts the session context and reports the remaining context budget.

<a id="heartbeats-proactive-mode" />

## Proactive automations

Proactive checks are ordinary [Automations](/automation/cron-jobs). Fresh setup
creates one that is disabled. Once enabled, it normally runs every 30 minutes, or
every hour with Anthropic OAuth or token sign-in. It uses the agent's main
conversation, sends results to your DM, and stays silent when nothing needs
attention.

Edit it on the **Automations** page or through the CLI:

```bash
openclaw automations list --all
openclaw automations show <job-id>
openclaw automations edit <job-id> --every 30m
openclaw automations scratch <job-id> --set "Check only for newly blocked work."
openclaw automations enable <job-id>
```

The scratch is the job's checklist. If it exists but has no real content, the run
is skipped. Use `--direct-policy block` to block DM delivery, or `--no-deliver` to
turn off automatic delivery.

Checks run full agent turns, so shorter intervals use more tokens. To move an
older heartbeat setup to automations, run `openclaw doctor --fix`. See
[Heartbeat migration](/gateway/heartbeat).

## Media in and out

Inbound attachments (images/audio/docs) can be surfaced to your command via templates:

- `{{AttachmentPath}}` (local temp file path)
- `{{AttachmentUrl}}` (original URL or provider reference)
- `{{AttachmentContentType}}` (MIME content type)
- `{{AttachmentDir}}` (directory containing the local path)
- `{{AttachmentIndex}}` (zero-based source fact index)
- `{{Transcript}}` (if audio transcription is enabled)

The older `{{MediaPath}}`, `{{MediaUrl}}`, `{{MediaType}}`, and `{{MediaDir}}`
names remain available as deprecated compatibility aliases.

The agent sends attachments with media fields on the message tool or reply payload: `media`, `mediaUrl`, `mediaUrls`, `path`, or `filePath`. Example message-tool arguments:

```json
{
  "message": "Here's the screenshot.",
  "mediaUrl": "https://example.com/screenshot.png"
}
```

For the older `MEDIA:` line in replies, see
[Rich output protocol](/reference/rich-output-protocol#legacy-media-lines).

Which local files the agent can send:

- With `tools.fs.workspaceOnly: true`: files in the workspace, the OpenClaw temp directory, the media cache, and the session's own sandbox.
- With `tools.fs.workspaceOnly: false`: also host files the agent can already read.
- Local paths can be absolute, workspace-relative, or home-relative with `~/`.
- Host files must be images, audio, video, PDF, Office documents (including `.xlsm`), archives (gzip, ZIP, tar, 7z), EPUB files with a bounded archive directory, or text documents (Markdown, TXT, JSON, YAML, diffs and patches).

<Warning>
OpenClaw does not scan attachments for secrets or unsafe macros. If the agent can read `secret.txt` or `config.json`, it can send that file. Keep sensitive files where the agent cannot read them, or set `tools.fs.workspaceOnly: true`.
</Warning>

If an attachment cannot be sent, the error names the file and the reason.

## Operations checklist

```bash
openclaw status          # local status (creds, sessions, queued events)
openclaw status --all    # full diagnosis (read-only, pasteable)
openclaw status --deep   # check channels (WhatsApp Web + Telegram + Discord + Slack + Signal)
openclaw health --json   # gateway health snapshot over the WS connection
```

Logs live under the selected state directory's `logs/` directory:
`openclaw-YYYY-MM-DD.log` for the default profile and
`openclaw-<profile>-YYYY-MM-DD.log` for named profiles. Use `openclaw logs`
to discover the active path; see [log locations](/gateway/logging#where-logs-live).

## Next steps

- WebChat: [WebChat](/web/webchat)
- Gateway ops: [Gateway runbook](/gateway)
- Cron + wakeups: [Cron jobs](/automation/cron-jobs)
- macOS menu bar companion: [OpenClaw macOS app](/platforms/macos)
- iOS node app: [iOS app](/platforms/ios)
- Android node app: [Android app](/platforms/android)
- Windows Hub: [Windows](/platforms/windows)
- Linux status: [Linux app](/platforms/linux)
- Security: [Security](/gateway/security)

## Related

- [Getting started](/start/getting-started)
- [Setup](/start/setup)
- [Channels overview](/channels)
