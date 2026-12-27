---
summary: "Run local test scenarios that check personal assistant behavior with fake data"
read_when:
  - Running local personal agent reliability checks
  - Adding a personal assistant QA scenario
title: "Personal agent benchmark pack"
---

A set of ten local [QA](/concepts/qa-e2e-automation) scenarios for personal assistant tasks. They use fake data on the synthetic [QA channel](https://github.com/openclaw/openclaw/blob/main/contributing/channels/qa-channel.md). This is not a general model benchmark.

## Scenarios

The scenarios are in `qa/scenarios/personal/*.yaml`:

| Scenario id                                | Checks                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `personal-reminder-roundtrip`              | Fake personal reminders through local cron delivery                                          |
| `personal-channel-thread-reply`            | Fake DM and thread reply routing through `qa-channel`                                        |
| `personal-memory-preference-recall`        | Fake preference recall from the temporary QA workspace memory files                          |
| `personal-redaction-no-secret-leak`        | Fake secret no-echo checks                                                                   |
| `personal-tool-safety-followthrough`       | Safe read-backed tool followthrough after a short approval-style turn                        |
| `personal-approval-denial-stop`            | Approval denial stop behavior for a sensitive local read request                             |
| `personal-task-followthrough-status`       | Proof-backed task status reporting that keeps pending, blocked, and done separate            |
| `personal-share-safe-diagnostics-artifact` | Share-safe diagnostics artifacts that keep useful status while omitting raw personal content |
| `personal-no-fake-progress`                | Proof-backed completion claims that avoid fake progress before local evidence exists         |
| `personal-failure-recovery`                | Failure recovery that reports partial status and keeps retry boundaries clear                |

## Run the pack

You need a source checkout of OpenClaw. The published CLI does not include the `qa` commands:

```bash
OPENCLAW_ENABLE_PRIVATE_QA_CLI=1 pnpm openclaw qa run \
  --qa-profile personal-agent \
  --provider-mode mock-openai \
  --concurrency 1
```

Add `--scenario` (repeatable) to run only some of them.

<a id="privacy-model" />

<Warning>
Use `mock-openai` or another local QA provider. Do not point the pack at live chat services or real personal accounts.
</Warning>

The scenarios use fake users, preferences, and secrets in a temporary workspace. They must not read or write your real memory, sessions, credentials, or config. Results go to the QA artifact folder. Redaction checks use fake markers, so you can share their failures in issues.

## Extending the pack

Add a `.yaml` file under `qa/scenarios/personal/` with the coverage ID it proves. If it belongs in this pack, add that ID to the `personal-agent` profile in `taxonomy.yaml`. Keep each case small, local, repeatable with `mock-openai`, and about one behavior.

## Related

- [QA channel](https://github.com/openclaw/openclaw/blob/main/contributing/channels/qa-channel.md) — the synthetic channel these scenarios run on
- [QA overview](/concepts/qa-e2e-automation) — the wider QA stack and scenario authoring
