---
doc-schema-version: 1
summary: "Overview of automation mechanisms: automations, hooks, standing orders, and workflows"
read_when:
  - Deciding how to automate work with OpenClaw
  - Choosing between automations, hooks, and standing orders
  - Looking for the right automation entry point
title: "Automation"
---

OpenClaw can run work on a schedule, react to events, and follow standing
instructions. Use this page to pick the right mechanism.

## Quick decision guide

```mermaid
flowchart TD
    START([What do you need?]) --> Q1{Schedule work?}
    START --> Q3{Orchestrate multi-step flows?}
    START --> Q4{React to lifecycle events?}
    START --> Q5{Give the agent persistent instructions?}

    Q1 -->|Yes| CRON["Automations"]

    Q3 -->|Yes| FLOW[Lobster]
    Q4 -->|Yes| HOOKS[Hooks]
    Q5 -->|Yes| SO[Standing Orders]
```

| Use case                                  | Recommended                                | Why                                                    |
| ----------------------------------------- | ------------------------------------------ | ------------------------------------------------------ |
| Send daily report at 9 AM sharp           | Automations                                | Exact timing, isolated execution                       |
| Remind me in 20 minutes                   | Automations                                | One-shot with precise timing (`--at`)                  |
| Run weekly deep analysis                  | Automations                                | Standalone task, can use different model               |
| Check inbox every 30 min                  | Automations                                | Independent recurring schedule and job history         |
| Trigger safely on new IMAP email          | IMAP plugin                                | Sender-gated isolated reader sessions                  |
| Monitor calendar for upcoming events      | Automations                                | Explicit recurring schedule and delivery policy        |
| Surface ambient main-session updates      | Automations                                | Editable monitoring jobs with quiet results            |
| Run a script on session reset             | Hooks                                      | Internal `HOOK.md` scripts react to lifecycle events   |
| Trigger an agent from an external service | [Webhooks](/automation/cron-jobs#webhooks) | Authenticated HTTP ingress, not an internal event hook |
| Execute code on every tool call           | Plugin hooks                               | Typed `api.on(...)` handlers can intercept tool calls  |
| Always check compliance before replying   | Standing Orders                            | Injected into every session automatically              |

<a id="scheduled-tasks-cron-vs-heartbeat" />

<a id="automations-vs-heartbeat" />

### Periodic monitoring

Use `activeHours` and `idleOnly` when a check should respect quiet hours and
foreground work. Use scratch for a small checklist and `NO_REPLY` when nothing needs
attention. Existing heartbeat monitors migrate through [Doctor](/gateway/heartbeat).

## Core concepts

### Automations

Automations are OpenClaw's built-in scheduler for one-shot reminders, recurring
intervals, and cron expressions. A job wakes the agent at the right time and can
deliver output to a chat channel or webhook endpoint.

See [Automations](/automation/cron-jobs).

### Background execution and workflows

Use [Sub-agents](/tools/subagents) to launch and wait for delegated runs and
[ACP](/tools/acp-agents) for coding harness sessions. Check scheduled work in
automation run history.

[Lobster](/tools/lobster) runs local pipelines with resumable approvals.
[Gateway HTTP hooks](/automation/cron-jobs#webhooks) let external services trigger
work.

### Standing orders

Standing orders grant the agent permanent operating authority for defined programs. They live in workspace files (typically `AGENTS.md`) and are injected into every session.

See [Standing Orders](/automation/standing-orders).

### Hooks

Internal hooks are event-driven scripts triggered by agent lifecycle events
(`/new`, `/reset`, `/stop`), session compaction, gateway startup, and message
flow. They are discovered from hook directories and managed with
`openclaw hooks`. For in-process tool-call interception, use
[Plugin hooks](/plugins/hooks).

See [Hooks](/automation/hooks).

### Heartbeat

Setup adds one disabled **Proactive check** automation. See
[First setup](/gateway/heartbeat#first-setup) to turn it on.

<a id="how-they-work-together" />
<a id="retired-inferred-commitments" />

OpenClaw does not create follow-ups from your conversations on its own. The agent may
[suggest reminders](/automation/cron-jobs/how-it-works#suggested-reminders), and saves only
the ones you choose. You can also ask for an [automation](/automation/cron-jobs).

## Related

- [Automations](/automation/cron-jobs) — precise scheduling and one-shot reminders
- [IMAP email trigger](/automation/imap) — sender-gated inbound email and isolated reader sessions
- [MCP Events](/automation/mcp-events) — subscribed events, signed callbacks, and Automation runs
- [Hooks](/automation/hooks) — event-driven lifecycle scripts
- [Plugin hooks](/plugins/hooks) — in-process tool, prompt, message, and lifecycle hooks
- [Standing Orders](/automation/standing-orders) — persistent agent instructions
- [Heartbeat migration](/gateway/heartbeat) — convert periodic monitoring to editable jobs
- [Configuration Reference](/gateway/configuration-reference) — all config keys
