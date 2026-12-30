---
summary: "The detect/repair contract that doctor checks and plugin health checks implement"
title: "Structured health check contract"
read_when:
  - You are writing or converting a doctor check
  - You are adding a plugin-backed health check through the plugin SDK
---

For authors of Doctor checks. You do not need this page to run Doctor.

## Structured health checks

A check has a `detect` function and an optional `repair` function. Plugins import the contract from `openclaw/plugin-sdk/health`; their checks run after the core checks.

```ts
detect(ctx, scope?) -> HealthFinding[]
repair?(ctx, findings) -> HealthRepairResult
```

- `detect()` runs in `doctor --lint` and must not change anything.
- `repair()` runs only with `doctor --fix` or `doctor --repair`. It returns `status: "repaired" | "skipped" | "failed"`; without a status, `repaired` is assumed.
- After a repair, Doctor runs `detect()` again for the repaired findings and warns if they are still there.
- A repair can receive `dryRun` and `diff` requests, and can return `diffs` (config and file edits) and `effects` (other changes, such as services or packages).

Checks with only a `run()` handler do not appear in `--lint`.

### Findings

| Field             | Purpose                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `checkId`         | Stable id for skip/only filters and CI allowlists.                                             |
| `severity`        | `info`, `warning`, or `error`.                                                                 |
| `message`         | Human-readable problem statement.                                                              |
| `path`            | Config, file, or logical path when available.                                                  |
| `line` / `column` | Source location when available.                                                                |
| `ocPath`          | Precise `oc://` address when a check can point to one.                                         |
| `fixHint`         | Concrete next step; say when no action is needed.                                              |
| `category`        | Optional `fix-now`, `recommended`, or `historical` operator priority, independent of severity. |
| `docsUrl`         | Documentation explaining the finding and its remedy.                                           |

Without a `category`, warnings and errors are shown as needing attention, and `info` as a recommendation. Use `historical` for kept recovery data that says nothing about current health.

### Model-reference retirement inventory

Bundled provider plugins can find uses of a retired model with `inspectDoctorModelReferences({ cfg, env, matches })` from the internal `openclaw/plugin-sdk/doctor-repair-runtime`. It reads config, saved sessions, and cron jobs without changing them. It returns `references` and `warnings`. Report the warnings as findings, because a store that could not be read can still contain the old model.

## Related

- [Lint and post-upgrade modes](/cli/doctor/lint)
- [Doctor CLI](/cli/doctor)
