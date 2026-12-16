# ARM64 installed-package first turn

One credential-free synthetic check for [#192547](https://github.com/openclaw/openclaw/issues/192547).
The branch-only `arm64-package-first-turn` performance mode schedules one standard
GitHub-hosted ARM64 job. It consumes the exact existing CI package recorded in
`candidate.json`; it does not build or publish another OpenClaw package.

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
connection, the child-departure barrier described below, correlated chat
acknowledgement, correlated successful `agent.wait`,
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

This follow-up qualifies the package built at `ffcdbb337befb7e64fef3fa23a34d81d2e8ab47d`
for [#224877](https://github.com/openclaw/openclaw/pull/224877). The final signed
`30bb95d49e5e50f35a2c673027d6f6e3cd00dc01` differs only in two tests. The package
also contains intervening changes beyond the earlier `b58f0f72` package, so this
single run cannot isolate the fix's performance effect.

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

## Timing-only causal contrast

This branch repeats the exact installed package from immediate-chat run
[49815038118](https://github.com/openclaw/openclaw/actions/runs/49815038118),
changing only when the first chat is attempted. After normal readiness and
connection, the external observer must positively identify one direct Gateway
child running `openclaw update plugins`. Its host PID, namespace PID, birth,
parent identity and observation time are retained numerically.

The controller waits until that exact process is absent in two fresh `/proc`
samples at least 200 ms apart. A reused PID, unreadable identity, multiple matching
children, changed listener or any OOM blocks chat. The original 300-second host
timeout still applies. No process is paused, skipped or killed to satisfy the
barrier. Departure does not prove successful plugin convergence.

A controller-PID/birth-bound atomic marker distinguishes `chatAttempted` immediately
before the RPC from `chatAccepted` after its correlated acknowledgement. The host
retains these facts even when no terminal controller receipt exists. No marker
and no barrier release establish that this fixture did not call `chat.send`.

An OOM during the barrier is a pre-chat background-work outcome. It does not prove
that a specific maintenance child caused the kill. This single contrast is not a
comparative RSS benchmark, a real-provider acceptance result or a product fix.
