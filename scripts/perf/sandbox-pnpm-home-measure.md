# Measure pnpm writes under two sandbox HOME settings

Use this Linux benchmark to compare a fresh per-task HOME with a shared
workspace HOME. It replays decisions recorded at `resolvePreparedExecEnvironment`.
The [exec test](../../src/agents/bash-tools.exec.resolve-env-hook.test.ts) checks
which HOME the agent actually selects.

## Prepare a disposable workspace

Use two Docker containers that share one writable Btrfs workspace. The sandbox
needs the repo's pinned pnpm, GNU time, the build dependencies and the same
user as the task directories. The fixture container needs Btrfs administration
rights, GNU tar, sha256sum and findmnt. Keep production data out of both.

1. Make a trusted Git archive of the revision under test available to the
   fixture container. Keep the archive outside the workspace.
2. Create `.openclaw/tmp` in the workspace. Complete one full frozen install
   with the sandbox workspace as HOME to warm `.local/share/pnpm/store`.
   Keep lifecycle scripts enabled. Use the same registry throughout.
3. Capture two different nested workdirs in the same order before and after
   the HOME change. Each file holds a JSON array. A before row looks like
   `{"workdir":"/workspace/task-one","HOME":"/workspace/task-one"}`.
   Its after row has the same workdir and `"HOME":"/workspace"`.

## Run the comparison

Run this from the repo root. The source and rig paths belong to the fixture
container. The workspace path belongs to the sandbox. The capture files and
the new output directory belong to the host.

```sh
node scripts/perf/sandbox-pnpm-home-measure.mjs \
  --sandbox task-sandbox --rig task-rig --source /evidence/source.tar \
  --rig-workspace /fixture/workspace --workspace /workspace \
  --before-capture /proof/owner-before.json --after-capture /proof/owner-after.json \
  --output /proof/home-series
```

Use `--uid` to override `1000:1000`. Use `--pairs` to change the default of
five. The benchmark runs two baseline controls and alternates AB and BA.
Every trial extracts the same archive into a new directory. A gets an empty
store. B reuses the warm workspace store. Extraction, filesystem sync,
extent inspection and cleanup take place outside the timed install.

## Read the results

Check the capture and source digests in `identity.json`. Each trial has a
log and a row in `results.jsonl`. The final `summary.json` excludes both
controls from the distribution for each arm. Look for fewer median bytes
written in B and no increase of 20% or more in median CPU, wall time or
peak RSS. The script reports regressions and leaves the decision to the reader.

GNU time counts the process and children it waits for. Output blocks times
512 estimate attributed writes. They exclude some filesystem transaction
traffic. Peak RSS measures resident memory. The run does not measure native
allocation or exercise an agent database.

The driver saves each row and writes it to stdout before removing that
trial’s task directory. If stdout fails, the command exits with an error
before the next install. The saved row, task and warm store stay available.
If the final stdout write fails, the summary remains on disk.
If removing the empty campaign directory fails, the command exits with an
error and keeps the completed summary. A failed trial leaves the log and
the incomplete task for inspection. Check for a still-running install before
disposing of the fixture. Use a fresh output name on the next run.
