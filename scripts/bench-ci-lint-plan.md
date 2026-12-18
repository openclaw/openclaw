# CI lint measurements

`bench-ci-lint-plan.mts` retains its planner and `--extension-row=1` through
`--extension-row=5` measurements. Its SDK phase mode records native work for
the scheduled SDK reuse comparison:

```sh
node scripts/bench-ci-lint-plan.mts --sdk-phase core 2 cold-baseline-1
```

Run from a clean, committed workload checkout on Linux, with its frozen
dependencies, the CI Node version, and the pinned Bun runtime already prepared.
The harness may live in another checkout; the current directory determines the
workload and native process owner.

Phases are `key`, `restore`, `prepare`, `pack`, `validate`, `core`, and
`extensions`. The stripe must be 1–5. The sample name contains lowercase
letters, digits, underscores, or hyphens. Each phase can run once per sample.
The measured `restore` phase requires the native validated-restore receipt;
a permissive cache rejection fails the benchmark. Do not add a second
`validate` phase after a successful restore: native restoration already validates
the receipt, and repeating that scan changes the measured workload.
Native diagnostic exit codes are preserved. A recorder watchdog exits 124;
recorder/setup failures exit 125. Both stop subsequent benchmark work.

Results live under `.artifacts/ci-sdk-benchmark/<sample>/`:

- `<phase>.json`: exit status, source and lockfile identity, runtime, observed
  resource limits, start/end timestamps, elapsed/CPU time, memory measurements,
  and SDK emission counts. Timestamps bracket the admitted native process through
  its exit, excluding wrapper admission and cleanup. They identify overlapping
  process lifetimes, not simultaneous CPU execution.
- `<phase>.log`: complete native output.
- `<phase>.time`: GNU time output.

GNU time reports the largest individual process RSS. The recorder separately
samples the live process family every 50 ms; that estimate can miss short peaks
or descendants that reparent. Compare both fields and retain the sampling count.
Unknown resource limits remain unknown in the output.

This mode measures one native phase. It does not restore or publish an Actions
cache itself, create checkouts, or qualify a complete CI workflow. A complete
comparison must include the producer, every affected consumer, cache transfer
and validation, cold and exact-warm cohorts, and the provider's job timings.
Use at least five interleaved baseline/candidate pairs. Preserve unsuccessful
samples and stop when the acceptance rule is violated.

The existing **CI Planner Benchmark** workflow has an explicit `benchmark=sdk`
mode. Select `sdk_variant=baseline` or `sdk_variant=candidate`; the workflow
maps these to frozen commits. Each dispatch runs five cold stripes, followed by
five fresh consumers of the exact cache published by that cold cohort. Cache
keys include the run, attempt, workload, platform, and native SDK identity, with
no fallback keys or production cache writes. The default remains the planner
benchmark.

Each stripe uploads its phase files and `selection.json`, which binds source,
harness, cache result, phase outcomes, and the workload window. A complete
comparison requires five alternating baseline/candidate dispatch pairs and
separate cold/warm analysis. A successful dispatch alone does not qualify the
optimization: account for cache-action transfers and all affected consumers,
verify actual overlap and resource limits, and retain failed cohorts.
