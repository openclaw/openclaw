---
summary: "The separate Plugin Prerelease workflow, its batching limits, and when it runs"
read_when:
  - You are running or triaging Plugin Prerelease
title: "Plugin Prerelease"
sidebarTitle: "Plugin Prerelease"
---

The separate Plugin Prerelease workflow, its batching limits, and when it runs. Part of the [Release validation workflows](../release-validation.md) index.

## Plugin Prerelease

File shards that select a built-runtime consumer prepare that runtime before starting the test runner. The target's canonical test prerequisite resolver selects the build mode; source-only shards retain their existing path. The hourly plan groups ordinary runtime consumers into fewer shards within each plugin and test configuration. It keeps the same shard sizes, the first two Boat-eligible file shards, and private QA build assignments.

Plugin batch execution preserves existing process limits when the only forwarded options are numeric `--retry` and exact-file `--exclude` selections. Codex retains at most 12 files per sequential process, including release runs with those options. Watch mode, suite-wide bail or sharding, reports, broad exclusion patterns, and other options retain their single-process semantics.

`Plugin Prerelease` is more expensive product/package coverage, so it is a separate workflow dispatched by `Full Release Validation` or by an explicit operator. Normal pull requests, `main` pushes, and standalone manual CI dispatches keep that suite off. It balances bundled plugin tests across ten generic extension shards, with dedicated file shards for Telegram and Codex. Full Release Validation also puts Knowledge in dedicated file shards, with at most 24 test files per job on each selected runtime. Generic jobs run up to two plugin config groups at a time, generally with one Vitest worker per group and a larger Node heap. Telegram shards select at most ten test files, preserving one-file Vitest processes while scheduling two processes concurrently. The combined extension matrix allows up to 36 concurrent jobs for Full Release Validation, 14 for first-attempt hourly runs configured for Boat on the canonical repository, and 12 otherwise. Dispatched extension jobs still use `ubuntu-24.04`. The release-only Docker prerelease path (enabled by the `full_release_validation` input) batches targeted Docker lanes in groups of four to avoid reserving dozens of runners for one-to-three-minute jobs. The workflow also uploads an informational `plugin-inspector-advisory` artifact from `@openclaw/plugin-inspector`; inspector findings are triage input and do not change the blocking Plugin Prerelease gate.
