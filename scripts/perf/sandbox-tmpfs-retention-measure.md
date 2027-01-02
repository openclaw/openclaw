# Measure tmpfs retention across sandbox restarts

Use this Linux benchmark to compare two captured Podman policies. It measures
container stop, restart and offline pnpm installs, including the case where a
paused container has to resume before it can stop. It leaves the Gateway and
agent database out of the measurement.

## Prepare a disposable host

Use an isolated, rootless Podman account on Linux with cgroup v2, systemd user
services, crun, Btrfs with reflinks, GNU coreutils, GNU tar, gzip and the repo's
pinned Bun. Keep the source, runs and container store on disposable storage.
Use synthetic data throughout. The capture files contain arguments and
environment variables passed directly to Podman. Only use trusted captures from
your own checkout.

Start a fresh shell with a private Podman store. Check `podman --remote=false info`
for rootless mode, the expected graph root and run root. Check
`podman --remote=false ps -a` for an empty store. Use the same image ID for
both policies. The Linux x64 reference run used Podman 5.7 with VFS, a 22 GiB
Btrfs volume for the runs and this image in a separate private store.

```dockerfile
FROM docker.io/library/node:26.12.1-bookworm@sha256:5feabe6cffeab0160ea9c8a29dd9f0bbf26b1028bbe40ed6dd80dbdfb5d99aa4
RUN npm install -g pnpm@12.15.0 --allow-scripts=pnpm && test "$(pnpm --version)" = 12.15.0
```

## Capture the policies

Set `BENCH` to an empty directory on Btrfs and `IMAGE` to the local image name.
Use absolute paths without colons. Set `ARM=A` in the baseline checkout and
`ARM=B` in the candidate. Run the command below once per checkout with its
frozen dependencies ready. The reference revisions are
[before](https://github.com/openclaw/openclaw/commit/b76460823ef09cf7f6f02d3c0ad702278179dd1b)
and [after](https://github.com/openclaw/openclaw/commit/25bb300ac765cb7ecc022c52182ca7ded419e108).
Use a new directory for each comparison.

```sh
umask 077
node --import ./scripts/tsx.mjs --input-type=module - "$BENCH" "$IMAGE" "$ARM" <<'CAPTURE'
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolveSandboxConfigForAgent } from "./src/agents/sandbox/config.ts";
import { resolveSandboxDependencyTemplateIdentity } from "./src/agents/sandbox/dependency-template.ts";
import { resolvePodmanSandboxRuntimeInfo, resolvePodmanSandboxCreatePolicy } from "./src/agents/sandbox/podman-runtime.ts";
import { buildSandboxCreateArgs } from "./src/agents/sandbox/container-allocation.ts";

const [workspaceDir, image, arm] = process.argv.slice(2);
assert(workspaceDir && image && ["A", "B"].includes(arm));
const sandbox = { mode: "all", backend: "podman", workspaceAccess: "rw",
  docker: { image, workdir: "/workspace" } };
const config = resolveSandboxConfigForAgent({ agents: { defaults: { sandbox } } });
const template = await resolveSandboxDependencyTemplateIdentity(config, { assertCurrent() {} });
const runtimeInfo = await resolvePodmanSandboxRuntimeInfo();
assert(template && runtimeInfo.rootless && !runtimeInfo.machine);
const { cfg, extraCreateArgs } = resolvePodmanSandboxCreatePolicy({
  cfg: template.docker, dockerTmpfsSource: config.dockerTmpfsSource,
  workspaceDir, agentWorkspaceDir: workspaceDir, workspaceAccess: "rw",
  readOnlyWorkspaceSkillMounts: [], runtimeInfo,
});
const { argv, env } = buildSandboxCreateArgs({
  name: "tmpfs-proof", scopeKey: "worktree-dependencies:proof", cfg,
});
assert(env.PNPM_CONFIG_STORE_DIR && extraCreateArgs.includes("--userns"));
writeFileSync(workspaceDir + "/" + arm + ".json",
  JSON.stringify({ argv, env, extraCreateArgs }) + "\n", { flag: "wx" });
CAPTURE
```

## Run the comparison

Run both commands from the checkout containing this driver. Each output
directory must be new. The first command generates 62,000 files and a local
dependency with 128 MiB of random payload. Reuse the generated `source`
directory to compare runs on identical bytes.

```sh
measure_tmpfs() {
  bun --no-install scripts/perf/sandbox-tmpfs-retention-measure.mjs \
    --before "$BENCH/A.json" --after "$BENCH/B.json" --image "$IMAGE" "$@"
}
measure_tmpfs --root "$BENCH/fresh" --pairs 5
measure_tmpfs --root "$BENCH/persistent" --source "$BENCH/fresh/source" --persistent --pairs 40
```

- Fresh runs start with `AA1` and paused `AA2`. Both are controls. Five pairs
  add ten measured containers in alternating order. Read `results.json` for
  per-container records, including install output.
- Persistent runs reuse three containers. Each pair compares `A0` with `A1`
  and `A0` with `B`, reversing group and slot order on even pairs. Forty pairs
  produce 160 lines in `samples.jsonl`. Check `fixtures.json` for the original
  container IDs, dependency inodes, hashes, labels and pnpm metadata.
- Both write `identity.json` and, on completion, `summary.json`. Keep the two
  `A0` series separate. Summaries use the midpoint median and nearest-rank
  p95. Times are milliseconds. CLI CPU includes the shell supervisor and
  waited descendants. Guest CPU comes from the container cgroup. The timing
  of a paused stop includes the state check and unpause.
- Check that the candidate mounts are 1 GiB for `/tmp`, 256 MiB for
  `/var/tmp` and `/run`, and 4 GiB for `/tmp/openclaw-deps`. The store
  must be empty on restart. The driver checks file identity and content after
  the frozen install. Filesystem occupancy and allocated memory are different
  measurements.

A failed command, interrupt or output error stops the run. An install failure
reports the last 2,048 characters of each stream on stderr after masking URLs
and lines with credential markers. Use only synthetic inputs. Discard partial
results. The driver removes captured container IDs with `podman rm -f --time 0`.
The default
`--interrupt-grace-ms 1000` gives cleanup five seconds during interruption.
Check the private store for a container whose create command returned no ID.
Verify that the store is empty before disposing of the fixture host.
