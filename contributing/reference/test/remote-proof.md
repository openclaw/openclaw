---
summary: "When agents use Crabbox or Testbox, and the wrapper, lease, and trust rules"
title: "Remote test proof"
read_when:
  - You are deciding between local and remote proof
  - You are running OpenClaw tests on Crabbox or Testbox
---

<a id="agent-default" />

## Remote proof policy for agents

Use the canonical
[proof policy](https://github.com/openclaw/openclaw/blob/main/.agents/skills/openclaw-testing/SKILL.md#proof-policy)
to select a qualified proof route. Prefer bounded local proof on an available
host; expensive checks and busy or unqualified local hosts can use remote proof.
Never execute untrusted repository tooling locally; use
secretless fork CI or sanitized direct AWS, never credential-hydrated Testbox.

Prefer a task-owned warm lease that meets the build’s memory and source-isolation
requirements. Acquire only when the command is ready; stop the lease before
handoff. Finish commands and cleanup before syncing or reusing a lease.

Routine Linux proof defaults to Boat. The OpenClaw wrapper selects `class: fast`
(8 vCPU / 16 GB) for new Boat leases unless sizing is explicit. The repository
keeps `class: standard`, so direct native Crabbox uses 4 vCPU / 8 GB and other
providers retain their existing sizing. An alternate `CRABBOX_CONFIG` also keeps
its own sizing. New AWS Linux `run` and `warmup` builds, meaning CI or release workloads or the
repository's `openclaw-check` profile, also get `--min-memory-mib 16384`, so class fallback
cannot select an undersized instance. Lease reuse, ready pools, exact types, `tiny` and
`small` classes, explicit or higher configured minimums, and interactive or
desktop workloads keep Crabbox's own sizing.

`asciiBox.noEnv: true` excludes Boat account environment secrets at creation. `asciiBox.noSnapshots: true` disables snapshots and
`asciiBox.visibility: private` keeps new VMs private. These settings do not scrub
the VM disk or change Crabbox's configured environment allowlist. The CI and
release workload policy tries Boat, Daytona, Azure, then AWS;
Windows, macOS, interactive, desktop, and untrusted routes keep their own policy.
The `prewarm` and `changed` jobs use Boat `fast` (8 vCPU / 16 GB), matching
the wrapper's normal proof size and retaining the former Azure presets' memory
capacity. `prewarm` retains its lease; `changed` stops its lease after the check.

Use the source wrapper for changed proof, rather than the retired
`testbox-changed` job:

```bash
node scripts/crabbox-wrapper.mjs run --timing-json --shell -- "corepack pnpm check:changed"
```

Check usable CPU, RAM, and free disk before the workload. Boat uses lease-local
package caches; the optional 80/40-GB cache-volume settings apply only to providers
that support volumes.

### Secondary-host tooling, auth, and disk preflight

Launching `scripts/crabbox-wrapper.mjs` from a checkout without local `node_modules`
requires a matching full tooling checkout (verified against `pnpm-lock.yaml`). If
preflight stops before allocating a runner:

- **Missing or stale `refs/remotes/origin/main` or lockfile mismatch:** Run
  `git fetch origin main` in the canonical checkout when the branch did not change
  `pnpm-lock.yaml`; otherwise run `pnpm install --frozen-lockfile` in the full
  checkout or set `OPENCLAW_PR_TOOLING_ROOT` (or `git config openclaw.pr.toolingRoot`)
  to an installed full checkout matching `pnpm-lock.yaml`.
- **Tight disk headroom (<8 GiB free on the tooling/staging volume):** Cold shared
  tooling installation refuses before running `pnpm install`. Reuse a matching
  installed full checkout via `OPENCLAW_PR_TOOLING_ROOT`, free space (`scripts/pr gc`),
  or run `pnpm check:changed` from a checkout with working dependencies. A code-only
  checkout without access to installed tooling cannot run that check. If publication
  is authorized, hosted PR CI can run the broad suite on the published branch.
- **Authorization refusal before dispatch (`403`, read-only credentials, or broker auth failure):**
  Stop immediately instead of retrying the same host. Refresh broker authentication
  (`crabbox login --url https://crabbox.openclaw.ai`) or push the verified branch to a
  PR only if publication is authorized. Run local `pnpm check:changed` from a checkout
  with working dependencies; hosted PR CI runs on the published branch.

### Explicit Testbox proof

Testbox `run` and `warmup` use the workflow from `main` so new allocations
inherit the maintained spending limits. The wrapper overrides configured workflow
refs and rejects an explicit `--blacksmith-ref` other than `main`. Choose the
source revision in your local checkout; its source capsule and frozen dependency
install preserve that selection independently of the workflow ref. Explicit
workflow and job selection support explicit focused, routine, and high-memory
profiles. Explicit Testbox proof uses 4 vCPUs, preserving the observed CPU and RAM
of the pre-November 3 16-class allocation; neither `--class` nor `--type` sizes delegated Testbox leases.

| Workload                                     | Workflow                           | Runner tier | Default job deadline | Maximum explicit deadline |
| -------------------------------------------- | ---------------------------------- | ----------- | -------------------- | ------------------------- |
| Focused tests and narrow checks              | `ci-check-focused-testbox.yml`     | 2-class     | 60 minutes           | 60 minutes                |
| Bounded routine proof                        | `ci-check-routine-testbox.yml`     | 2-class     | 60 minutes           | 120 minutes               |
| Broad compiler/lint graphs (Testbox default) | `ci-check-testbox.yml`             | 4-class     | 60 minutes           | 240 minutes               |
| Measured memory-heavy proof                  | `ci-check-high-memory-testbox.yml` | 8-class     | 240 minutes          | 240 minutes               |

Deadlines include hydration. The larger maximum requires an explicit workflow
`timeout_minutes` input; Crabbox does not forward that input, and `--ttl` does
not extend a Testbox job. Runner classes are requested labels; verify actual
CPU and RAM before selecting a workload. See the
[observed runner capacity](https://github.com/openclaw/openclaw/blob/main/contributing/ci/runners.md#blacksmith-runner-capacity).

Select with `--blacksmith-workflow .github/workflows/<workflow> --blacksmith-job check`
on a fresh lease. Small profiles are opt-in qualification candidates, not proof
that arbitrary compiler or lint graphs fit. Capture actual CPU affinity, cgroup
limits, peak memory, OOM events, hydration and payload time before promoting a
workload; runner labels alone do not establish usable RAM. All profiles retain
the same 32-slot concurrency namespace; memory-heavy proof still shares four
of those slots. Hash collisions can queue even when another slot is free.
Stop only task-owned queued allocations; do not compensate with a larger box
or force expensive work locally.

At allocation, the wrapper records the caller task, physical checkout, HEAD,
base, dependency inputs, and Testbox preparation fingerprint under
`.crabbox/testbox-leases/`. Reuse requires the same task, checkout, base,
dependencies, preparation, and workflow inputs, including immediately before
delegation. Source-only edits and commits can reuse that prepared box. The
allocation receipt remains unchanged, while each command records its current
source revision and syncs the checkout. Source edits during preparation are best
effort; finish editing before starting proof, or rerun from the intended candidate.
This source-refresh contract belongs to the OpenClaw wrapper's trusted task
path; it does not permit raw native callers or untrusted proof to reuse a
lease across revisions.
Older or missing receipts require stopping the owned lease and allocating a
fresh one through the wrapper. `OPENCLAW_TESTBOX_ALLOW_STALE` cannot bypass
these checks. All providers require Crabbox 0.85.1 or newer.

For ordinary provisioned/direct leases, TTL is total lifetime from creation, including hydration; idle timeout is the inactivity window once ready, and the earlier deadline wins. Registered broker leases and delegated/native routes retain their own lifetime contract. Crabbox defaults both to 30 minutes and the maximum to four hours; coordinator owner or organization overrides and trusted direct-provider configuration can allow up to 24 hours. Read effective policy and clamp notices rather than assuming the requested duration was granted. `--keep` skips normal command cleanup but does not prevent expiry. Plain heartbeats and manual desktop use do not extend total TTL; `run` requests bounded auto-extension only while the command executes. Creation-fixed providers need enough TTL at allocation. Extension refusals and budget exhaustion do not authorize another provider or an unlimited chain of leases.

Crabbox trusted configuration owns `directLeases: deny` and its `directLeaseAllow` exceptions; use its configured coordinator route instead of direct credentials when denied. Coordinator-backed `crabbox list` shows live leases by default; `--retained` adds kept terminal resources whose cleanup is unconfirmed. Retain the exact lease ID and local recovery state until blocking `crabbox stop --provider <provider> --id <lease> --wait` confirms cleanup. A successful workload or a missing live-list row is not cleanup proof.

The Testbox workflow registers a separate disposable checkout for native sync.
The hydrated execution workspace stays at its original absolute path, so native
Git cleanup and rsync cannot delete dependencies, build output, or ignored runtime
there. The wrapper applies and verifies the source bundle in that execution
workspace, runs its frozen dependency install, and checks the source and Git
identity again before the payload. Install output goes to stderr; an install or
verification failure stops the payload. It never restores runtime from the caller
or changes the selected rsync binary.

Workspace preparation changes require a fresh lease. A missing or overlapping
execution-workspace binding stops the payload; stop that lease and warm a new one.
Use the OpenClaw wrapper for proof: direct native Blacksmith commands target the
transport checkout, which deliberately has no hydrated runtime.

Testbox requests with `--artifact-glob` or `--require-artifact` collect from the
prepared execution workspace. Collection stays anchored there across payload
directory changes and normal failure exits; existing cancellation and
signal-related artifact withholding remains unchanged.

The wrapper uses the bundled Crabbox plugin to update missing or outdated CLI
binaries before provider discovery, source sync, or lease work. Every command uses
the current supported CLI contract; there are no separate version requirements
for artifacts, providers, or `sync-plan --json`.

Testbox runs and POSIX remote changed gates freeze source into a Git bundle
against the pinned base.
Selection uses Crabbox's sync policy and Git's repository, info, and effective global
exclusions, including repo-local overrides, for untracked files. Tracked ignored
files and staged ignored additions remain source; an explicit privacy exclusion
conflicting with required tracked source stops the run before upload.

The command binds the bundle digest and raw source tree. Before running the payload,
the receiver applies deletions and restores file bytes, symlink target bytes, and
Git executable modes, then verifies the filesystem directly. Git text filters do not
normalize this snapshot. Missing, stale, or mismatched bundles are rejected.
Producer-declared deletions must also be absent, even when the remote index has lost
them. Deletions use the same privacy policy as source selection; unknown ignored
runtime data is preserved. Unexpected nonignored receiver files stop the run instead
of being deleted. The verification receipt reports the original source revision
separately from the synthetic transport commit; remote `HEAD` identifies that
verified transport tree, and changed gates compare it with the pinned base.
Raw-byte differences can conservatively select additional changed paths. Git path
names must be UTF-8; symlink targets remain raw bytes. Symlinked repository Crabbox
configuration or ignore files, and privacy-excluded runtime configuration, are
rejected before upload rather than changing their trust or privacy treatment.

The synthetic transport commit can change between wrapper calls even when the
source tree is unchanged. Build and consume artifacts whose freshness is bound
to Git `HEAD` in one payload, as CI does within one checkout. Separate calls can
trigger an unintended rebuild. Do not rewrite freshness stamps to bypass this
check.

See [local commands](local.md) for focused development proof.

## Untrusted AWS builds

For untrusted OpenClaw builds and tests, acquire the dedicated lease from clean,
trusted `main` with `node scripts/crabbox-wrapper.mjs warmup --provider aws`
and the public-network isolation flags below. The wrapper requests at least
16 GiB at creation, including for Pond-tagged leases. If using the installed
native client directly, pass `--min-memory-mib 16384` (or the higher required
minimum) on `warmup`, **not** on the subsequent `run --id`. A Pond tag is not
a size request. Every run must set
`CRABBOX_ENV_ALLOW=CI`, pass `--provider aws --no-hydrate`, and use
a fresh temporary remote `HOME` before installing dependencies or running
tests. Use a newly warmed lease dedicated to that untrusted source; never reuse
a trusted or previously hydrated lease. Launch an installed trusted Crabbox
binary from a clean trusted `main` checkout and fetch only the remote PR with
`--fresh-pr`; never execute the untrusted checkout's wrapper or config locally.
Unset `CRABBOX_AWS_INSTANCE_PROFILE` and refuse to run unless resolved
`aws.instanceProfile` is empty. Before any install/test, use trusted
absolute-path tools to require an IMDSv2 token, prove the IAM credentials
endpoint returns 404, and verify remote `git rev-parse HEAD` equals the full
reviewed PR head SHA. Bind the lease to that SHA and stop/rewarm when the head
changes. Upload trusted `scripts/crabbox-untrusted-bootstrap.sh` from clean
`main` alongside `--fresh-pr`; it installs pinned Node/pnpm, verifies the SHA
and package-manager pin, isolates `HOME`, installs dependencies, then executes
the requested test. If the broker cannot prove no role or no remote PR exists,
use secretless fork CI. Do not use `hydrate-github`, `--no-sync`, or a
credential-hydrated Testbox workflow.
Unset all `CRABBOX_TAILSCALE*` overrides, force `--network public
--tailscale=false`, clear exit-node/LAN flags, and require `crabbox inspect` to
report public networking with no Tailscale state before uploading any script.

## Published heartbeat installer upgrade

Build a self-contained candidate package, then exercise the npm shell installer
with the published CLI and its original saved config:

```bash
node scripts/package-openclaw-for-docker.mjs --allow-unreleased-changelog \
  --output-dir .artifacts/heartbeat-upgrade --output-name openclaw-candidate.tgz
node scripts/e2e/heartbeat-installer-upgrade.mjs 2026.10.34 \
  .artifacts/heartbeat-upgrade/openclaw-candidate.tgz
```

The opt-in regression checks the owner-only heartbeat written by roster expansion,
both supported disabled intervals, config backups, and an unchanged second standalone
Doctor pass. It installs real published packages and removes its isolated state afterward.
Use `2026.9.7` as the baseline argument for the older supported updater contract.

## Focused Android proof

Select the Android entry when a focused Gradle task needs a fresh Testbox:

```bash
node scripts/crabbox-wrapper.mjs run --provider blacksmith-testbox \
  --blacksmith-workflow .github/workflows/ci-android-focused-testbox.yml \
  --blacksmith-job check --label android-proof -- \
  node scripts/run-android-gradle.mts --proof \
  :app:testPlayDebugUnitTest --tests ai.openclaw.app.AndroidLicenseNoticesTest
```

The Android entry and existing shell preparation action prepare the
same pinned Java/SDK as Android CI and the frozen native-generation dependencies.
The Android entry uses the existing focused runner budget; ordinary focused
Testboxes do not install Android. SDK discovery and the Gradle Java property work
in non-login SSH shells as well as the hydration job.

`--proof` verifies prerequisites before starting Gradle. Unavailable prerequisites
produce one actionable diagnostic and a nonzero result, explicitly recording
that no tests executed. Ordinary Gradle invocations remain unchanged. After
Gradle starts, build/generation failures still do not count as executed tests;
use the selected task's test XML reports to establish execution and results.
Linux ARM cannot provide this proof with Google's x86_64 AAPT2 artifact.

## Testbox runner sizing

For explicitly selected Testbox proof, use the 4-class workflow with a 60-minute
total-job deadline including hydration. Keep the 8-class
rare: record the command and its measured memory need, a smaller-runner OOM,
or a controlled comparison showing lower total billed cost before selecting it.
Existing memory-heavy full-suite Testbox PR gates use this exception. A generic
failure, queue delay, or timeout is not a sizing signal. Keep resource-based
worker limits; do not force higher parallelism on the smaller machine.

Select the exception explicitly with a fresh lease:

```bash
node scripts/crabbox-wrapper.mjs run --provider blacksmith-testbox \
  --blacksmith-workflow .github/workflows/ci-check-high-memory-testbox.yml \
  --blacksmith-job check --idle-timeout 15m \
  --label <task-and-memory-reason> --timing-json -- <command>
```

The high-memory profile uses at most four of the shared 32 Testbox concurrency
slots. Both profiles cap idle time at 15 minutes. Routine proof defaults to
60 minutes; the explicit high-memory workflow retains its four-hour deadline
for known heavy gates. The standard workflow accepts an explicit
`timeout_minutes` input up to 240 minutes, but Crabbox does not forward arbitrary
workflow inputs and `--ttl` does not extend a Testbox job. Do not select a larger
runner merely for more time. Direct-provider `--class` and `--type` flags do not size Testboxes;
workflow selection owns the runner. A profile change needs a fresh lease.
See [runner limits](https://github.com/openclaw/openclaw/blob/main/contributing/ci/runners.md#testbox-spending-limits) for queue behavior.

## Crabbox repository setup

The [Crabbox skill](https://github.com/openclaw/crabbox/blob/main/skills/crabbox/SKILL.md)
owns portable lease, trust, sync, and cleanup procedures. This section owns the
OpenClaw wrapper and workflow inputs. Routine task-needed Crabbox/Testbox use
and task-owned worktrees do not require another confirmation; preserve unrelated
work and existing credential, production, budget, and publication boundaries.

Run trusted OpenClaw remote proof through the wrapper from the repository root:

```bash
node scripts/crabbox-wrapper.mjs run --help
```

Read `.crabbox.yaml` and the resolved provider before running. The repository
default is `boat`, with `.github/workflows/crabbox-hydrate.yml` owning its local
Actions hydration. Explicit Blacksmith Testbox runs use
`.github/workflows/ci-check-testbox.yml`. Keep the resolved provider unless the
requested proof requires another environment; capacity or hydration failure
does not make a different provider equivalent.

When provider readiness fails, the wrapper reports the failed or missing doctor
check names with bounded, sanitized messages and classification hints. Successful
checks and other provider details are omitted; a count identifies additional
failures beyond the summary limit. Errors retain the doctor exit status and
recovery instructions, including login guidance for broker authentication failures.
Use `crabbox doctor --provider <provider> --json` to inspect the full report locally
before sharing it.

The direct `.github/workflows/windows-blacksmith-testbox.yml` workflow runs
native Windows. The wrapper's Blacksmith adapter supports Linux only; explicit
`--provider blacksmith-testbox` prevents automatic Azure routing but does not
enable Windows support. As checked on 2026-09-01, Blacksmith CLI 0.4.57 targets `runner`
and has no native username override, so supported CLI sync/run on this Windows
image remains blocked. Recheck against a newer CLI before relying on this. Native SSH inspection with the per-Testbox key is not CLI end-to-end
proof.

The wrapper checks an executable sibling `../crabbox/bin/crabbox`, then `PATH`,
then the sibling of the Git common checkout. Verify the selected binary and
its source rather than trusting a directory name. The plugin installs a verified
managed copy when the selected executable is missing or outdated. For an explicit
[Crabbox](https://github.com/openclaw/crabbox) source repair, build `./cmd/crabbox`
in a clean task-owned checkout and leave the operator's installation untouched. The existing
`OPENCLAW_CRABBOX_WRAPPER_IGNORE_REPO_BINARY=1` setting skips the first sibling
candidate; a task binary on `PATH` then takes precedence over the common-checkout
candidate. A dirty or occupied sibling is not a reason to stop and ask.

Mantis uses the same plugin-owned discovery and managed installation. Relative
executable overrides and `PATH` entries resolve from its requested `--repo-root`,
and version checks run there with the same environment as lease commands. Its workflows
prepare the executable with `node scripts/crabbox-setup.mjs`; the command prints
the selected binary and verified version as JSON and, in GitHub Actions, adds its
directory to `GITHUB_PATH`. Later QA and media commands reuse that executable.

For a selected trusted Testbox lane:

```bash
node scripts/crabbox-wrapper.mjs run --timing-json -- \
  CI=1 NODE_OPTIONS=--max-old-space-size=4096 \
  OPENCLAW_VITEST_MAX_WORKERS=1 \
  OPENCLAW_TESTBOX=1 OPENCLAW_TESTBOX_REMOTE_RUN=1 \
  pnpm test <path-or-filter>
```

For several commands, use a unique task label and retain the first allocation:

```bash
node scripts/crabbox-wrapper.mjs run --provider blacksmith-testbox --keep --label <task-name> -- <first-command>
node scripts/crabbox-wrapper.mjs run --provider blacksmith-testbox --id <tbx_id> --label <task-name> -- <next-command>
node scripts/crabbox-wrapper.mjs stop --provider blacksmith-testbox <tbx_id>
```

Use the returned lease ID and the same label throughout the task. Codex, Claude
Code, and GitHub Actions also bind reuse to their session or run identity.
Session-owned `warmup --timing-json` can allocate without a label; human shells
use the labeled `run --keep` flow above. Stop has no `--timing-json`.

- Warm from the task checkout. Claims belong to checkout paths; `--reclaim`
  deliberately transfers that ownership and never changes repository identity.
  After a temporary-source run, the wrapper restores retained Blacksmith and
  AWS lease claims to the invoking checkout. A claim transferred elsewhere is
  left untouched. Do not sync or reclaim while another command owns the lease.
- Wrapper reuse requires the local SSH key created by Crabbox. A missing key
  requires a fresh warmup. Leases created directly by Blacksmith remain usable
  through `blacksmith testbox run --id <tbx_id>`, not Crabbox wrapper reuse.
- Every native Testbox run syncs again, including reused leases. `--no-sync`
  cannot preserve a remote baseline. Compare revisions in separate remote
  worktrees within one synced command; never switch refs in the synced root.
- Compound remote shell commands use `bash -lc`, not `sh -lc`; hydration can
  depend on Bash declarations. Testbox's workflow owns Chromium, so do not pass
  Crabbox `--browser` to that provider.
- Keep the lease fingerprint checks described above. No stale-lease override
  for release proof. Direct-provider flags such as `--fresh-pr`, `--full-resync`,
  `--script*`, `--env-helper`, capture/download flags, and `--stop-after` are not
  a substitute for the delegated Testbox workflow.
- For Testbox scripts, run a synced file as trailing command arguments or use
  `--shell`. Active `--script` and `--script-stdin` uploads are rejected before
  source preparation or lease work.

Blacksmith and AWS source capsules keep one private mirror per physical source worktree
under the configured sync root. Later runs enumerate source eligibility again,
compare file identity, size, timestamps, mode, and kind, and copy and hash changed
files. Unchanged source stays in place with warm Git index stat data. Git's staged
tracking and the final raw transport tree use separate indexes, preserving the
same ignored-file and untracked-file selection rules. The wrapper reports copied
and reused file counts and preparation time.
Commits on the same retained source ref keep the mirror reusable; each command
records its captured source witness.

The mirror remains exclusively locked for the entire command, including artifact
preservation and lease-claim restoration. An overlapping run from the same worktree
prints a message and builds an independent fresh capsule. Only completed cleanup
records an idle mirror for reuse; a missing witness, unsupported staging location,
or unresolved owner uses fresh staging. Avoid editing source during freezing;
the capsule uses its captured selection and bytes without a final source rescan.
Cache metadata, payload, witness repository or ref, or Git-version mismatches
rebuild cold before upload. Source enumeration and metadata checks still scale with the repository;
source-byte copying and hashing scale with changed files on warm runs.
Private mirrors disable Git hooks and fsmonitor; source enumeration also disables
fsmonitor in mirror mode. Other active Git callbacks retain the preparation hold
and cannot make a reusable cache. Ordinary fresh-capsule behavior is unchanged.

Different worktrees share a short allocation lock. A busy allocator prints
`[crabbox] waiting for source mirror allocation...` and waits up to 120 seconds
before falling back to a fresh capsule. Per-mirror validation, cold preparation,
and eviction's payload deletion run under the slot lock without holding allocation.

Before source preparation, including warm reuse, the wrapper trims completed idle
mirrors toward an 8 GiB payload budget and expires copies idle for 24 hours.
Copies whose source worktree disappeared go first, then the oldest copies;
the requested worktree is kept last when alternatives exist. Cleanup also runs
when free space falls below 2 GiB (or the configured minimum, if higher), before
the existing disk guard, and rechecks free space after removal. Setting
`OPENCLAW_CRABBOX_SYNC_MIN_FREE_BYTES=0` disables disk-pressure cleanup and the
disk guard; age, byte-budget, and mirror-slot cleanup still apply. Active, held,
unknown, and interrupted copies stay protected.

Each foreground pass removes at most four copies and starts no further inspection
after five seconds. An inspection already started retains its native 60-second
timeout, and a started deletion finishes before returning. A large copy can therefore
extend the pass beyond five seconds. Timed-out or incomplete holder checks retain
the copy; a busy host can delay cleanup on subsequent commands too. The next command
can continue trimming once verification succeeds. Payload sizes, including private Git data, are recorded during
normal preparation without scanning every cached tree. Older mirrors with unknown
sizes still qualify by age, vanished source, or disk/capacity pressure; unknown size
is reported separately from measured bytes. Older wrappers reject the additional
receipt field conservatively; use the current wrapper for reuse and recovery.

The sync root still admits at most 32 mirror slots. Cleanup uses exclusive locks
and checks for live users before deletion; allocation never bypasses a refusal.
Slot pressure applies only when a command needs a new mirror. When the command
that held a slot has stopped, the next command frees the slot. The copy itself
stays where it is and keeps every recovery requirement. Slots that are active,
under recovery or have unknown metadata stay protected and count toward the limit. If no slot can be safely reclaimed, the run uses ordinary
fresh staging. `staging inspect` identifies idle mirrors, and
`staging recover <id>` can remove one under its exclusive lock.
Interrupted commands retain the existing witness, claim, and diagnostic recovery
requirements.
An eviction records disposal before deleting bytes and keeps its slot reserved
until deletion finishes. If interrupted, `staging inspect` reports the recorded
disposal as a recovery candidate; `staging recover <id>` can resume it after
acquiring the exclusive slot lock. Replaced directories and
unknown metadata remain protected. Concurrent allocators recheck capacity after
deletion; a slot being disposed still counts toward the 32-slot limit.
A separate disposal receipt survives the final directory and lock removal, so
recovery can finish interrupted namespace cleanup even after the payload receipt
is gone. Recovery preserves an already-recorded disposal instead of rewriting it.
Slots whose producer already removed the payload also receive a cleanup record;
that record requires the payload root to stay absent and never authorizes deleting
a replacement root. Both forms block slot reuse until cleanup completes.
Private Git objects reaching 256 MiB trigger a cold rebuild on the next reuse,
bounding retained object history without pruning objects behind saved indexes.

When remote sync uses an isolated checkout, the wrapper preserves native
`.crabbox/runs` and `.crabbox/captures` outputs together beneath a fresh
`.crabbox/wrapper-artifacts/run-*` directory before removing that checkout or
returning its mirror to the idle cache. Verified native outputs are removed from
an idle mirror so later runs retain only their own diagnostics.
Other native `.crabbox` state uses ordinary full checkout disposal after artifact
preservation; the next run builds a cold mirror. Mirror locks release automatically
when their process exits, but an unresolved admitted consumer still requires the
existing staging recovery checks before its snapshot can be removed.
Repeated runs retain separate evidence even when native filenames match. The
wrapper prints the old-to-new root mapping; native logs and generated proof may
still reference the old paths. A preservation error fails the wrapper and retains
the temporary checkout at the reported path for manual recovery, preserving the
child's nonzero exit code. The wrapper rejects symlinks in artifact trees
and destination parents, and copies only regular files and real directories.
Retained files use mode `0600` and new directories use `0700` on POSIX systems.
If preservation fails, recover the outputs from the reported checkout before
removing it. Recognized unchanged partial copies are removed; a partial destination
that cannot be verified is retained and reported with the original outputs.

On normal completion or a supported POSIX interrupt, the wrapper settles its
child process tree and output streams before restoring retained lease ownership, preserving
artifacts, and removing disposable source. Allow the wrapper to finish after
Ctrl-C; additional signals reuse that shutdown and its bounded escalation.
A package-manager proxy can return its interruption status before the wrapper
finishes. That status or remote lease completion alone does not establish that
local cleanup finished.

After a successful Linux command exit, the wrapper waits up to two minutes for the
independent staging writer to finish and record its closure receipt. It returns
as soon as the writer closes. A timeout or receipt failure leaves the source
protected. If the receipt arrives later, use the per-ID recovery command below.

After a failed Linux command, or one ended by a signal, the writer asks processes
the command left behind to stop, then ends any that remain within a short limit.
Once the closure receipt is recorded, the wrapper preserves artifacts and cleans
up the source as after a successful command. Unconfirmed closure still leaves the
source protected.

When that writer runs a provider with SSH transport to a non-Windows target, the
wrapper first starts the selected Crabbox binary's SSH transport owner outside
the writer, in the run's working directory and environment, with the run options
the owner lists. Persistent SSH connections then belong to that owner instead of
the writer, so later runs can reuse them without delaying the closure receipt.
The owner stops after the writer closes; the connections keep their normal idle
expiry and lease cleanup. If the owner does not start, or checking for it times
out, the wrapper stops before the run. Crabbox releases without this owner still
run one-shot commands as before, but the wrapper stops before a run on a lease
that can outlive it (`--id`, `--lease-id`, `--keep`, `--keep-on-failure`,
`--pool`, or a `--stop-after` policy other than `always`) and asks for a newer
release.

Cleanup errors are reported and make an otherwise successful invocation fail;
an existing nonzero command or cancellation status is preserved. If child
termination cannot be verified, the wrapper retains its local inputs and reports
that recovery is needed. A failed retained-lease ownership restore also retains
the checkout; restore that lease to the original repository or stop it before
removing the checkout. Stop any remaining owned processes before recovering
artifacts or removing their temporary inputs.

The wrapper records future temporary checkouts only when staging is provably
outside the source repository, using private recovery metadata beside the payload.
The default `~/.cache/openclaw/crabbox-sync` location normally meets this condition.
Configured repo-local roots, including ignored directories such as `.artifacts/`,
continue to work through ordinary unmarked staging and cleanup. They receive no
recovery receipts or manifests and remain protected after abrupt loss. Uncertain
placement also uses that compatible unmarked path.

Changing the configured root or ignore rules does not create new recovery metadata
inside the repository. Existing copies at another root are not moved or adopted;
select that root to inspect them. This feature does not filter existing user data,
broader source scopes, or explicit raw workspace mounts. Inspect recorded copies with:

```bash
node scripts/crabbox-wrapper.mjs staging inspect
node scripts/crabbox-wrapper.mjs staging recover <id>
```

These local commands use the existing Crabbox binary without installing it,
starting a provider, changing claims, or stopping a lease. During verification,
supported POSIX interrupts cancel owned subprocesses and wait for their cleanup
before releasing recovery's own lock. Let shutdown finish before retrying.
Synchronous disposal may already have completed when a late interrupt is observed.
Abrupt recovery loss or unverified child cleanup still leaves the lock protected;
recovery does not reclaim old locks from PID absence. Recovery checks the
original native claims namespace, verifies a recorded snapshot against an
independently retained Git ref, and verifies saved diagnostics before deleting
unchanged staging. The disposable transport index may change its Git cache bytes,
but its paths, modes, and staged blobs must still match the sealed source and
transport bundle. Older capsules also allow the one final root tree that native
sync derives from those same entries; other changed or added Git files remain
protected. New capsules write that tree before sealing. A claim that still names
staging requires an operator to stop
the exact lease or explicitly reclaim it from the real repository, then retry.
Changing `HOME` or `XDG_STATE_HOME` cannot establish absence in the old namespace.

A prepared capsule with no admitted consumer can be recovered after its owner
disappears. After an interrupted run on macOS, retry `staging recover <id>`
after the same Mac restarts. If the receipt identifies that Mac and an earlier
boot, recovery can establish that the original writers have exited. A missing
PID during the same boot is insufficient. Recovery still refuses live users
and requires the original claim checks, retained source and saved diagnostics.
On Linux, newly recorded runs can use a separate process owner to record closure
after their entire writer tree exits, even if the wrapper was killed. A live
writer, an interrupted process owner without recorded closure, and older admitted
copies without settlement still prevent recovery. Supported recovery still checks
claims, source, diagnostics, and live users before removing a copy.
Git configurations that may launch preparation helpers, or additional local Git
seed preparation, can also leave a writer hold. Parent-command completion cannot
certify those helpers. The macOS reboot check applies only to interrupted copies
still marked as admitted. Earlier experimental receipt versions remain protected.
Explicit recovery can retry pending diagnostic preservation after a destination
problem is repaired. Artifact or claim failures remain held until resolved.
If the original checkout is gone or has been replaced, recovery saves the
diagnostics under `.crabbox/wrapper-artifacts/` in the verified source's common
Git directory. It leaves the old checkout path alone. If diagnostics were
previously recorded, the staged files must still match their recorded paths
and contents before recovery can save another copy. Once removal has started,
the original saved diagnostics must still verify.

Dirty source requires another retained copy of the exact snapshot. After deliberately retaining
that snapshot in an independent Git repository and named ref, select it explicitly:

```bash
node scripts/crabbox-wrapper.mjs staging recover <id> \
  --witness-repo /path/to/retained-repository --witness-ref refs/heads/saved-source
```

Witness verification checks the selected ref's connectivity and independently reads and
hashes every required source blob without fetching. Partial clones can serve as witnesses
when the recorded commit, its source tree, and every required blob are already local;
missing promised objects from unrelated history do not block recovery. Missing required
source bytes, alternate object stores, and shallow history still prevent removal.
Existing capsules refused only because of partial-clone metadata can be retried with the
updated wrapper using the same `staging recover <id>` command. No receipt or Git
configuration edits are needed.
For settled capsules, the same witness can also preserve regular-file outputs added
outside the sealed source and Git metadata. Retain their exact relative paths, modes,
and bytes in the selected ref before retrying recovery. Recovery verifies those
outputs again before removal; changed sealed files, added symlinks, and files or
directories absent from the witness remain protected. This does not
replace recorded writer settlement or diagnostic preservation. Failure downloads
using `--download-on-failure remote=local` resolve relative local destinations
from the original checkout, just like successful downloads, instead of staging.
On Git 2.50+, it skips unrelated reference-database checks, so stray files such as
Finder `.DS_Store` under `.git/refs` do not block recovery. Explicit `staging recover`
scales its work budget with witness object storage: 120 seconds plus 30 seconds per
GiB, at most 30 minutes.
Failure reasons distinguish an exhausted budget, reference-database errors, and
missing or unconnected objects.

Recovery does not create backup repositories, archives, or permanent refs. A stage's
own Git objects or bundle do not count as another copy. Live or uncertain owners,
unverified writer shutdown, interrupted recovery ownership, substituted metadata,
other hosts or PID namespaces, and historical unmarked directories remain protected.
New receipts record platform, stable host identity, boot ID, and PID namespace.
A different boot on the same host and PID namespace proves the old producer is
absent; recovery does not probe its potentially recycled PID. Same-boot recovery
still checks PID absence. Missing host provenance and legacy domain mismatches
remain protected unless explicitly qualified below.
Idle mirrors retain their separate exclusive-lock recovery contract. Directory
ownership records include the resolved filesystem path, inode, birthtime, and macOS volume
UUID, so APFS device-number changes across reboots do not invalidate that identity.
Legacy device/inode records accept a macOS device-only change only when the
directory predates its receipt and the existing path and ownership checks pass.
Inspection never rewrites receipts; successful owner updates persist the stronger
identity and retain the original timestamp bound for remaining legacy evidence.
Changed identities, unknown siblings, and incomplete metadata remain protected.
If a recorded volume UUID cannot currently be verified, recovery also remains
protected until the OS volume lookup succeeds.
Full worktrees also remain
protected because hooks, filters, and raw source require separate proof. Their
ordinary cleanup retains the remaining staging if exact Git registration removal
fails, including its receipt when registration was eligible. Repo-local copies
remain unmarked. There is no global worktree prune or blanket force-recovery option.

For one legacy capsule from an earlier boot of this host, inspect eligibility first:

```bash
node scripts/crabbox-wrapper.mjs staging inspect <id> --same-host-prior-boot
```

This is read-only: it does not create locks, update receipts, preserve outputs, or
delete staging. It returns `eligible`, the exact `receiptSha256`, and any refusal.
Only after reviewing that specific copy, confirm the same host and prior boot:

```bash
node scripts/crabbox-wrapper.mjs staging recover <id> \
  --confirm-same-host-prior-boot --receipt-sha256 <digest-from-inspection>
```

Confirmation requires a pre-boot receipt mtime, a different legacy domain when
recorded, current host/boot evidence, and matching UUID-backed sync-root and
directory identities. UUID-unavailable filesystems cannot use this legacy path.
The original timestamp is retained across confirmed retries; each retry still
requires a new explicit confirmation bound to the current receipt bytes.
The confirmation is recorded in the receipt and command result, never reused as
automatic authorization. It does not replace metadata completeness, settlement,
native-claim, independent-source, or diagnostic-preservation checks.

Recovery checks local users with bounded `lsof` scans and refuses live users,
incomplete output, or unavailable inspection. Mount-stat warnings outside the
staging paths do not block recovery; warnings for a containing filesystem or a
mount inside staging still do. Other diagnostics remain refusals. Only the recovery process's exact
held mirror-lock file is exempt. Recovery reacquires its exclusive locks and
revalidates receipt, identities, and producer-absence evidence after awaited work.
Per-ID `staging inspect <id>` also previews ordinary recovery; idle mirrors and
completed disposal records retain their separate slot-locked workflow.

`staging inspect` reads at most 64 bounded headers with a 250-ms soft budget after
the initial volume lookup. This scan does not hash payloads, search Git history, or
query a provider. Use `staging inspect --after <nextCursor>` to page the local report
with its returned cursor. Inspection reports incomplete scans and elapsed time;
per-ID recovery verification is separately bounded and can take longer.

Use `staging inspect` to find retained staging, then `staging recover <id>` for one
selected candidate. Ordinary commands do not scan or recover unrelated abandoned
staging. Mirror allocation retains slot-locked eviction, including resuming
eligible recorded disposals. Ordinary commands clean up their own successful or
dirty-source staging without an independent recovery witness. Unsupported
filesystem durability, including native Windows directory flushes, prevents orphan
recovery while preserving ordinary operation.

These are local artifacts, not published or fully sanitized proof. Blacksmith's
native failure bundle contains captured stdout/stderr and diagnostic metadata;
it does not automatically include remote UI screenshots or reports. Retrieve
those separately before stopping the owned Testbox, and inspect all artifacts
for secrets and private data before sharing.

The native Windows Testbox idle monitor uses the running `sshd` service's local
listener ports, not Blacksmith's externally forwarded SSH port. Established SSH
connections keep the job alive; the `~/.testbox-last-activity` modification time
covers short commands between the 30-second polls. Once neither indicates recent
activity, the configured idle timeout still ends the job.

The shared skill's command placeholders map to the focused commands in this
guide. Its trusted bootstrap is `scripts/crabbox-untrusted-bootstrap.sh`; the
untrusted path above invokes the installed trusted CLI, never the PR's wrapper.
For an explicitly selected local-container lane, the existing example image is
`node:24.22.1-trixie` and the install command is
`corepack pnpm install --frozen-lockfile --store-dir .pnpm-store`, followed by
the chosen test. Keep `--no-hydrate` and a repository-local dependency store
when host caches cannot cross filesystems. The OpenClaw broker login endpoint
is `https://crabbox.openclaw.ai`; normal brokered validation does not require
asking for AWS keys.

Live Gateway, channel, and agent-turn proof uses an isolated
`OPENCLAW_STATE_DIR`, a free port, and the real user path. Test-only plugin
artifacts may use `OPENCLAW_ALLOW_PLUGIN_INSTALL_OVERRIDES=1`; that does not make
them official installs. Before sharing WebVNC, inspect a screenshot of the
working app. Keep proof media out of the product repository and compare source
hashes before and after generator runs. If a final timing result is written but
portal synchronization hangs, interrupt only the task wrapper and independently
verify lease cleanup; never stop the operator's Gateway.
