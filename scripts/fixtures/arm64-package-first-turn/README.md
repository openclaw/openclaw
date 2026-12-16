# ARM64 installed-package first turn

This branch runs one **fifth-fix pre-chat script diagnostic** using the signed
`c4da6fe3193cc18fb60bffea048782d29f6886f5` partial collector and package artifact
`17027566968`, copied exactly from the sealed `41a34cb0143b9868ba5eb9017a570f1bad8a04aa` candidate.
The package source is `96f801ec04d9ee392a91c74a353da2f2f5f9d321`; no package is rebuilt. The workflow passes `--prechat-report`; without that
argument, the original first-chat, picker and soak route below remains available.
This diagnostic stops after readiness, the normal authenticated control
connection and one report. It never calls `chat.send` and is not an acceptance run.

The new columns are `scriptEnum` and `scriptMatchEnum`: 0 means unknown, 1
means one eligible physical-script candidate, and 2 means ambiguous. The frozen
`worker-script-map.json` lists public paths for the enums. Only included, clean
isolate rows receive this classification; omitted workers stay unattributed.

The generator executes the exact hash-verified public `runtime-process-manifest.ts`
and `worker-diagnostic-script.ts` from the package commit. Its only adaptations
resolve the in-memory manifest import and select the Linux branch during local
preparation. Qualified plugin suffixes, explicit aliases, sealed basenames and
15-character fallback names use the original naming function. Physical path
collisions stay ambiguous. This is a source-qualified inference from a native
worker name, not an observed raw worker URL. Arbitrary explicit name overrides
cannot establish a script. The inspected bundled `memory-files` override at
`extensions/memory-core/src/memory/local-file-watcher.ts:54` remains unknown.

Before Gateway launch, preparation verifies that eligible paths resolve to
regular files inside the installed package and records their enum, size and
SHA-256. A unique name whose candidate is absent remains unknown. Ambiguous
names are never narrowed merely because a candidate is absent. The main launcher
and unique `shared-worker-h` candidate must exist or preparation fails.
Regenerate with exact Node 24.22.1 in a checkout containing the frozen Git objects:

```sh
node scripts/fixtures/arm64-package-first-turn/generate-worker-script-map.mjs \
  scripts/fixtures/arm64-package-first-turn/worker-script-map.json
```

No diagnostics RPC is sent. At this source, `diagnostics.lanes` reports aggregated
script counts without thread IDs. `diagnostics.stability` exposes cached memory
samples with thread IDs, but drops the event uptime; wall-clock timestamps and
sample age at publication cannot establish the required bounded monotonic age
at this request. The default-enabled recorder is left unchanged. No background
instrumentation, GC, full heap snapshot or first-chat control is added.

The host binds the admitted Gateway's host PID, namespace PID and birth tick,
service cgroup, singleton affinity and unique listening socket. It opens a pidfd,
rechecks that binding, and sends **SIGWINCH once through the pidfd**. SIGUSR2 is
the product restart signal and is not used. Stdin is closed; there is no TTY.
The fixed native report flags are applied only to the Gateway launch. The exact
`NODE_OPTIONS=--report-exclude-env --report-exclude-network` setting propagates
exclusions to workers that preserve the environment, even if they reset
`execArgv`; no product module is preloaded. The packaged state-lease heartbeat
deliberately uses `env: {}` and loses those flags. Node's native report reads the
process environment through `uv_os_environ`, so even that worker's report can
contain nonempty environment and network sections. The product environment is
not modified to accommodate the collector.

A harmless five-isolate signal probe runs on the exact installed Node 24.22.1
before Gateway launch. It includes inherited and empty environments, nested
`SHARE_ENV`, and a clean descendant of the empty-env worker. It verifies the
nonempty synthetic sentinel is omitted, the main-row privacy refusal, and the
private file contract. Linux must exercise pidfd signaling. Node's `--report-compact` compacts the
outer report, but its native `GetNodeReport` hardcodes pretty formatting for nested
workers. Both forms remain inside the same 8 MiB read limit and 10-second capture
deadline. See [Node's report implementation](https://github.com/nodejs/node/blob/v24.22.1/src/node_report.cc).

Raw reports are written with umask 077 into a fresh UID-1000-owned 0700 directory
outside `.artifacts`. They are never logged or uploaded. The recursive projection
allows only numeric heap fields, numeric Node thread/parent IDs and fixed worker
role enums (unknown = 0). The main report must exclude environment and network
sections. After owner-bound Docker inspection proves `NetworkMode=none`, a worker
with either section has its **entire measurement row omitted**; the section's
contents are never inspected or exported by the collector. Clean siblings and
descendants remain eligible. Every visited isolate still has to pass identity,
shape, numeric-field and recursion bounds. A clean descendant's `parentThreadId`
can reference an omitted row; the collector does not invent a different parent.
Raw data is unlinked after container quiescence and again by the
outer cleanup owner on failure. Uploads name only the two sanitized result files.
Ordinary SIGTERM enters that bounded cleanup; SIGKILL or runner loss cannot
guarantee deletion, but neither adds the private directory to an upload path.
Missing, malformed, oversized, late or wrongly bound reports fail the diagnostic;
OOM stops the fixture without sending chat.

`javascriptHeap.totalCommittedMemory` is V8's `total_physical_size`, collected for
the qualified main isolate and clean nested workers returned in this process's report. It
does not cover separate Node processes. Node thread IDs are not native OS TIDs.
The receipt records Gateway `Pss_Anon` (KiB) immediately before the signal and
after parsing, plus cgroup counters, so report-induced allocation remains visible.
`observedCommittedBytes` is only the included rows' subtotal. `coverage` explicitly
reports `full` or `partial`, with `omittedIsolates` and numeric `omissionReasons`
(6 = environment, 7 = network). A worker with both sections increments both reason
counts but is omitted once. Partial success provides no heap attribution for the
omitted isolates. Even full coverage only describes the native report's returned
isolates. The subtotal and process PSS are different accounting views; their
difference is not an attribution of the remainder to a specific allocator.
Workers may appear or exit during capture; this is not a simultaneous heap census.

Failures additionally record numeric `failure.stage` and `failure.reason`, defined
by `Stage` and `Reason` in `prechat_report.py`. These distinguish file custody,
report shape/privacy, PID/listener binding, timeout and OOM guards without copying
exception messages or report contents. For example, stage 9/reason 6 means the
sanitizer rejected an environment section; stage 8/reason 14 means the file mode
failed before parsing.

[Run 49847715375](https://github.com/openclaw/openclaw/actions/runs/49847715375)
used the previous strict collector at `beb7e8ad` and returned only `ValueError`.
Its precise failed guard cannot be recovered from that receipt. Sampled and final
cgroup OOM counters were zero, but later Docker inspection recorded OOMKilled and
exit 137. It produced no qualified heap rows. The reproduced empty-worker report
explains a collector incompatibility; it does not retrospectively prove that
run's exact failure or OOM cause.

One credential-free synthetic check for [#192547](https://github.com/openclaw/openclaw/issues/192547).
The branch-only `arm64-package-first-turn` performance mode schedules one standard
GitHub-hosted ARM64 job. It consumes the exact existing CI package recorded in
`candidate.json`; it does not build or publish another OpenClaw package.
`artifactDigest` identifies the ZIP through the GitHub artifact API; `tgzSha256`
is the locally measured digest of its npm tarball.

The consumer installs that tarball with normal npm lifecycle scripts and optional
dependencies into a pinned Node 24.22.1 Linux ARM64 image. Installed build-info,
UI, plugin/worker files, package resolution, native fs-safe, UID 1000, version and
help must qualify before the product starts. This is an npm installation, not the
stock OpenClaw OCI image or its pruned pnpm layout.

The product has no probe preload, source overlay or heap hook. The controller and
Responses mock run in the controller cgroup; Gateway descendants run in the
service cgroup. Their common outer limit is 1 GiB, the service limit is 768 MiB,
and both swap limits are zero. The outer and service CPU quotas are one CPU. The
container and external sampler share one selected CPU. The runner can have more
CPUs. The Gateway launcher uses V8 old/semi-space limits of 256/4 MiB; that does
not claim every worker inherits those flags.

The fixed sequence is fresh state, Gateway readiness, authenticated WebSocket
connection, correlated chat acknowledgement, correlated successful `agent.wait`,
persisted exact `ARM_CA4_EXPECTED_REPLY`, default UI HTML, configured model picker
with `refresh:false`, then twelve successful health checks over at least 60 seconds.
The listener's host PID, namespace PID and start tick must match a sampled
ready/chat listener and remain identical throughout that soak. Samples must reach
both soak boundaries within one second, with no gap above 1.5 seconds. The same mock must observe Responses requests only, all
selecting the configured model, with no global or automatic response fallback.

This preserves the original synthetic configuration: `openai/gpt-5.4-mini`, a
localhost provider URL, explicit model rows, the OpenClaw agent runtime, SSE and
disabled OpenAI WebSocket warmup. Default UI and normal plugin discovery remain
enabled. The custom URL selects OpenAI's static catalog fallback. The check does
**not** cover official account discovery, real credentials or live inference and
cannot satisfy the issue's real-provider acceptance rule.

The harness stops on OOM counters or an outer kernel peak above 928 MiB. A passing
synthetic result also requires the final cgroup snapshot, no swap, normal container
exit, all functional gates and verified cleanup. RSS is sampled every 250 ms;
`memory.peak` is the kernel's charged-memory high-water mark. CPU counters report
the delta from the first sample to the final snapshot. Fresh process/state does
not mean cold host filesystem caches. A single sample does not establish a
performance improvement or equivalence to the older OCI trial.

`measurement.json` and `summary.json` contain source identities, fixed lifecycle
labels, synthetic route results and numeric process/resource observations. Raw
arguments, environments, provider bodies, private paths and product logs are not
exported. Only these two files are uploaded by the workflow. There is no release,
shared report publication or credential hydration.

The controller derives from the original synthetic fixture SHA-256
`20e4f56932fb1f2d485793bb81c377540655d0f577366f6a8f7090e88666f655`;
the external host sampler derives from
`3eaaa0f9cb56eea40547575f4fca95f0355e1de5affc5b1163895c25fd770947`.
Changes adapt the npm entrypoint, add the run-ID and process-birth gates, enforce
singleton placement, collect CPU counters and verify owned cleanup. Public
WebSocket/protocol helpers come from the workflow checkout. The mock is the
public source SHA-256
`4362025583deb36dc520dfedd7b9e0f093301a276a6244beb47112103be8c34c`
with the original three fixture-only edits: catalog counter initialization and
increment, and the selected catalog model ID. Its transformed SHA-256 is
`74c7fadbd22c65b719e54cd6924ee178d428b2c165b0f90bf0413bc52c45871e`.
Only the external fixtures are bundled using installed esbuild 0.28.2 and
ws 8.23.0. No bundled dependency source is committed.

This run qualifies the exact merged package source
`96f801ec04d9ee392a91c74a353da2f2f5f9d321` after
[#225090](https://github.com/openclaw/openclaw/pull/225090). All five required
fix commits are recorded in `candidate.json`. The default original-order fixture
derives from signed `8169859dc6d500c3a05ca4c8c7ef92c851f16205`; the optional
diagnostic takes the separate pre-chat path above. Intervening changes beyond the earlier
`ffcdbb337befb7e64fef3fa23a34d81d2e8ab47d` package prevent this single run from
isolating any individual fix's performance effect.

The existing external sampler additionally retains the first positive command
classification for each observed host PID and process birth: command enum `21`
means the exact installed `update plugins` invocation; the SQLite flag means
the adjacent readonly-child and `session` arguments were sampled. Missing or
truncated arguments remain unknown. No raw arguments are retained. These samples
identify processes, not the operation they were performing when memory peaked.

After an observed OOM, the original scoped kernel collector is adapted to query
only the same boot and workload interval. It separates triggering and victim
cgroups and exports only allowlisted victim fields. A PID association with a
recent process sample remains a sampled association: the kernel record supplies
no process birth. Missing journal access or rows remain unknown. The optional
query runs after measurement, has a 15-second process-group deadline, and does
not change acceptance or the product lifecycle.

[Run 49815038118](https://github.com/openclaw/openclaw/actions/runs/49815038118)
executed `b033a83e1b84f3a44cee87a57906b4f715e75f9e` and stopped on a service OOM.
Its optional collector returned only `AssertionError`; that receipt cannot locate
the failed assertion or identify the victim. That source used unsupported
`--kernel` and a dashed boot ID. The follow-up uses journalctl's documented
`--dmesg` and compact boot ID for both queries. It does not repair the old receipt.
The runner image inventory lists systemd `255.4-1ubuntu8.19`; its
[Noble manual](https://manpages.ubuntu.com/manpages/noble/man1/journalctl.1.html)
defines the option contract. The corrected command was separately exercised as
an empty query on an existing Linux systemd `259.5` installation, without another
ARM or product trial.
