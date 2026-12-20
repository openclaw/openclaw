---
summary: "Ask OpenClaw: an ordinary agent session for setup, repair and configuration questions"
read_when:
  - You finished inference setup and want OpenClaw to configure the rest
  - You want to ask OpenClaw about an alert, error or setting
  - You are looking for the old OpenClaw setup agent or `/openclaw` rescue commands
title: "Ask OpenClaw"
---

# Ask OpenClaw

Ask OpenClaw is a normal agent session that starts with a setup or repair
question. It runs on your agent, with the same tools, tool search, approvals
and transcript as every other session. Nothing about it is special apart from
the first message.

You reach it from:

- `openclaw setup` in a terminal (opens the TUI in a new session).
- `openclaw setup -m "<question>"` for one request and its answer.
- **Investigate** on a Control UI alert, update triage, and plugin help, which
  open a new chat with the question already filled in.
- `/custodian` links from native apps and `openclaw onboard`, which forward to
  model setup while no model works yet and to chat otherwise.

<Note>
OpenClaw used to ship a separate setup agent (formerly called Crestodian) with
its own chat engine, typed operations and approval prompts. It was replaced by
this ordinary session. Existing config keeps working; Doctor retires the old
`tools.openclaw` settings.
</Note>

## Inference comes first

`openclaw setup` live-tests the configured default model before it opens a
session. When the test fails:

- An interactive terminal starts guided AI setup, then opens Ask OpenClaw.
- `-m`, `--json` and other noninteractive runs exit with the reason and
  `Run openclaw onboard to connect and live-test AI first.`

`openclaw setup --json` without `-m` prints `openclaw status --json`.
`openclaw onboard --modern` is kept as an alias for the same flow.

When a Gateway is reachable, the session runs on it. Otherwise it runs locally
like `openclaw agent --local`.

## Changing config

The session changes config the way any agent does: by running
`openclaw config set`, `openclaw config unset` or `openclaw config patch`
through `exec`. Those commands validate the result before writing, and your
[exec approval policy](/tools/exec-approvals) decides whether each one needs a
yes. There is no second approval gate.

Enter secrets in the masked forms under **Settings** in the Control UI or in
`openclaw onboard`, not in chat.

Changes made by the old setup agent stay readable under **Settings → Agent
defaults → Session storage → Recent changes** (`openclaw.changes.list`).

## Explain an error without a model

When no model works, `--explain-error` explains a redacted error locally:

```bash
openclaw setup --explain-error 'OpenClaw config is invalid'
```

## Channel rescue

The `/openclaw` channel commands were removed. Use `/config`, `/model`,
`/restart` and `/plugins` from an owner chat instead. See
[slash commands](/tools/slash-commands).

## Older clients

Gateway methods from the old setup agent stay available so older apps keep
working:

- `openclaw.chat` starts or continues an ordinary session turn on the
  requester's agent, and `openclaw.chat.history` reads it back.
- `openclaw.approval.list` returns an empty list.
- `openclaw.setup.*` and `openclaw.changes.list` are unchanged.

## Examples

```bash
openclaw setup
openclaw setup -m "Why is my Telegram channel not replying?"
openclaw setup -m "Which model am I using?" --json
```

## Related

- [CLI reference](/cli)
- [Setup CLI](/cli/setup)
- [Onboarding](/cli/onboard)
- [Custodian skills](/tools/custodian-skills)
