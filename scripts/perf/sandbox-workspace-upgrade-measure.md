# Shared sandbox workspace upgrade

This workload compares exact installable packages through an actual Gateway
and Docker daemon. Every sample starts with a pinned published OpenClaw release
(2026.12.14 by default), creates one shared runtime and 16 private runtimes through Gateway RPC,
and demonstrates the old shared-root exposure before installing the selected
package. Before timing, it refreshes private runtimes through the published
Gateway and verifies their original registry and physical generations. It then
opens Files, checks the expected workspace layout, repeats ordinary Files access,
and restarts the Gateway against the same state.

Run only on a disposable Linux proof host with a task-owned Docker daemon,
Node 24 or newer, npm, Git, tar, and sufficient disk for the two packages and
images. Non-root users need passwordless `sudo rm -rf` permission for the
workload's sample directories. The workload verifies that permission for each
sample path before starting. The installed candidate receives the daemon's privileges. Set
`DOCKER_HOST` to a dedicated, nondefault Unix socket and supply the expected
daemon ID and data root from provisioning. The workload verifies the endpoint
and requires an empty container inventory before launching any fixtures. It
creates task-specific containers and images and removes only those resources. Cleanup
continues after a client or Gateway shutdown error. If runtime removal cannot
be verified, the workload reports and retains the fixture directory. Package tarballs must contain
`dist/build-info.json` with the full source commit. Build from a Git checkout or set
`GIT_COMMIT` to the full 40-character source SHA when building. Supply each
archive's SHA-256 digest so the measured artifacts cannot change unnoticed.

Both workloads use task-owned Docker client configuration and restricted environments
for package installation and Gateway processes. Both use the same published
Gateway RPC client in both arms. Files and chat timings start after connection.
The Files client runs in the Gateway's network namespace and records each
request from dispatch until its response arrives. Every timed Files response
must identify the expected workspace root and contain the seeded file. The native Docker and rootless
Podman chat timing ends when the run settles. Response history
is verified outside the timed interval.
Rootless Podman needs a running systemd user manager on the disposable host and
cgroups v2 so the Gateway can pause active workspaces. The workload uses that
user's D-Bus socket and keeps its Podman storage and runtime directory private.
It records both verified package digests, checks a seeded file in every managed
worktree, and verifies every runtime's running or stopped state after each
sample. It compares health latency during first and warm chats
separately. Health timings include the complete response body. The ordinary
chat pairs start and finish with no eligible idle work. Docker also finishes
the two startup inventories for persistent commands before the first ordinary
chat. The acceptance summary compares elapsed time from launch through completion
of this wait and the chat connection, as well as readiness and chat timings. It includes all Gateway engine operations
through shutdown in the whole-sample totals. The acceptance summary uses the
requested number of ordinary pairs, five by default.
Per-chat engine counts include operations with a positive measured overlap with the chat. Engine
time sums the portion of each operation inside that interval, including
operations that finish later.

When a multi-pair fixture has more outstanding registrations than the fixture
Gateway can settle in one pass, the workload also runs one matched pair with
idle work. These chats start as soon as the Gateway is ready. The separate
`idle-contention` rows show chat latency, health, CPU, and all engine activity
while maintenance is running. The workload verifies matching eligible and
settled registrations and requires a successful inspection of an idle runtime
to overlap a timed chat in each arm. It then uses the fixture Gateway to finish
idle work and captures the settled state for the ordinary pairs. Idle pruning
remains enabled throughout. An eligibility change during an arm, or different
work between arms, excludes the pair and triggers a retry. Each measured
Gateway must be the foreground process and exit successfully on SIGTERM.
An abnormal exit or forced shutdown fails the workload.

Before the first run, put this acceptance rule in the PR:

- Use five serial, interleaved before/after pairs with 16 private sandboxes,
  2,048 ordinary workspace files, and one sparse 1 GiB file with content at both
  ends. Record the actual host CPU, memory, and load.
- The candidate must issue zero full-container exports. The ordinary large
  file must keep its device/inode identity after migration and disappear from
  its old location. File contents and the private-file isolation check must
  survive the upgrade and restart. Each private runtime's original name must
  still resolve to its saved, running physical container generation, with the
  same active registry owner, creation timestamp, backend target, configuration
  hash and workspace binding. Both workloads count `container export` as `export`.
- Report cold Gateway readiness, first Files access, five subsequent Files
  requests, warm Gateway restart, first Files after restart, and unrelated HTTP
  health-request latency as separate measurements. Report
  median, p95, spread, and actual engine operation counts. A 20% increase in
  a comparable median or p95 stops acceptance pending investigation or an
  explicit owner decision. New work with a zero baseline is reported in absolute
  units for owner evaluation. The report includes the count and duration of
  runtime retirement operations.
  An independent worker begins sending health requests before candidate
  startup. Report separate latency distributions for successful requests that
  overlap a real operation on the exact old shared container and those that
  overlap the first Files request through completion of workspace preparation.
  A repaired-layout timing sample without an observed overlap during runtime
  retirement fails acceptance. Either arm can finish its first Files request
  between health probes. Its first-Files health distribution is then null. An
  unpatched baseline may also have no migration operation. Also compare the same first ten seconds
  after readiness in both arms, and health latency during the five subsequent
  Files requests, retaining only probes that overlap an actual request. During
  these short requests the worker sends the next health probe immediately after
  the previous one finishes. The worker keeps sampling while the harness runs synchronous
  Docker inspection commands. Record engine work during prepared Files access
  separately from the initial cutover. Cold engine counts end before the
  first verification admission. The report records engine work during the two
  workspace verification phases and the fixture CLI calls separately. Whole-sample
  totals cover all serving Gateway work through shutdown, including those admissions.
- Kill the candidate Gateway after Docker has stopped the exact old shared
  container but before the command returns to OpenClaw. Restart against the
  same data and require the complete product flow to succeed. This covers one
  externally observable interruption point; focused migration tests must cover
  the other durable transitions.

Prepare exact packages with `scripts/package-openclaw-for-docker.mjs`.
The before package must use the original parent workspace mount and retain the
ordinary shared file. The candidate must satisfy the isolation and preservation
assertions.

Set `PROOF_BEFORE_SHA256` and `PROOF_AFTER_SHA256` to the verified archive digests, then run the comparison.

```bash
DOCKER_HOST=unix:///proof/docker.sock \
  node scripts/perf/sandbox-workspace-upgrade-measure.mjs \
  --docker-daemon-id "$PROOF_DOCKER_ID" \
  --docker-data-root /proof/docker-data \
  --before /proof/packages/before.tgz \
  --before-sha256 "$PROOF_BEFORE_SHA256" \
  --after /proof/packages/after.tgz \
  --after-sha256 "$PROOF_AFTER_SHA256" \
  --output /proof/results/sandbox-workspace-upgrade.jsonl
```

`--sandboxes`, `--files`, `--large-bytes`, and `--pairs` select a different
workload; record those values and its acceptance rule before running it.
`--sandbox-image` reuses an already prepared image without removing it.
`--stable` selects the exact published fixture release. `--after-only --pairs 1`
exercises a candidate upgrade without an unrelated baseline installation or
timing comparison; it still requires `--after` and its digest. For latest-release
upgrade proof, verify the latest published release first, pass its exact version
with `--stable <verified-version>`, and check the recorded workload's `stable`
field against that version.
`--assert-preparation-status` also requires the candidate to announce preparation
and to reconstruct completed administrative status after a Gateway restart.
`--skip-interruption` is for the measured timing pass when a separate run owns
the interruption proof. A failed correctness assertion or a 20% timing
regression returns a failing exit status. The JSONL file retains completed
samples and the raw migration observations even when a later sample fails.

The sparse file catches payload copying without consuming 1 GiB during fixture
creation. It does not model fragmented or compressed storage. The workload
proves the containerized Docker Gateway path; native Podman, cross-filesystem
exceptions, persistent command drain, and other supported host filesystems need
their own focused proof. It does not establish an arbitrary fleet-size limit.
