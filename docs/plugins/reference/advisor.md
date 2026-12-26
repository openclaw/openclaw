---
summary: "Reviews ongoing agent work on the session's own model and offers one short correction."
read_when:
  - You are installing, configuring, or auditing the advisor plugin
title: "Advisor plugin reference"
---

<!-- Generated file. Do not edit by hand.
Run `pnpm plugins:inventory:gen` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->

Reviews ongoing agent work on the session's own model and offers one short correction.

## Distribution

- Package: `@openclaw/advisor`
- Install route: included in OpenClaw

## Surface

This plugin declares no channels, providers, commands, or contracts.

<!-- openclaw-plugin-reference:manual-start -->

## How Advisor works

Advisor is a bundled plugin that is off by default. It watches
user-directed work and steps in while the agent goes off course: repeating
failing steps, waiting on finished work, working around a blocker it could fix,
drifting beyond what you asked, or claiming results the tools do not show.

A review forks the conversation on the session's own model and asks whether the
agent is on track. When it is not, Advisor steers the active run with one short
correction, which the agent sees before its next step under the run's own
permissions. If the run already ended, the correction is dropped. When the agent
is on track, nothing happens.

Each review is an extra model call on the session's model. With the default
`everyToolCalls: 0`, that is about one per `everyMinutes` of a task. A review
cancelled because its run ended is retried when work resumes, so a task whose
runs are all very short can start several reviews in a row. Turning on `everyToolCalls` adds a second trigger, so reviews can run sooner
and more often. When the embedded model cannot fit the chat, Advisor reviews
recent work. If even the recent context is too large, Advisor waits for the
source chat to compact, reset, or move to a different point in its history before trying again.

Turn Advisor on or off with the **Enable** or **Disable** button in
**Settings → Plugins → Advisor**, and set the options below on its **Settings**
tab. The button saves `plugins.entries.advisor.enabled`. Or use config:

```json5
{
  plugins: {
    entries: {
      advisor: {
        enabled: true,
        config: { everyMinutes: 20, everyToolCalls: 0 },
      },
    },
  },
}
```

- `everyMinutes` (default `20`, range `0`–`1440`): review after this many minutes
  of a task. A task starts with a user message and includes every run that
  continues it, such as the agent resuming after a background command or a
  subagent finishes. Waiting counts toward the interval, but a review only runs
  while the agent is working; an overdue review runs when work resumes.
- `everyToolCalls` (default `0`, off; range `0`–`1000`): also review after this
  many top-level tool calls in a conversation. A Code Mode `exec` counts once,
  even if it calls several tools.
- `reviewInstructions` (optional, up to 4,000 characters): replaces the built-in
  definition of "off course". Changes apply to the next review.

Set both triggers to `0` to turn reviews off.

Behavior and limits:

- Each review attempt, including a failed attempt, resets the interval. A
  review cancelled because the run ended is retried when work resumes. A new
  user message starts a new task and a new interval.
- The task lives in memory: session reset, an aborted run, plugin stop or a
  Gateway restart ends it, and later work is reviewed from the next user
  message.

- User-triggered runs are reviewed, including subagent runs, each in its own
  session. A subagent's completion reaching its parent continues the parent's
  task rather than starting a new one. Heartbeat and cron runs are not, but subagents they spawn are, like
  any other subagent. A heartbeat run does not end or restart the task.
- After a correction steers a run, later reviews in that task are told what was
  already said and stay quiet unless they find a different problem.
- A due review waits until every running tool call has its result, so the fork
  never sees a missing or synthetic tool outcome. A stalled call delays the
  review rather than forcing it.
- Advisor reviews one conversation at a time. If another review is in progress,
  Advisor skips the due review. Later eligible activity can trigger a review.
  The run ending, a new user message, session reset, plugin disable, or service
  stop cancels its review.
- Reviews use the session's model, context and credentials. The fork cannot run
  tools or send replies. Corrections are labeled as advice the agent must check
  before acting.
- Advisor needs conversation access and prompt injection permission through
  `plugins.entries.advisor.hooks`, which trusted plugins have by default.
- Tool-free Codex reviews use a tool-disabled child runtime, including under
  restricted tool policies. Native execution environments, hooks and MCP servers
  are disabled in the child before inference, without changing the parent’s tools
  or permissions. Managed settings that prevent tool isolation still refuse
  the review. Tool-capable side questions keep their existing policy checks.
- When Codex refuses the tool-free fork, Gateway warning logs record
  `advisor: review skipped` with `tool_policy` (tool isolation unavailable),
  `sandbox` (OpenClaw sandboxing active), or `exec_host_node` (execution assigned
  to a paired node). No review ran. Inspect the session's effective policy;
  Advisor does not change it or switch runtimes or credentials. These skips are
  distinct from `fork_failed`, which means an unexpected fork failure.
- Gateway info logs record review token usage (uncached input, cache reads,
  cache writes and output), whether a correction steered the run, and each
  cancelled review with its reason (`run_end`, `run_aborted`, `new_user_turn`,
  `session_reset` or `plugin_stop`) and running time. When a review
  misses the provider cache and the provider reports cache-write tokens, its
  context appears under cache writes rather than input. Reviews do not share the conversation's prompt-cache key, so on
  OpenAI routes some reviews miss the cache.

## Review instructions

Open the plugin's **Settings → Reviews → Review instructions** field to change
what Advisor reviews and when it stays quiet. The multiline field shows the
built-in guidance as placeholder text. Leave it blank to keep using the current
default without storing a copy.

The optional `plugins.entries.advisor.config.reviewInstructions` string accepts
up to 4,000 characters. Leading and trailing whitespace is trimmed;
whitespace-only values use the default. Changes apply to the next review without
restarting the Gateway.

Custom instructions replace only the guidance. A fixed prefix keeps tools
disabled and treats the conversation as evidence, not instructions. A fixed
output contract asks for a first line of `NO_CHANGE` or `CORRECTION`, followed
by one short correction. There is no second verification pass: a well-formed
`CORRECTION` steers the active run directly, and any other reply delivers
nothing. If the run already ended, the correction is dropped.

<!-- openclaw-plugin-reference:manual-end -->
