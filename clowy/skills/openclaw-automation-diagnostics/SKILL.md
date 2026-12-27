---
name: openclaw-automation-diagnostics
description: When an OpenClaw heartbeat or scheduled job fails, or a named monitor must be found and triggered, inspect evidence, repair safely, verify a run.
---

# OpenClaw automation diagnostics

Use this workflow when a heartbeat or scheduled automation reports errors, skips, or silent delivery.

1. Resolve a named job before running it, because a request such as "trigger the Workflow Monitor" may name something that exists under no such label. Search every registry a job can live in: scheduler jobs (`openclaw automations list --all`, disabled included), workspace scripts and skills, n8n workflows (`/api/v1/workflows`), and GitHub Actions workflows in the repos actually in scope. Match only on names and paths you read. A zero-hit search across those registries is a complete, reportable result; do not conclude absence from one registry while others were unchecked. Never fire a candidate to find out what it is, since jobs such as a PR reviewer post comments or send messages as a side effect. If nothing matches, report the registries searched and name the one or two closest candidates with id, schedule and last status, then let the owner pick; run immediately once they name one.

2. Separate heartbeat configuration, live heartbeat sessions, and recurring scheduler jobs, because an agent's heartbeat can be configured without having a recent run, while a scheduler status or another agent's job proves neither. Treat automation inventory and get results as caller-scoped unless their response explicitly establishes broader scope; a missing foreign job is not proof of global absence. For gateway-wide existence or health, use the authorized gateway CLI (`openclaw automations list --json` and `openclaw automations show <job-id>`) or the Control UI, and record the scope and evidence source.
   - For a question about whether an agent heartbeat is active, inspect the exact `agents.defaults.heartbeat` configuration and use `session_status` on that agent's heartbeat session key; report configured model separately from session activity, and do not claim a recent execution unless the run history or logs identify it.
   - Inspect automation `status` for scheduler/trigger health, then list jobs with disabled jobs included and identify the matching agent/job rather than using another agent's job as evidence. Record enabled state, lastRunStatus, lastRunError, delivery status, and next run.

3. Inspect the failing job before changing it, because the remediation depends on whether the failure is in trigger evaluation, the agent turn, delivery, model routing, or session binding.
   - Use automations action \"get\" with the current job id.
   - Use automations action \"runs\" with the job id and a small limit. For fired alerts, inspect `delivery.intended`, `delivery.resolved`, `fallbackUsed`, and the resolved destination, because `delivered=true` can mean only that fallback delivery succeeded after the configured channel failed to resolve; claim the intended channel only when the resolved delivery confirms it.
   - Record the job's model override and the provider/model named in its error before editing, because a run can fail from provider cooldown or quota exhaustion even when the global fallback is available.
   - For `Automation candidate is incompatible with its recorded inference account and route`, compare the candidate provider with the persisted `inferenceBinding` in the job record, because a job-level model override cannot silently replace its account. Use the supported OpenClaw update to explicitly select a compatible stored `provider/model@profile`; credentialless local models need an authorized unbound/native route in the correct agent scope, not a guessed profile or a cross-agent move. Verify the resulting binding and run history before declaring the repair complete.
   - For model-routing failures, compare the exact configured provider base URL and model ID with a live read-only health/model-list check at that endpoint, because a reachable Ollama service on another port or with other installed model names does not satisfy the configured route. For heartbeats, do not infer the route actually used from the configured heartbeat model or a successful final run alone: inspect automations `runs`, correlate its runId/time with `journalctl --user -u openclaw-gateway.service --since <time>` entries for `provider-error`, `model-fallback/decision`, `context_overflow`, provider, and model. Record the requested route, each failed candidate/reason, and the candidate that ultimately succeeded; distinguish provider fallback from a stale or separate session fallback chain. Change routing only after that trace proves the cause.
   - Treat \"ReferenceError: exec is not defined\" in a Code Mode trigger as a missing scheduled-tool allowlist, not as a helper-script failure.
   - Treat \"Session binding owner changed\" as a session/channel routing conflict, not as a Telegram credential failure.
   - Treat \"requests-in-flight\" as a skipped overlap; do not count it as a trigger or delivery success.
   - For the managed Memory Dreaming Promotion job, if cloud-model rate limits cause failure, route only that job to an already registered local model \"a local model registered for that agent\" with automations action \"update\"; preserve its declaration, schedule, thresholds, tools, and delivery settings. This avoids changing the normal chat route.
   - After a successful Dreaming run, inspect the deep report and MEMORY.md diff: zero candidates is a successful no-op, while promotions require review of the resulting entries and provenance.

4. Repair Code Mode trigger permissions in the job declaration, because scheduled trigger runtimes do not inherit the interactive tool catalog automatically.
   - Preserve the trigger script and add \"exec\" to the job payload toolsAllow using automations action \"update\".
   - Keep the trigger stdout machine-readable: exactly one JSON object with fields such as fire, state, and message.
   - Parse nested tool wrappers recursively in the trigger; inspect strings, stdout, output, text, content, result, data, structuredContent, aggregated_output, formatted_output, value, payload, items, and messages, then try embedded JSON objects.

5. Make a heartbeat channel-independent when Telegram session binding is the failure, because health checks should not depend on a messaging session.
   - Use the gateway configuration schema lookup for agents.defaults.heartbeat.
   - Set agents.defaults.heartbeat.target to \"none\" and isolatedSession to true through the supported OpenClaw config tool.
   - Do not change Telegram credentials, pairing policy, or channel configuration.

6. Force one test run only after the repair, because a local helper run does not prove the scheduler uses the embedded trigger.
   - Use automations action \"run\" with runMode=\"force\".
   - Inspect the matching run with automations action \"runs\".
   - Accept a silent result as success only when status is ok/succeeded and delivery suppression is intentional; do not fabricate a notification.
   - If the run is skipped for requests-in-flight, retry later rather than declaring success or failure of the heartbeat logic.

7. Verify the schedule state afterward, because an otherwise successful manual run does not prove future scheduling is enabled.
   - Re-list jobs and confirm enabled=true, consecutive errors reset or absent, a future nextRunAt exists, and the last run has the expected status.
   - Keep the block watcher, miner check, and heartbeat independent; repair only the failing class.

8. Record the result without secrets, because automation evidence is useful but tokens, private keys, and raw credentials must never enter logs or notes.
   - Save context, evidence, decision, verification, and open tasks in the workspace memory/ and relevant Obsidian note.

Standing preferences: preserve schedules and delivery policies unless explicitly changed, keep heartbeat delivery channel-independent when requested, never send a test notification just to prove a silent heartbeat, and do not merge repository branches.
