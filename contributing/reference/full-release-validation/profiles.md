---
doc-schema-version: 1
summary: "Release profile coverage, full-only additions, and the focused rerun handles and suite filters"
title: "Release profiles and focused reruns"
read_when:
  - Comparing beta, stable, and full profile coverage
  - Picking a focused rerun_group or suite filter
---

## Release profiles

QA Lab’s `extensions/qa-lab/src/release-profiles.ts` selects release coverage. The beta and stable profiles include the matching `taxonomy.yaml` evidence partition. Canonical extended-stable branches use stable across both phases. The live, repository, and Docker partitions use dedicated runners; they are not duplicated inside taxonomy shards. `full` is an explicit provider sweep, not a substitute for stable profile evidence. The
bounded standard beta gate described in [Extended-stable and changelog-only
validation](extended-stable.md) also selects npm-focused CI and
defers performance and Telegram confidence. Plugin Prerelease, install smoke,
package acceptance, and QA parity remain selected. Stable and full profiles always run exhaustive
repo/live E2E, Docker release-path, and QA-live soak coverage. The beta profile
adds those lanes only with `run_release_soak=true`, an explicit `qa-live`
controller retry, or the direct child's manual `qa` aggregate. Package
Acceptance supplies the standard package Telegram E2E when selected; beta
`all` without soak defers it to confidence work.

| Profile  | Intended use                      | Included live/provider coverage                                                                                                                                                                            |
| -------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beta`   | Fastest release-critical smoke.   | OpenAI/core live path, Docker live models for OpenAI, native gateway core, native OpenAI gateway profile, native OpenAI plugin, and Docker live gateway OpenAI.                                            |
| `stable` | Default release approval profile. | `beta` plus Anthropic smoke, Google, MiniMax, backend, native live test harness, Docker live CLI backend, Docker ACP bind, Docker Codex harness, Docker subagent-announce, and an OpenCode Go smoke shard. |
| `full`   | Broad provider sweep.             | Broad providers, plugin live shards, and media live shards; replaces stable-only smoke scenarios with wider checks.                                                                                        |

## Full-only additions

These suites are skipped by `stable` and included by `full`:

| Area                             | Full-only coverage                                                                                                          |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Docker live models               | OpenCode Go, OpenRouter, xAI, Z.ai, and Fireworks.                                                                          |
| Docker live gateway              | Additional providers split into DeepSeek/Fireworks, OpenCode Go/OpenRouter, and xAI/Z.ai shards.                            |
| Native gateway provider profiles | Full Anthropic Opus and Sonnet/Haiku shards, Fireworks, DeepSeek, full OpenCode Go model shards, OpenRouter, xAI, and Z.ai. |
| Native plugin live shards        | Plugins A-K, L-N, O-Z other, Moonshot, and xAI.                                                                             |
| Native media live shards         | Audio, Google music, MiniMax music, and video groups A-D.                                                                   |

`stable` includes `native-live-src-gateway-profiles-anthropic-smoke` and
`native-live-src-gateway-profiles-opencode-go-smoke`; `full` uses the broader
Anthropic and OpenCode Go model shards instead. Focused reruns can still use the
aggregate `native-live-src-gateway-profiles-anthropic` or
`native-live-src-gateway-profiles-opencode-go` handles.

When repo/live coverage is selected, every profile also runs `live-cache`:
stored provider floors, transport-prefix assertions, and live agent scenarios for
Anthropic Messages and OpenAI Responses. The transport scenario also selects
OpenRouter when its credential is present. The agent scenario forces full-history
requests and rehydrates persisted prompt state; it does not restart a Gateway
process or cover retained HTTP continuation requests.
This is included in default stable/full validation; beta without soak retains
its deferred repo/live coverage. See
[Prompt-cache regression coverage](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing/suites.md#prompt-cache-regression-coverage)
for commands, estimated cost, and the distinction from offline admitted-agent
and authenticated Gateway chat/subagent-completion coverage with an in-process server
stop/start.

## Focused reruns

Use `rerun_group` to avoid repeating unrelated release boxes:

| Handle              | Scope                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `all`               | Profile-selected qualification; standard beta without soak uses `npm-beta-v1`; regular stable uses `npm-stable-v1`, which defers native apps except macOS Swift.      |
| `ci`                | Manual full CI child only.                                                                                                                                            |
| `plugin-prerelease` | Plugin Prerelease child only.                                                                                                                                         |
| `install-smoke`     | Install Smoke through release checks.                                                                                                                                 |
| `cross-os`          | Cross-OS release checks.                                                                                                                                              |
| `windows-node`      | Candidate package with stable/prerelease Windows-node release artifacts and pinned main source.                                                                       |
| `qa-suites`         | QA Lab repository and live scenarios.                                                                                                                                 |
| `qa-docker`         | QA Lab Docker release-path scenarios against the release candidate.                                                                                                   |
| `package`           | Package Acceptance.                                                                                                                                                   |
| `qualified-package` | Focused qualified-candidate smoke: fresh packaged onboarding with a real agent turn, captured upgrade-survivor baselines, and offline plugin install/update coverage. |
| `qa-parity`         | QA parity, runtime-pair/restart, and runtime tool coverage.                                                                                                           |
| `qa-live`           | QA live Matrix, Buzz, and Telegram plus gated Discord, WhatsApp, and Slack lanes when enabled.                                                                        |
| `npm-telegram`      | Published-package Telegram E2E; requires `release_package_spec` or `npm_telegram_package_spec`.                                                                       |
| `performance`       | Product performance evidence only.                                                                                                                                    |

Use `scenario_filter` with `rerun_group=qa-suites` when one live suite failed.
The former `release-checks` aggregate retry handle is invalid. It silently
expanded to every release-check lane, including package and Docker setup. Pick
one concrete group after classifying the failed surface.
The umbrella/controller also rejects `qa`; direct `OpenClaw Release Checks`
dispatches may use it only as a deliberate manual aggregate of `qa-parity` and
`qa-live`. `scenario_filter` values must match their owning group; cross-OS
filters are also accepted for `all`.
Mismatches fail before scheduling and never widen to an unfiltered run.
With `rerun_group=qa-suites`, the filter is a comma-separated list of QA Lab
scenario ids, for example `live-cache`, `live-models-openai-docker`,
`openshell-e2e`, or `repo-e2e-ui-1,repo-e2e-ui-2`. Listed scenarios run even when
the release profile would not select them. Unknown ids fail before any suite runs.

For a focused QA transport rerun, set `rerun_group=qa-live` and use the
standard selector `qa-live-matrix`, `qa-live-buzz`, `qa-live-telegram`,
`qa-live-discord`, `qa-live-whatsapp`, or `qa-live-slack`.

Use `cross_os_suite_filter` with `rerun_group=cross-os` when one cross-OS lane
failed. The filter accepts comma-separated OS ids, suite ids, or OS/suite pairs,
for example `windows/packaged-upgrade`, `windows`, or `packaged-fresh`.
All-group runs must keep every OS/suite pair: `-f cross_os_suite_filter=ubuntu,windows,macos`
or `packaged-fresh,installer-fresh,packaged-upgrade` are accepted, while any all-group
filter that omits one of the nine Linux/Windows/macOS install and upgrade pairs is
rejected before scheduling. All selected cross-OS outcomes block on failure. Every
all-group run must retain all nine install/upgrade combinations; these cannot be
waived. Only exact failed live-provider or Telegram leaves may use the
[release-tooling policy](evidence.md#release-tooling-waivers).
Publication always requires successful FRV. Stable publication also requires
stable/full evidence, soak, and blocking performance.

Skipped or deferred attempts are never reported as passed. When
`scenario_filter` explicitly requests a gated QA live lane such as Discord,
WhatsApp, or Slack, the matching `OPENCLAW_RELEASE_QA_*_LIVE_CI_ENABLED` repo
variable must be enabled; otherwise input capture fails instead of silently skipping the lane.
Use controller groups `qa-parity` or `qa-live` for fresh QA evidence. A direct
manual `OpenClaw Release Checks` dispatch may use `qa` to aggregate both.
