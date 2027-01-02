# Sandbox workspace upgrade proof

The native workload compares exact installable OpenClaw packages on Docker and rootless Podman. It creates private sessions through the published Gateway, seeds their workspaces, and exercises Files and chat through Gateway RPC. The containerized workload exercises an installed Gateway that controls a dedicated Docker daemon through its socket.

Use a disposable Linux proof host with Node 24 or newer, npm, Git, tar, a task-owned Docker daemon and sufficient disk for both packages and images. Rootless Podman needs cgroups v2 and an active systemd user manager. The workloads verify the selected Docker socket, daemon ID and data root. They require an empty container inventory and remove their own fixtures. Send SIGINT or SIGTERM once and allow the active operation and cleanup to finish. The containerized workload also requires passwordless `sudo rm -rf` access to its temporary sample directories.

Build both packages with `scripts/package-openclaw-for-docker.mjs`. Supply their SHA-256 digests and the exact published stable version. Each package must contain `dist/build-info.json` with its full commit ID. The native workload also verifies the sandbox image archive digest and image ID. Preload the expected image on the dedicated Docker daemon before running the workload.

## Native Docker and Podman

Run `scripts/perf/sandbox-native-admission-benchmark.mjs` with the following arguments. For Docker also set `DOCKER_HOST` to the dedicated, nondefault Unix socket and pass `--docker-daemon-id` and `--docker-data-root`.

```bash
node scripts/perf/sandbox-native-admission-benchmark.mjs \
  --before /proof/packages/baseline.tgz --before-sha256 "$PROOF_BEFORE_SHA256" \
  --after /proof/packages/candidate.tgz --after-sha256 "$PROOF_AFTER_SHA256" \
  --stable "$PROOF_STABLE_VERSION" --backend podman --layout legacy \
  --sandbox-image "$PROOF_IMAGE" --sandbox-image-archive /proof/sandbox-image.tar \
  --sandbox-image-sha256 "$PROOF_IMAGE_SHA256" --sandbox-image-id "$PROOF_IMAGE_ID" \
  --output /proof/results/podman.jsonl
```

Run the same workload with `--backend docker` and the Docker arguments. The default workload uses five interleaved pairs, 85 existing runtimes, 67 managed worktrees, 3,779 historical directories and three repeated turns in the same session per sample. It records startup, first and warm Files access, first and warm text-only chat, health, CPU, memory, engine operations and host load. A text-only reply can finish before the runtime is ready. The workload times the reply, then waits for the Gateway's managed sandbox preparation to finish before sending another request. It rejects provisioning and state-owner failures. A successful early reply can end the foreground run while its runtime is starting. The Gateway records that outcome as an unattributed `Error` without a sandbox startup warning. The workload records it as `foreground-ended`. For measured early finishes, including the private turns after a shared-workspace upgrade, it also rejects nonzero engine exits from calls launched during preparation. The measured fixture keeps its registered containers present. `requestCounts` includes engine calls launched through preparation settlement. `requestEngineMs` sums their full measured durations. A call with no completion record contributes to the count only. The ordinary engine-work verdict uses these request measurements. The raw `counts` and `engineMs` fields describe calls overlapping the reply. The workload records whether each turn refreshed the runtime and verifies workspace contents, registrations, physical IDs and running state. Fixture creation and refresh use sandbox tools. A separate matched pair measures idle-maintenance contention when enough registrations qualify. Those turns retain their ordinary scheduling and report reply-window overlap. The workload checks their preparation outcomes after the final turn and reports nonzero exits from engine calls that overlap the batch in `idleEngineFailures`. The overlapping turns and maintenance share one engine trace. Review any reported exits before interpreting the contention timings. These diagnostics are separate from the ordinary performance verdict. Both arms must perform the same eligible and settled idle work. Ordinary pairs wait until idle work settles.

To prove the shared upgrade on either engine, add `--shared-upgrade`. A smaller correctness run can also use `--upgrade-only --pairs 1 --sandboxes 3 --managed 2 --entries 32 --repetitions 2`. The published Gateway must create a shared runtime that can read a private marker. After upgrade, Files opens the new shared directory and the previous runtime stays stopped under its original name. Text-only turns complete, then sandbox tools run in the original private runtime and the replacement shared runtime. The replacement cannot read the private marker. The proof recovers a writable-layer marker from the stopped runtime, restores one selected shared file through the host, and opens it through Files.

## Containerized Docker Gateway

```bash
DOCKER_HOST=unix:///proof/docker.sock \
  node scripts/perf/sandbox-workspace-upgrade-benchmark.mjs \
  --docker-daemon-id "$PROOF_DOCKER_ID" --docker-data-root /proof/docker-data \
  --after /proof/packages/candidate.tgz --after-sha256 "$PROOF_AFTER_SHA256" \
  --after-only --pairs 1 --stable "$PROOF_STABLE_VERSION" \
  --sandbox-image "$PROOF_IMAGE" --sandbox-image-id "$PROOF_IMAGE_ID" \
  --output /proof/results/containerized.jsonl
```

The containerized proof checks the new shared root, retained private runtime generations, original shared files and a sparse 1 GiB file with content at both ends. It restores one selected file and tests Files again after restart. It also kills the Gateway after the engine stops the previous shared runtime and retries the upgrade against the same state. `--skip-interruption` omits that recovery sample when a separate run already covers it. `--sandboxes`, `--files` and `--large-bytes` adjust fixture size.

## Acceptance

Record the flow, workload and acceptance rule in the product PR before measuring. The candidate must preserve private workspace contents, keep the old shared files at their original paths with the sparse file's allocation unchanged, issue zero container exports and make zero engine calls on warmed Files. Compare `requestCounts` for each matched native chat and flag increases. Files requests settle when the response arrives. Check the full containerized prepared phase as well, including launches between requests. Report median, p95, spread, engine work and host load. Investigate any increase in comparable user-facing metrics. A 20% increase in a comparable median or p95 stops acceptance pending investigation or an explicit owner decision. Record new work with a zero baseline in absolute units.
