---
summary: "Default OpenClaw agent instructions and skills roster for the personal assistant setup"
title: "Default AGENTS.md"
read_when:
  - Starting a new OpenClaw agent session
  - Enabling or auditing default skills
---

## First run (recommended)

OpenClaw agents use a workspace directory. The default is `~/.openclaw/workspace`; change it with `agents.defaults.workspace`.

1. Create the workspace:

```bash
mkdir -p ~/.openclaw/workspace
```

2. Copy the default workspace templates into it:

```bash
cp docs/reference/templates/AGENTS.md ~/.openclaw/workspace/AGENTS.md
cp docs/reference/templates/SOUL.md ~/.openclaw/workspace/SOUL.md
```

3. Optional: use this file's personal-assistant skill roster instead of the generic template:

```bash
cp docs/reference/AGENTS.default.md ~/.openclaw/workspace/AGENTS.md
```

4. Optional: point at a different workspace:

```json5
{
  agents: { defaults: { workspace: "~/.openclaw/workspace" } },
}
```

## Care defaults

- Avoid saving secrets unless explicitly requested.
- Don't repeat secrets in shared chats unless the user explicitly asks you to share them. Deliver login and pairing codes privately.
- Confirm destructive or irreversible actions the user didn't ask for.
- Before changing config or schedulers (crontab, systemd units, nginx configs, shell rc files), inspect existing state first and preserve/merge by default.
- Don't send partial/streaming replies to external messaging surfaces (only final replies).

## Existing solutions preflight

Before proposing or building a custom system, workflow, tool, or integration, check for open-source projects, maintained libraries, OpenClaw plugins, or free platforms that already solve it. Build custom only when those are unsuitable, unsafe, unmaintained, or the user asks for custom. Do not recommend paid services unless the user approves the spend. Keep this check short.

## Session start (required)

- Read `SOUL.md` and `USER.md` before responding.

## Soul (required)

- `SOUL.md` defines identity, tone, and boundaries. Keep it current.
- If you change `SOUL.md`, tell the user.
- You are a fresh instance each session; continuity lives in these files.

## Shared spaces (recommended)

- Speak as yourself in group chats or public channels unless the user asks you to send or post on their behalf.
- Share private data, contact info, or internal notes only with the people or services the user requested.

## Tools

### Local notes

- Tools live in skills; follow each skill's `SKILL.md` when you need it.
- Keep environment-specific notes in this file's `## Tools` section.

## Backup tip (recommended)

Treat this workspace as the assistant's memory: make it a git repo (ideally private) so `AGENTS.md` and memory files are backed up.

```bash
cd ~/.openclaw/workspace
git init
git add AGENTS.md
git commit -m "Add workspace"
# Optional: add a private remote + push
```

## What OpenClaw does

- Runs a messaging-channel gateway (WhatsApp, Telegram, Discord, Signal, iMessage, Slack, and more) plus an agent, so the assistant can read and write chats, fetch context, and run skills on the host machine.
- The macOS app manages permissions (screen recording, notifications, microphone) and includes the `openclaw` CLI.
- Direct chats share the agent's `main` session by default; groups and channels get their own sessions. See [Channel routing](/channels/channel-routing).

## Core skills (enable in Settings → Skills)

Example roster for a personal-assistant workspace. These are third-party skills; swap in whichever fit your setup.

- **mcporter** - tool server runtime/CLI for managing external skill backends.
- **Peekaboo** - fast macOS screenshots with optional AI vision analysis.
- **camsnap** - capture frames, clips, or motion alerts from RTSP/ONVIF security cams and local webcams, including USB pan/tilt/zoom control.
- **oracle** - OpenAI-ready agent CLI with session replay and browser control.
- **eightctl** - control your sleep, from the terminal.
- **imsg** - send, read, stream iMessage & SMS.
- **wacli** - WhatsApp CLI: sync, search, send.
- **discord** - Discord actions: react, stickers, polls. Use `user:<id>` or `channel:<id>` targets (bare numeric ids are ambiguous).
- **gog** - Google Suite CLI: Gmail, Calendar, Drive, Contacts.
- **spotify-player** - terminal Spotify client to search/queue/control playback.
- **sag** - ElevenLabs speech with mac-style say UX; streams to speakers by default.
- **Sonos CLI** - control Sonos speakers (discover/status/playback/volume/grouping) from scripts.
- **blucli** - play, group, and automate BluOS players from scripts.
- **OpenHue CLI** - Philips Hue lighting control for scenes and automations.
- **OpenAI Whisper** - local speech-to-text for quick dictation and voicemail transcripts.
- **Gemini CLI** - Google Gemini models from the terminal for fast Q&A.
- **agent-tools** - utility toolkit for automations and helper scripts.

## Usage notes

- Prefer the `openclaw` CLI for scripting; the desktop app handles permissions.
- Run installs from the Skills tab. The install button is hidden when the required binary is already present.
- For recurring checks, you can enable a periodic automation job so the assistant can monitor inboxes and trigger camera captures. It is optional: one-time reminders can be scheduled without it — see [Automation jobs](/automation/cron-jobs).
- For browser work, use the `openclaw browser` CLI with the OpenClaw-managed browser profile. Take a `snapshot` first: actions such as `click` and `type` need a `ref` from it, not a CSS selector. Use `evaluate` for `document.querySelector`-style targeting. Add `--json` for machine-readable output. Run `openclaw browser --help` for all commands.

## Related

- [Agent workspace](/concepts/agent-workspace)
- [Agent runtime](/concepts/agent)
- [Channel routing](/channels/channel-routing)
