# ARM64 installed-package first turn

One credential-free synthetic check for [#192547](https://github.com/openclaw/openclaw/issues/192547).
The branch-only `arm64-package-first-turn` performance mode schedules one standard
GitHub-hosted ARM64 job. It consumes the exact existing CI package recorded in
`candidate.json`; it does not build or publish another OpenClaw package.
Before installation, `receive-package.py` authenticates the runner-local ZIP
against the pinned GitHub artifact identity, digest and size. It checks the npm
tarball against the independently recorded producer SHA-256, then verifies its
source/version and derives the seven packaged-file seals. ZIP and tarball bytes
stay on the hosted runner. The signed candidate is the binding seed; the receiver
adds verified build metadata and file seals to the candidate embedded in the
existing `measurement.json` result.

Receiver admission has finite archive, expansion, member-count and metadata
limits. It verifies all gzip members through EOF, rejects ambiguous required
members, checks the frozen helper hashes and completes before any package code
executes. The original installed attestor checks build identity and required-file
existence; the seven hashes describe archive members, not a separate installed-file
hash pass. The complete tarball hash is checked again before npm installation.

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

This candidate targets the exact merged package source
`57f9e967d670d73b3932d5863fc00fbf58b8dd6a` after
lean Gateway boot-plugin advisory admission [#225464](https://github.com/openclaw/openclaw/pull/225464).
All nine required fix commits are recorded in `candidate.json`. The 13 original
runtime/build/observer helpers remain byte-identical to signed
`fe905175189ab55a4c744da1f2422b9bbed9c021`; the receiver and its tests remain
byte-identical to signed `bce7a774fd0c1b5241e21d3c9f4d0eb93d76f2d8`.
Receiver admission remains external to the measured workload.

The preceding stock source `0e9c56d1fc86b656720ba6fc3aee06c7676536cb`
failed the unchanged workload in [run 49939387635](https://github.com/openclaw/openclaw/actions/runs/49939387635).
The new source is 66 commits and 506 changed paths beyond that package, including
unrelated changes; this single run qualifies the cumulative product and cannot
isolate this fix's performance effect. Sampled command identities do not establish
exact advisory admission/release timing or the maintenance child's operation.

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
