# Projection writes

This Linux fixture measures dependency reuse after a native btrfs template
snapshot and a synthetic fork checkout. It creates 62,000 source payload files
(1,100,004,000 bytes) and 120 local package archives with 60,000 dependency payload
files (1,064,520,000 bytes). Each payload is distinct. Disable compression on
the measured filesystem. No production data is required.

Use an exclusively owned directory, a 12-GiB loop-backed btrfs filesystem mounted
at `<root>/mount` with `user_subvol_rm_allowed`, and a 3-GiB tmpfs mounted at
`<root>/store`. Create `<root>/tmp`
and `<root>/home`. Write `projection-write-cost-v1` plus a newline to
`<root>/.projection-write-fixture`. The tools refuse other mount types or a missing
marker. Never reuse an operator filesystem or shared dependency directory.

Pass absolute paths for a Node binary and pnpm's `bin/pnpm.mjs`; the recorded
campaign used Node 26.10.0 and pnpm 12.15.0. Run with the repository's pinned
fs-safe dependency available to `clone.mjs`. On a separate host, copy that helper
to a task-owned tooling directory, install the pinned fs-safe version there with
scripts disabled and a task-owned store, and pass `--tool-dir`.

The campaign records the snapshot ID before deletion and waits for that ID
after the filesystem sync. For unprivileged measurements on Linux 6.13 or a
kernel with [subvolume wait support](https://github.com/torvalds/linux/blob/v6.13/fs/btrfs/ioctl.c#L4779-L4858),
build the helper below. Older build headers work too.

If the helper is absent or the running kernel reports an unsupported ioctl
during preflight, the campaign checks `btrfs subvolume sync` on the private
mount before sampling. That path needs the caller's existing permission to
query deletions. It passes the captured ID on each subsequent wait. Other
probe errors and failed waits stop the run. Use a new private `TOOL_DIR`
and link the clone driver so it resolves the checkout's dependencies.

```sh
bench=scripts/perf/projection-write-cost
cc -std=c17 -O2 -Wall -Wextra -Werror "$bench/wait-for-deletions.c" -o "$TOOL_DIR/wait-for-deletions"
ln -s "$PWD/$bench/clone.mjs" "$TOOL_DIR/clone.mjs"
```

From the root of the checkout being measured, bundle the owner with the
checkout's pinned esbuild. Set `TOOL_DIR` to the absolute path of your tooling
directory. This resolves workspace imports before copying the module to the
Linux host and keeps the measured install free of loader instrumentation.

```sh
pnpm exec esbuild src/agents/sandbox/config-contract.ts --bundle --platform=node --format=esm --outfile="$TOOL_DIR/config-contract.mjs"
node scripts/perf/projection-write-cost/owner-config.mjs "$TOOL_DIR/config-contract.mjs"
```

The preflight prints `/tmp/openclaw-deps/data/pnpm/store` for both
`PNPM_CONFIG_STORE_DIR` and `npm_config_store_dir`. Copy `config-contract.mjs` to
the measurement host and pass its absolute path as `--owner`. Record the source
commit alongside the module hash that the campaign writes to its report.

Run from the checkout root with the supported Node version, the repository's
pinned Bun and the pinned `tar` package installed. Node creates the archives
with fixed content and timestamps. Bun records Linux child CPU, peak RSS and
output blocks while the campaign samples kernel I/O counters. Neither step
needs Python. Set `ROOT`, `NODE`, `PNPM` and `TOOL_DIR` to absolute paths.
Run as the unprivileged owner of the fixture and both mount points.

```sh
set -- --root "$ROOT" --node "$NODE" --pnpm "$PNPM" --tool-dir "$TOOL_DIR"
bench=scripts/perf/projection-write-cost
TMPDIR="$ROOT/tmp" nice -n 10 ionice -c3 node "$bench/prepare.mts" "$@"
campaign() {
  TMPDIR="$ROOT/tmp" nice -n 10 ionice -c3 bun --no-install "$bench/campaign.mjs" "$@"
}
campaign "$@" cold
campaign "$@" aadefault1:default aadefault2:default
campaign "$@" --owner "$TOOL_DIR/config-contract.mjs" \
  default1:default owner1:owner owner2:owner default2:default \
  default3:default owner3:owner owner4:owner default4:default \
  default5:default owner5:owner
campaign "$@" summarize
```

Use a fresh root for each campaign and distinct labels for each sample.
Run `summarize` again after adding samples. It reads all rows in `results.jsonl`
and atomically replaces `summary.json` once the new report is complete.
The tools keep failed stage logs and metrics for inspection. If a stage
fails, inspect its log and remove the owned fixture before starting over.

Cold template creation is measured once and reported separately. Each branch
then runs native snapshot, real filtered fetch, checkout, frozen offline install,
test, build, and diff. The build writes 16 MiB into disposable dist/.cache paths.
The `default` arm uses pnpm's normal store selection. The `owner` arm imports
`resolveSandboxDependencyStore`, records the supplied module hash and configuration, and passes
the returned environment through install, test, and build. Its fixed container
store pathname maps to the fixture's private tmpfs builder-store namespace.
Both stores start empty. The comparison measures reuse of the store identity.
Package inode preservation, actual dependency imports, lifecycle output, fork
diff, and template isolation are checked in every sample.

`mismatched` and `matching` arms also support explicitly selected store-path
diagnostics. Keep these separate from the production-default comparison.

Stage metrics include Linux process-attributed written bytes, waited-child CPU,
peak RSS, output blocks, and wall time. Output blocks corroborate the write
counter. RSS measures peak resident memory. Native allocator volume is unmeasured.
The first production-default pair additionally records synced btrfs subtree
extents. Inspection/sync/cleanup are outside stage metrics. No global cache
eviction occurs. Five-sample p95 is the maximum; A/A controls remain separate.

This exercises the native filesystem operation and real pnpm. Gateway, model
transport and container layers are outside this measurement. The operations do not open agent
databases. A 35-GiB database, production history/dependency/build sizes, and
production compression or fragmentation are outside this fixture. Shared extent
references must not be reported as independently written bytes.

Preserve compact results, logs, and the manifest, then remove the task-created
template subvolume, unmount the private tmpfs/btrfs mounts, verify loop detachment,
and remove only this owned fixture directory. The driver removes each measured
projection and its task-owned store after recording its result.
