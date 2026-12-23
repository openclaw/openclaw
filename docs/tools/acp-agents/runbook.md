---
summary: "Day-to-day /acp flow from chat, ACP session lifecycle, and native Codex versus ACP routing"
title: "ACP agents operator runbook"
read_when:
  - You are operating /acp commands from chat
  - You need the ACP session lifecycle rules
  - You need to know when a request routes to native Codex instead of ACP
---

## Operator runbook

Quick `/acp` flow from chat:

<Steps>
  <Step title="Spawn">
    `/acp spawn claude --bind here` or
    `/acp spawn gemini --mode persistent --thread auto`.
  </Step>
  <Step title="Work">
    Continue in the bound conversation or thread.
  </Step>
  <Step title="Check state">
    `/acp status`
  </Step>
  <Step title="Tune">
    `/acp model <provider/model>`, `/acp permissions <profile>`,
    `/acp timeout <seconds>`.
  </Step>
  <Step title="Steer">
    `/acp steer tighten logging and continue`.
    The instruction runs after the current turn finishes. To redirect work in
    progress, `/acp cancel` first.
  </Step>
  <Step title="Stop">
    `/acp cancel` (current turn and waiting messages) or `/acp close`
    (session + bindings).
  </Step>
</Steps>

<AccordionGroup>
  <Accordion title="Lifecycle details">
    - One-shot sessions end when their turn finishes. Persistent sessions stay until `/acp close`.
    - Messages in a bound chat go to the ACP session until the binding is closed, detached, reset, or expired.
    - `/acp ...`, `/status`, and `/session` are never sent to the harness.
    - `/acp cancel` stops the turn and keeps the binding.
    - `/acp close` ends the session and removes the binding. The harness may keep its own history.
    - Idle processes are stopped after a while. The session stays listed in `/acp sessions`.

  </Accordion>
  <Accordion title="Native Codex routing rules">
    With the native `codex` plugin enabled, requests like these use it instead of ACP:

    - "Bind this Discord channel to Codex."
    - "Attach this chat to Codex thread `<id>`."
    - "Show Codex threads, then bind this one."

    Use ACP for Codex only when you want ACP sessions. See
    [Codex harness](/plugins/codex-harness) and its
    [support contract](/plugins/codex-harness/v1-support-contract#v1-support-contract).

  </Accordion>
  <Accordion title="Model / provider / runtime selection cheat sheet">
    - `openai/*` models: native Codex runtime for OpenAI agent turns.
    - `/codex ...`: native Codex conversation control.
    - `/acp ...` or `runtime: "acp"`: ACP.
    - Legacy Codex model refs: run `openclaw doctor --fix`.

  </Accordion>
  <Accordion title="ACP-routing natural-language triggers">
    Requests like these start an ACP session:

    - "Run this as a one-shot Claude Code ACP session and summarize the result."
    - "Use Gemini CLI for this task in a thread, then keep follow-ups in that same thread."
    - "Run Codex through ACP in a background thread."

    Codex goes through ACP only when you ask for ACP, or when the native plugin cannot do
    the task.

    `acp.dispatch.enabled=false` pauses automatic routing of thread messages. Explicit
    `sessions_spawn({ runtime: "acp" })` calls still work.

    Use a harness id such as `claude` or `gemini` as `agentId`. An OpenClaw agent id works
    only if that agent has `agents.entries.*.runtime.type="acp"`; it then runs the harness
    in `runtime.acp.agent`.

  </Accordion>
</AccordionGroup>

## Related

- [ACP agents](/tools/acp-agents)
- [ACP agents controls](/tools/acp-agents/controls)
- [ACP agents troubleshooting](/tools/acp-agents/troubleshooting)
