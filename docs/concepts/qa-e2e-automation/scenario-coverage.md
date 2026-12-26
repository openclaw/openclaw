---
doc-schema-version: 1
summary: "How coverage IDs, scenario YAML, and profiles select what a QA run executes, plus the Multipass suite runner."
read_when:
  - You are choosing which scenarios a run covers
  - You need the Multipass suite lane
title: "Scenario coverage"
---

<a id="canonical-scenario-coverage" />

## Scenario coverage

The root `taxonomy.yaml` defines coverage IDs. Each YAML file under
`qa/scenarios/` maps a scenario to those IDs and declares how it runs.
`execution.channel` or `execution.channels` sets its channel requirements.
Profiles select coverage IDs or whole categories.

`qa suite`, `qa run --qa-profile`, and the channel commands such as `qa telegram`
use their default selection when you omit `--scenario`. If you pass `--scenario`,
give at least one non-empty scenario ID.

`qa coverage` shows which scenarios map to which IDs. For what actually ran, read
`qa-evidence.json`; see [QA reporting](/concepts/qa-e2e-automation/qa-reporting).

Two useful profiles:

- `qa run --qa-profile personal-agent --provider-mode mock-openai` runs the personal assistant benchmark.
- `qa run --qa-profile observability` runs the source checkout telemetry checks.

Selected scenarios run in parallel with isolated Gateway workers. `qa-channel`
defaults to concurrency 4, capped by the number of scenarios. Set
`--concurrency <count>` to change it, or `--concurrency 1` to run serially.

The command exits non-zero when any scenario fails. Pass `--allow-failures` to
keep the artifacts without a failing exit code.

## Run in a disposable Linux VM

```bash
pnpm openclaw qa suite --runner multipass --scenario channel-chat-baseline
```

This boots a fresh Multipass guest, installs dependencies, builds OpenClaw, and
runs `qa suite` there. Reports land in `.artifacts/qa-e2e/...` on the host, even
when a scenario fails.

Live runs pass env-based provider keys, the QA live provider config path, and
`CODEX_HOME` to the guest. Keep `--output-dir` relative to and under the repo root
so the guest can write to it.
