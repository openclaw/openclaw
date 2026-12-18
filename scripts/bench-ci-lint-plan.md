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
`extensions`. The five-stripe protocol uses stripes 1–5. Companion consumer
measurements use `extensions 6` followed by `scripts 6` for central lint. The
frozen scheduled plan assigns formatting to its docs job, so central lint has
`FORMAT_CHECK=false`. `scripts` invokes
`pnpm lint --only=scripts --threads=1`, preserving the additional lint guards.
Full package-boundary measurements use `boundary-compile 1` followed by
`boundary-canary 1`, through their native package scripts with a 40-minute
phase ceiling. Both phases share a 40-minute work deadline, clipped to 50 minutes
after the first job step. The 60-minute outer job leaves nominal teardown time;
runner preparation before the first step is outside that local clock. Ordinary
diagnostics preserve the sibling measurement; recorder failures and timeouts stop
it. Cache transfer admission requires at least one remaining whole minute, rounded
down from the shared budget. Actions starts its relative timeout when the transfer
starts; the collector explicitly rejects boundary-consumer resource windows that
exceed 40 minutes. The owning CI environment must still select the full scope;
these commands do not supply changed-path selectors or qualify those consumers.
The sample name contains lowercase
letters, digits, underscores, or hyphens. Each phase can run once per sample.
The measured `restore` phase requires the native validated-restore receipt;
a permissive cache rejection fails the benchmark. Do not add a second
`validate` phase after a successful restore: native restoration already validates
the receipt, and repeating that scan changes the measured workload.
Complete captures preserve native diagnostic exit codes. A recorder watchdog
exits 124; recorder/setup failures exit 125, retaining the original exit in
`nativeStatus`. Both stop subsequent benchmark work.
Failed phases retain available counters, with unavailable timing fields set to
`null` and `captureComplete=false`; they never count as successful samples.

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

Host CPU and cgroup snapshots have separate `resourceInterval` timestamps.
That interval includes native admission and the counter reads; it is not the
GNU time interval. `resourceCaptureComplete` requires readable CPU and OOM
counters at both ends. Missing cgroup visibility does not prevent standalone
phase execution, but cannot support a qualified resource comparison. The
comparison must also check hierarchy coverage, stable limits and counter deltas.
Resource completeness is independent of native timing completeness, so failed
phases can retain usable resource evidence. Optional probe failures are reported
in `resourceFailure` without changing the native phase's outcome.

This mode measures one native phase. It does not restore or publish an Actions
cache itself, create checkouts, or qualify a complete CI workflow. A complete
comparison must include the producer, every affected consumer, cache transfer
and validation, cold and exact-warm cohorts, and the provider's job timings.
Use at least five interleaved baseline/candidate pairs. Preserve unsuccessful
samples and stop when the acceptance rule is violated.

The `sdk-roots` workflow mode captures one cold and one warm preparation for one
pinned revision per dispatch. Alternate baseline and candidate dispatches until
five complete A/B pairs are available. Each fresh runner prepares common
database types before timing and validates SDK output after each preparation.
The four phases share a 12-minute work deadline inside the 15-minute measurement
step, leaving time to preserve failed receipts and upload evidence. Swap must be
disabled either on the host or by an effective ancestor cgroup with no current
swap use.

This mode captures evidence; job success is not performance qualification.
The collector must check quota, hierarchy and limit stability, zero OOM deltas,
raw file hashes, work counts, and the declared source identities before comparing
metrics. Different SDK revisions may intentionally have different output hashes.

The existing **CI Planner Benchmark** workflow has an explicit `benchmark=sdk`
mode. Select `sdk_variant=baseline` or `sdk_variant=candidate`; the workflow
maps these to frozen commits. Each dispatch runs five cold stripes, followed by
five fresh consumers of the exact cache published by that cold cohort. Cache
keys include the run, attempt, workload, platform, and native SDK identity, with
no fallback keys or production cache writes. The default remains the planner
benchmark.

The SDK protocol uses the frozen workloads' scheduled Node 24.24.0 and Bun pins
and enables their static-evidence work. A retry requires a new dispatch; rerunning
failed jobs could otherwise detach warm consumers from their cold producer.

Before installation, each SDK job verifies its single `Runner.Worker` in the
disposable GitHub-hosted systemd unit and applies a runtime 15 GiB memory cap with
swap disabled. This keeps effective memory identical across hosted machines with
different physical RAM while preserving the native 15 GiB lint threshold. CPU
controls stay unchanged. Original settings are recorded before mutation and
restored after measurement; unknown ownership, a tighter existing cap, memory
pressure, mismatched readback, or changed settings fail the job. Uncapped runs
must not be mixed into this comparison.

The workflow starts a bounded `--sdk-window watch <sample>` monitor and waits
for its ready acknowledgment before measuring. It follows the verified
`Runner.Worker` process family across shell and cache-action steps, then stops
through private local IPC. `window.json` records sampled process/family RSS,
observed pinned cache clients, sampling gaps, and whole-host CPU deltas. Host CPU
includes VM background work. A 50 ms sampling interval can miss short peaks or
reparented processes; shared pages can contribute to multiple RSS values. The
monitor records its own CPU overhead separately. No cgroup limits are changed.

After stopping the window, `--sdk-output` reads the native artifact owner's
declaration hashes. These hashes establish output equivalence without adding
another validation scan to the measured window.

Each stripe uploads its phase files and `selection.json`, which binds source,
harness, cache result, phase outcomes, and the workload window. A complete
comparison requires five alternating baseline/candidate dispatch pairs and
separate cold/warm analysis. A successful dispatch alone does not qualify the
optimization: account for cache-action transfers and all affected consumers,
verify actual overlap and resource limits, and retain failed cohorts.

Collect a downloaded run with explicit expected custody:

```sh
node scripts/bench-ci-lint-plan.mts --sdk-report <artifact-directory> <run-id> <attempt> <workload-sha> <harness-sha> <baseline|candidate>
```

The report requires all ten successful artifacts, a cold producer, exact warm
restores, matching output hashes, and actual five-way native-process overlap.
It verifies the raw log/time byte counts and hashes, then reparses their counters
against the recorded phase metrics. Cache-client observations establish resource
membership, not exact transfer times. Reuse requires the isolated exact key,
sole cold writer, validated native restore, and matching outputs. Every cold
miss must record its compilation.
It sums CPU and worker time and takes RSS maxima; it always reports
`qualified=false` because one run cannot establish the paired performance gate.
Compare at least five interleaved pairs using median, p95, and spread. Cold must
reduce duplicate compilation and total cost while holding feedback latency,
CPU, and memory; exact warm must add no compilation and hold those metrics.
Any 20% regression stops the trial. The central lint and full package-boundary
consumers still need evidence before claiming a whole-CI improvement.
