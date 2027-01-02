---
summary: "Local command equivalents, shrink-only ratchets, and Crabbox remote proof"
title: "Local checks and Testbox"
read_when:
  - You want to reproduce a CI lane on your own machine
  - You are producing Testbox or Crabbox proof for a pull request
---

## Local equivalents

Changed-file, backport, and Plugin SDK comparisons acquire missing commit objects
from `origin` with normal history negotiation before reading their trees. They
retain the clone's blob filter, refs, and `FETCH_HEAD`; unavailable local ref names
remain errors. Local-availability probes do not fetch implicitly.

Strict managed commands join their process group and captured output before
releasing temporary resources. A leader can exit before an unreferenced helper
finishes responding to stdin EOF, so normal POSIX exit reserves half the existing
cleanup budget for natural group drainage and half for forced cleanup. Requiring
forced cleanup still fails the command; live or uninspectable groups and output
that remains open never count as successful completion. Zombie-only groups are
already terminated, even when their new parent has not reaped them yet.
Cancellation during natural drainage forwards its signal immediately; its grace
ends no later than the original halfway point, preserving the recovery allowance
and total cleanup deadline.

The complete channels and gateway-methods test projects prepare their native worker
artifacts before starting the test process. Cold compilation therefore does not
consume the test-output watchdog's deadline. Focused selections retain lazy
preparation; the watchdog and compiler cleanup rules remain unchanged.

The lint wrapper owns Go resource limits for current CI. It applies them on
hosts with fewer than eight available CPUs or less than 24 GiB of memory,
without applying lint defaults to declaration preparation. Explicit Go settings
remain inherited. Frozen revisions retain the workflow limits because their
wrappers can predate this policy.

Bounded core and eight-directory plugin lint shards can use two lint threads,
four Go CPUs, `GOGC=100`, and an 8-GiB soft Go heap target on Linux CI. The batch
owner must admit one child on at least four CPUs and 15 GiB of verified capacity;
each child also requires 14 GiB of available memory for core or 10 GiB for plugins.
The child verifies that its arguments match the admitted shard. Larger plugin
chunks, unbounded commands, parallel children, and unknown memory keep their
existing limits. Explicit thread and Go settings remain inherited. The larger
heap target reduces repeated garbage collection without changing lint rules,
target files, or declaration preparation.

The runtime topology CI job also supplies `GOGC=30` and `GOMEMLIMIT=3GiB`
defaults to `pnpm check:architecture`, preserving caller overrides. Both import
cycle checks and the remaining architecture checks inherit these settings.
The memory target is soft: a four-CPU, 15.42-GiB Testbox comparison on Node
24.21.0 measured peak checker/compiler process-group RSS of 14.24 GiB without
the defaults and 11.31 GiB with them; peak swap use fell from 4.74 GiB to zero.
Two hosted runners shut down during the native Madge check, but their logs did
not establish a kernel OOM. These measurements support reducing memory pressure,
not a hard 3-GiB RSS cap or a confirmed cause for those shutdowns.

On serial hosts with less than 24 GiB of memory, full lint runs core targets in
five disjoint batches and plugins in smaller chunks. These runs retain the same
type-aware rules and TypeScript configuration while bounding checker caches.
Automatic Linux CI on at least four CPUs and 15 GiB of verified memory capacity
uses sixteen-directory plugin chunks to amortize type-graph startup. Capacity
includes physical RAM and ancestor cgroup limits. Smaller or unknown capacity,
local runs, Windows, explicit plugin stripes, and explicit serial selections keep
eight-directory chunks. Explicit split-core and parallel execution selections
remain unchanged.

Oxlint's type-aware backend discovers `src/tsconfig.json` and `ui/tsconfig.json`
separately. Both inherit the root compiler options, include shared ambient
declarations, and follow imported dependencies. Every existing lint target and
rule still runs, including source CommonJS test preloads. The CLI `--tsconfig`
option controls import resolution; it does not replace these discovery projects.

Each core type job runs up to two compiler processes. See [type-check jobs by target](runners.md#type-check-jobs-by-target)
for the full and paired layouts. Each graph uses incremental project mode because
solution-build mode can miss an added root whose timestamp predates restored
build information. The job log shows elapsed time per graph.

CI type jobs start without restored compiler state. Updating older build information
can require declaration-signature computation and dependency invalidation that a
fresh check avoids. A same-checkout six-graph comparison with one-hour-old state
took 295.27 seconds versus 157.81 seconds cold; both runs checked every graph.
CI therefore does not publish or restore `.artifacts/tsgo-cache`, including in the
changed-graph queue. Local commands retain incremental state for repeated checks
in the same checkout.

Oxlint keeps `eslint/no-redeclare` enabled for JavaScript. For `.ts`, `.tsx`,
`.mts`, and `.cts`, `tsgo` owns declaration validity, including intentional
type/value pairs with the same public name. `eslint/no-var` remains enabled
for all source formats; the compiler does not reject every `var` redeclaration.

`eslint/no-eval` rejects direct and indirect evaluation by default. Only
`extensions/qa-lab/src/web-runtime.ts` allows indirect evaluation, because QA
scenario scripts need page-global declaration semantics that Playwright's
expression evaluation does not preserve. Direct evaluation remains an error
there. Tests that execute emitted browser scripts use isolated `node:vm`
contexts instead of process-global evaluation.

```bash
pnpm changed:lanes                            # inspect the local changed-lane classifier for origin/main...HEAD
pnpm check:changed                            # optional smart local check: changed formatting/typecheck/lint/guards by boundary lane
pnpm check                                    # optional broad local check: prod tsgo + sharded lint + parallel fast guards
pnpm check:test-types
pnpm check:timed                              # same gate with per-stage timings
pnpm build:strict-smoke
pnpm check:architecture
pnpm test:gateway:watch-regression
OPENCLAW_TUI_PTY_INCLUDE_LOCAL=1 node scripts/run-vitest.mjs run --config test/vitest/vitest.tui-pty.config.ts
pnpm test                                     # vitest tests
pnpm test:changed                             # cheap smart changed Vitest targets
pnpm test:ui                                  # Control UI unit/browser suite
pnpm ui:i18n:check                            # generated Control UI locale parity (release gate)
pnpm native:i18n:baseline                     # update source-owned native extraction inventory
pnpm native:i18n:verify                       # source inventory + Android/Apple localization safety
pnpm native:i18n:check                        # strict local translated/platform-generated parity
pnpm test:channels
pnpm test:contracts:channels
pnpm check:docs                               # docs format + lint + broken links
pnpm build                                    # build dist when CI artifact/smoke checks matter
pnpm ios:build                                # generate and build the iOS app project
pnpm ci:timings                               # summarize the latest origin/main push CI run
pnpm ci:timings:recent                        # compare recent successful main CI runs
pnpm ci:timings:trend                         # 72h main baseline; latest 12h versus prior 12h
node scripts/ci-run-timings.mjs <run-id>      # summarize wall time, queue time, and slowest jobs
node scripts/ci-run-timings.mjs --latest-main # ignore issue/comment noise and choose origin/main push CI
node scripts/ci-run-timings.mjs --recent 10   # compare recent successful main CI runs
node scripts/ci-run-timings.mjs --trend-hours 72 --compare-hours 12 --detail-runs 100 --output .artifacts/ci-timings/trend.json
pnpm test:perf:groups --full-suite --allow-failures --output .artifacts/test-perf/baseline-before.json
pnpm test:perf:groups:compare .artifacts/test-perf/baseline-before.json .artifacts/test-perf/after-agent.json
pnpm test:startup:memory
pnpm test:extensions:memory -- --json .artifacts/openclaw-performance/source/mock-provider/extension-memory.json
pnpm perf:qa --target-root . --output-dir .artifacts/qa-performance/local
```

Native locale checks remain strict locally. With `CI=true` or `CI=1`, the native
check warns about obsolete translation IDs, Android generated rows, and Apple catalog
rows awaiting the serialized locale refresh. Android warnings require standard, unreferenced,
noninterpolated obsolete rows whose removal leaves every other byte unchanged.
Apple warnings require standard plain generator rows absent from the active
inventory; removing those rows must leave the exact generated catalog, including
metadata. Obsolete rows still need valid dictionary and string-unit structure for
Xcode, but do not need active locales or translated/nonempty copy. Unsupported
metadata and variation shapes retain strict parity checks.
Missing active translations or resources, active placeholder drift, invalid
artifact syntax, and other generated-output differences remain blocking. Generator sync
and the standalone Android and Apple checks retain their strict behavior.

### Independent full-check stages

`pnpm check --stage <name>` selects from the existing `preflight`, `typecheck`,
`lint`, and `policy` stages. Repeat the option to select several stages; execution
keeps canonical order and runs each selected stage once. Omitting the option
retains the complete check. `--base`, `--include-test-types`, and
`--include-architecture` keep their usual meaning.

The npm source preflight uses five isolated workers: ordered `preflight` and
`policy` in one invocation, full production/test `typecheck`, core lint, plugin
lint, and scripts lint with controller, i18n, stylesheet, and formatting checks.
The lint workers reuse the canonical `--only` selectors; per-runner shard and
memory limits stay unchanged. The aggregate source receipt requires every
worker to succeed. This trades three extra checkout/install setups for overlap,
not less source coverage or guaranteed full-release wall-time savings.

Frozen sources whose successful help output does not advertise `--stage`, or
whose lint runner lacks `--only` selectors, run the original complete check
once in the guards worker instead. The other workers report an intentional
no-op. Capability-probe failures remain failures.

### Delegating changed compilers in CI

`check:changed --delegate-compilers` retains the selected formatting, lint, guards,
owner tests, and graph-boundary check. The changed-check planner exposes the removed
compiler work as `delegatedTypeGraphs`; it does not infer compiler commands from
printed output. Narrow core-test checks keep their shared boundary inventory inline.
The aggregate `tsgo:all` project-reference build also stays inline.

A CI caller must give `ci-check-plan` the same exact changed paths and base commit,
with `typeGraphBoundaryOwner: "changed-check"`, then execute every returned type row
through the native compiler runner. Pass those paths explicitly to `check:changed`
so both planners use the same scope rather than a separate trivia-filtered diff.
Keep noncompiler checks in the changed-check lane; do not also select a native lint
lane. Compiler jobs and the changed-check job are all required for success. Omitting
compiler jobs is not successful changed-file proof. The default CLI is unchanged.

### Opt-in compiler evidence

Keep `pnpm check:timed` (or `check:changed --timed`) for stage timings and
`pnpm tsgo:profile <graph> --deep` for deliberate multi-pass graph/pprof analysis.
For evidence from the compiler invocation you are already running, set
`OPENCLAW_TSGO_METRICS_DIR=.artifacts/tsgo-metrics`. Each `run-tsgo` invocation
writes a separate JSON artifact on ordinary local developer machines; neither
metrics nor `OPENCLAW_TSGO_PPROF_DIR` requires `OPENCLAW_LOCAL_CHECK_MODE=throttled`,
CI, or a server-specific setup. Unset or blank metrics means no metrics imports, checks,
files, or additional output on the normal path. This also works for test shards
and compiler stages reached through the timed check wrappers. It does not add a
compiler invocation or change the compiler arguments, limits, deadline, signals,
or cleanup policy. Metrics write failures warn without replacing compiler results.

Artifacts record the effective command and exit/error/signal, managed wall time
(including cleanup, excluding evidence I/O and artifact-ownership admission),
revision, tracked-dirty status, installed native compiler/Node versions, lockfile
digest, OS, and effective Go limits. Unknown provenance is `null`; tracked-dirty
status does not account for untracked inputs. Commands and paths can contain
private local information: inspect and scrub artifacts before sharing them.

On Linux, opt-in sampling reads the compiler process's `/proc` CPU counters
(all threads) and RSS high-water mark every 100 ms. CPU and peak RSS are explicitly
**sampled lower bounds**, not exact end-of-process totals or process-tree memory.
They can miss the final interval; very short runs or restricted procfs can have no
usable samples. Missing statistics are `null` with a reason, never zero-filled.
macOS and Windows report unsupported resource sampling; wall time and provenance
remain available. No wrapper process changes signal ownership.

An explicit `--tsBuildInfoFile` supplies before/after SHA-256 evidence. Its presence
is not a cache hit: `hit` stays `unknown`, and the OS page cache is `uncontrolled`.
Changed, readable JSON build metadata supplies total, root, and non-root/transitive
file counts, including library/declaration inputs. Unchanged, absent, oversized
(over 32 MiB), or unsupported metadata leaves counts unavailable rather than
attributing a stale graph to this run. Implicit cache paths and solution-build
caches are not inferred. No `--listFiles`, `--showConfig`, or diagnostics pass is
launched to fill a missing field. Use the existing `tsgo:profile` tool when you
intentionally need those additional passes.

For a bounded comparison, use the same frozen install, source revision, resource
limits, machine, and project for three absent-build-info/reuse pairs:

```bash
mkdir -p .artifacts
benchmark_dir=$(mktemp -d .artifacts/tsgo-benchmark.XXXXXX)
for repeat in 1 2 3; do
  pair="$benchmark_dir/$repeat"
  mkdir -p "$pair"
  OPENCLAW_TSGO_METRICS_DIR="$pair/cold" node scripts/run-tsgo.mjs \
    -p tsconfig.ui.json --incremental --tsBuildInfoFile "$pair/cache.tsbuildinfo" || break
  OPENCLAW_TSGO_METRICS_DIR="$pair/warm" node scripts/run-tsgo.mjs \
    -p tsconfig.ui.json --incremental --tsBuildInfoFile "$pair/cache.tsbuildinfo" || break
done
```

Honor the host's existing build lock and resource policy around this command tree;
do not run the pairs concurrently. Stop and investigate any nonzero compiler exit
before interpreting timing. “Cold” here means only that this pair's build-info file
was absent; it does not mean cold OS/dependency caches. “Warm” means reuse was
attempted with identical inputs, not a proven cache hit. Compare medians and the
range, report all exits and missing fields, and keep before/after revisions and
lockfile/toolchain digests beside the results. Do not delete shared caches, drop OS
caches, or relax resource caps to manufacture a favorable comparison. The recipe
creates only a new benchmark directory and leaves normal caches untouched.

For CPU/heap investigation, reuse `OPENCLAW_TSGO_PPROF_DIR` with a distinct directory
per measured invocation, or use `tsgo:profile --deep`. Go profiling requests select
tsgo even when tsrs is the default checker. An explicit `OPENCLAW_TYPECHECKER=tsrs`
combined with `--pprofDir` fails rather than silently omitting profiles. Keep Go-only
profiling outside tsrs-versus-tsgo timing pairs.
The evidence records the effective `--pprofDir`; it does not manage or delete those
profiles. These measurements are developer evidence, not a CI pass/fail threshold.

The Gateway watch regression check starts its idle CPU window only after readiness
and the settle period. Startup and early-exit failures still fail the check. Missing
CPU samples from an otherwise valid window fail measurement; whole-run CPU is
reported separately and never compared with the idle thresholds.

The check joins the timed watch process and its output before taking the post-run
snapshot or removing its private HOME. If cleanup cannot be confirmed, the check
fails and retains that HOME for inspection; `watch.home.txt` in the output
directory records its path.

The native source gate covers catalog-owned macOS, iOS, and shared Apple source
roots. Linux-runnable source extraction requires explicit typed localized formats
(for example, `String(format: String(localized: "Expires in %lld minutes"), minutes)`
for an `Int`) instead of arbitrary Swift interpolation. Constrained inflected
count resources are supported on both platforms. Use explicit verbatim text for
user, system, or already-localized data.

For staged checks, `pnpm check:changed --staged` compares the index with `HEAD`.
Use `pnpm check:changed --staged --base <commit>` to compare the index with an
explicit commit, including during a pending merge. Path selection, package
classification, and the staged ratchets use that same base. Without `--staged`,
the default comparison base remains `origin/main`.

Delegated staged checks carry the selected paths and comparison base to the
remote checker. Crabbox synchronizes working-tree files, not the local Git
index, so remote results describe those materialized files rather than an exact
copy of the staged snapshot. Keep the intended proof files consistent before
using that route.

## Workflow lint tools

Run `pnpm check:workflows` from the repository root. It checks the workflow
files with upstream actionlint and zizmor, then checks the CI Git owner script,
composite action inputs and conflict markers.

The command uses actionlint built from the revision in `.pre-commit-config.yaml`.
If the installed version differs, it reuses a verified local build or tries
`go install` for that revision, then the pinned Go hook. The checker builds once
in a private temporary directory. It saves the verified executable for offline use
when the cache permits and removes the temporary directory after the run. If the cache
fills up, the temporary build still works. If Go cannot install the revision, the
checker tries the pinned hook without a second download attempt.
On Unix, new Go and Cargo builds use private
permissions even with a shared umask. A mismatched cached build stops the run.
An inaccessible or shared Go cache leaves the pinned hook available, even after a successful build.
Go can append `+dirty` when it builds inside that cache. The checker accepts
this suffix only for a completed hook with the pinned Git revision and no
changes to tracked files. This check leaves the restored Git index untouched.

If a hook needs to be set up, the checker looks for prek 0.6.2 on PATH. On
Windows this includes a global npm installation of `@j178/prek`. Both the
plain Cargo version and the official release build with its Git revision
are accepted. The checker verifies the two repository pins before launching a
scanner. With the checked-in settings, the tools receive regular `.yml` and `.yaml`
files in `.github/workflows` in filename order. An installed or Go-built
actionlint also follows links to regular files and rejects directories,
broken links and other non-file inputs with a workflow suffix. The stock
hooks skip non-regular entries.

On Windows, the checker enables [long paths](https://gitforwindows.org/faq.html)
for Git in the hook process. This lets Git check out actionlint's nested
fixtures in a deep cache without changing your Git configuration.

The checker batches long paths to fit the Windows command line. It checks later batches after lint findings. For zizmor,
each serial hook group needs at least one usable file, even when the checker
splits a group across several commands. When a completed hook is available, its executable
path counts toward the group size even if zizmor runs from PATH. Otherwise the
checker counts the hook name. It prints every skipped-file warning and reports one
empty-input error for a group only if none of its commands audited a file. Each group fits within 30,720 UTF-16
code units on Windows. On Linux and macOS, the checker subtracts the environment
and 2 KiB of headroom from `getconf ARG_MAX`, then limits groups to 4–128 KiB.
It also looks for `getconf` in `/usr/bin` and `/bin` when the tool path is
restricted. If the query fails, Linux uses the process stack limit on glibc or
the 128 KiB limit on musl. macOS queries `kern.argmax` with `sysctl`. If the
checker cannot determine the limit, restore `getconf` and retry.

The checker inspects the indexed hook checkout even when Git supplies a different
working tree or index. It uses the hook’s `language_version` first, then the
repository’s `default_language_version`. Without either setting, it prefers the
completed environments from the v2026.12.26 workflow (`python3.14` for zizmor and
`system` for actionlint). If those are missing it tries other completed versions
in descending natural order. The cache index does not record which interpreter
a previous local run used.

To skip one scanner, use `SKIP=actionlint pnpm check:workflows` or
`SKIP=zizmor pnpm check:workflows`. The repository checks still run.
The standard actionlint hook runs with `SKIP`, `PREK_SKIP` and `PREK_BINARY`
cleared after selection. The checker tries an installed prek 0.6.2 first.
On platforms with a prek npm package and a cached actionlint hook, it checks
whether pnpm can run that version offline. If pnpm cannot launch or validate
the hook, it tries an installed `pre-commit` or `python3 -m pre_commit` before
asking pnpm to download prek. The checker asks the downloaded package for
its version first. If pnpm cannot fetch it, the checker tries the temporary
pre-commit environment. A version mismatch stops the check. After verification
the checker runs the package offline and propagates any hook failure.
Stock hooks split long file lists into batches.
An installed runner can still need Git or Go downloads on its first run.

The checker requires the pinned upstream hook for each scanner. If you
change a hook, repeat its ID, use the scanner name as an alias or add
global settings, the checker uses a hook runner. Local and third-party
hooks with the same ID or alias run alongside the scanner. The five remote
manifests pinned in this checkout have no aliases. After a revision change
or when you add a repository, the runner resolves possible aliases from
the new manifest. Update `manifestsWithoutAliases` only after checking
that manifest. It passes that scanner's hooks together in
configuration order, with the global settings, original `SKIP` and all
candidate workflow paths. The runner handles filename expressions, file
types, stages, aliases, `always_run`, `pass_filenames` and `fail_fast`.
For `script` and `unsupported_script`, pre-commit runs the entry from the cached
checkout. The checker inspects that tree once per active checkout, including
nested scripts. If another user can change it, the runner uses a private store.
A skipped script only needs the checkout and manifest to resolve its definition.

The checker resolves YAML aliases before selecting hooks, so an anchor on a
different hook can still supply a value. It leaves plain scalars such as
`0129` for the runner to interpret and preserves explicit tags and quoted strings like
`"0123"` and `"no"`. It also preserves blank settings. For example, prek
treats a blank `stages:` as unset and pre-commit rejects it.
Pre-commit resolves hook definitions before applying `SKIP`. It can fetch
a missing checkout even for a skipped hook. When you skip a scanner by ID,
the checker asks [prek list](https://github.com/j178/prek/blob/v0.6.2/crates/prek/src/cli/list.rs#L40-L58)
which hooks match at the pre-commit stage. It clears `SKIP` and sets
`PREK_QUIET=0` for that query so it can read the result even in quiet mode.
The query reads manifests and resolves aliases and stages without running
the hooks. An empty selection fails the check.
Aliases go through the runner's own selectors. In particular, prek treats
`lint:ci` as a hook in a project and pre-commit reads it as a literal name.
If you use Python-specific expressions such as `(?a)`, install pre-commit.
It takes precedence when both runners are available. The checker
returns a failing runner's exit code and also reports changes to untracked
workflows and linked regular files, even when a hook such as `zizmor --fix` exits successfully.

The checker uses the configured `PREK_HOME` or the platform default when the
store and its cached actionlint binary are protected against writes by
other users. This includes the staging area, hook sources, managed Go
toolchain and module cache used for rebuilds. A cached Go hook matching the repository,
revision and dependencies must point back to its own installation, either
directly or through a protected store alias. To reuse prek offline, restore both
the pinned checkout in `repos/` and the compiled hook in `hooks/` at their original
paths. The installation record needs the Go language version and the
`extra` map [written by prek](https://github.com/j178/prek/blob/8b60ba11d50f6c73a33886d70a78876893a6b925/crates/prek/src/hook.rs#L906-L919).
The checker looks for a completed hook in the configured store, the platform
default and the private OpenClaw caches, in that order. It asks the selected
prek runner to validate the checkout without fetching. If validation rejects a
store, the checker skips it for the rest of that scan. Before starting a cold
prek install, the checker looks for an installed pre-commit runner with a
completed, verified hook in its configured or private store. A writable checkout
without a finished installation does not take priority. If the npm runner or hook
is missing, the checker prefers an installed pre-commit runner over a download.
If you uninstall Go, the checker can still use the hook offline when
other users cannot recreate the toolchain directory.
Both prek and completed Go hooks put the hook's bin directory first on PATH,
then the managed toolchain if present. The checker verifies the default
ShellCheck and Pyflakes commands and any names set by the hook arguments.
For a [compound command](https://github.com/rhysd/actionlint/blob/011a6d15e749bb3f2d771eed9c7aa0e7e3e10ee7/process.go#L113-L126),
actionlint looks for the entire string first, then tries the first word.
The checker covers both lookups by checking each entry in the added directories.

A moved cache with stale paths falls back to a private store. On Unix the checker runs
prek with a private file creation mask so the next run can reuse those
files. If a check fails or prek cannot write its log, locks or config
tracking file, the checker tries a private workflow cache. If no cache is
writable, an installed pre-commit runner or a temporary installation can
still use a separate writable `PRE_COMMIT_HOME`. A failed verification or
lint error stops the check. The checker keeps each hook config at a stable
path so `prek cache gc` can preserve the hook for offline checks. If it cannot
restore a missing config in place, it can write the config to a separate
private cache and keep using the verified checkout and compiled hook.
A different file at the same path fails verification and stays untouched.
Workflow names go to prek over standard input so spaces and characters such
as `&` reach the hook intact. If the path to `pnpm.cmd` itself contains
`&` or `%`, install `@j178/prek@0.6.2` globally with npm. The checker
can then use the package's Node entry point directly. A lint failure stops
the command.

For customized hooks the checker tries `pre-commit`, an installed
`python3 -m pre_commit` module, then prek 0.6.2. If none is installed and
`python3` has `venv` support, the checker installs pre-commit in a private
temporary environment. It uses [4.6.2](https://pypi.org/project/pre-commit/4.6.2/)
on Python 3.10 and [4.7.0](https://pypi.org/project/pre-commit/4.7.0/) on
Python 3.11 or newer. This can require a package download.
The checker removes the environment on success or failure. A hook failure
stops the check. The standard configuration needs no Python installation.

For pre-commit, the checker
checks for a protected store in `PRE_COMMIT_HOME` before it needs
a writable general cache. This lets a primed
`entry: zizmor --offline` run without downloading another copy. Both the
base checkout that supplies the [manifest](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/repository.py#L155-L178)
and each dependency checkout must match the configured revision and use their
physical paths. For either pinned repository you can use HTTPS, `git@github.com:`
or `ssh://git@github.com/`, with an optional trailing `.git` or slash.
The checker keeps each original spelling as a separate cache key,
including the checkout used to read its manifest.

Extra remote hooks can use a shortened commit ID. Git must [resolve it
unambiguously](https://git-scm.com/docs/git-rev-parse)
to the checked-out commit. For a tag, the checker compares the local tag
with that commit. A [shallow pre-commit
checkout](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/store.py#L169-L174)
can have only a [`FETCH_HEAD` record](https://git-scm.com/docs/git-fetch).
In that case the tag name and the commit it resolves to must both match.

The checker reads each protected manifest to resolve inherited aliases, stages and dependencies.
Each dependency list needs its own checkout, even when the hook is skipped.
For example, an extra Python hook with `alias: actionlint` uses its own Python
environment. The checker verifies that installation and lets pre-commit
run the hook's own entry point. Only the pinned scanner needs an actionlint
executable. Node companions can reuse the nodeenv launcher and npm executables.
The checker accepts relative bin links that point directly to protected files
inside the same environment, including nested npm dependencies.
If your hook selects `node_env-system`, a broken npm link in an older Node
installation leaves that hook usable offline. With no version set,
[pre-commit chooses system Node](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/languages/node.py#L20-L33)
on POSIX when it finds both Node and npm outside shims and a non-root home.
It [compares their paths](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/lang_base.py#L59-L77)
in search order, preserving relative entries and `..` components. A later
relative entry has no effect on an earlier match. On Windows it chooses `default`.
The same executable search selects [system Go](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/languages/golang.py#L62-L67)
when `go` qualifies and [system Ruby](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/languages/ruby.py#L32-L38)
when both `ruby` and `gem` qualify. [Rust](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/languages/rust.py#L29-L43)
needs a successful `cargo --version` from the filesystem root.

The checker uses each hook's effective language version, including versions
inherited from the manifest or the top-level `default_language_version`. A
local Python alias restricted to `pre-push` leaves the shared store usable
for the `pre-commit` stage. Local hooks with the same ordered dependencies
[share a checkout](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/repository.py#L147-L167).
Each language and version has its own installation inside it. The checker
verifies the checkout and every installation selected for this run. An unused
Python environment with a missing interpreter leaves the selected Node hook usable.
[Pinned remote hooks also share checkouts](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/repository.py#L171-L201).
The checker inspects files tracked in the commit or the index. To skip an unused
installation it also verifies the installation marker against the checkout's
ordered dependencies. A `script` or `unsupported_script` hook can use its
repository script alongside an installed Python hook. The checker still
inspects any installation named in the script entry and any selected by
another hook in the run. An interrupted installation of a different version may
leave a broken Python launcher or npm link. The checker still inspects
the rest of that tree. Pre-commit can install missing environments in the same
protected store.

When checking a pre-commit installation, the checker waits up to 250 ms for
the cache index lock and 5 seconds for each Python or Cargo version probe. To set both
limits, use `OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS` with a positive number
of seconds from 0.001 to 2147483.647. The checker rounds to the nearest
millisecond. This setting
does not limit scanner execution.

On Unix, the checker reads the pre-commit launcher's interpreter line.
It also recognizes the [shell launcher pip generates](https://github.com/pypa/pip/blob/2f4d4a836ed00076001376fbb0ce6dc4f22cdae2/src/pip/_vendor/distlib/scripts.py#L147-L164)
for long paths and paths containing spaces. With PyPy, pre-commit looks for
`pypy3.11` and then `pypy3` for a 3.11 runner. The checker verifies the
selected environment, including portable libraries linked from that same
PyPy installation.

On Windows, the checker asks the installed pre-commit command to write a
[temporary hook template](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/commands/install_uninstall.py#L90-L106)
to identify its own Python interpreter. It reads the template without executing it
or installing hooks in your checkout. It uses the interpreter's version and
[pre-commit's search order](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/languages/python.py#L99-L121)
to check the selected environment. If the interpreter is known but no versioned
command or matching interpreter in the Windows launcher is available, pre-commit
uses `py_env-default`. An unused environment left over after an upgrade
does not block offline reuse when the selection is known. If selection is uncertain,
the checker still verifies all candidate environments.

For active hooks the checker verifies the files in the script
or environment tree. A Python virtual environment can link to a protected
interpreter or the matching interpreter installed on PATH. On Windows the
checker accepts [virtualenv's windowed Python aliases](https://github.com/pypa/virtualenv/blob/21.19.0/src/virtualenv/create/via_global_ref/builtin/cpython/common.py#L79-L85)
only when they point directly to a regular `pythonw.exe` in the same verified
`Scripts` directory.
The checker resolves YAML merges before selecting hooks and preserves the runner's
interpretation of filters such as `files: 0129`. It asks for the `pre-commit`
stage explicitly. A hook restricted to `pre-push` cannot satisfy this check.
Skipped aliases, other stages and languages that run without an installed
environment need only the checkouts. This includes `unsupported` and
`unsupported_script`, formerly `system` and `script`.
A missing environment can be installed in a verified checkout without cloning
the repository again. An incomplete or unsafe environment prevents reuse.
Pre-commit [installs active hooks before filtering filenames](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/commands/run.py#L394-L415).
An offline run needs local install packages even for a hook whose `files` filter
matches nothing if that hook's environment is missing.
For hooks with extra dependencies, the recorded list must also match in order.
This distinguishes [cache keys that join packages with commas](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/store.py#L115-L129).
If the store does not qualify, the checker uses a private store for this
configuration. It checks the indexed checkouts there before reusing them.
An interrupted download can resume with a new checkout in the same store.
A hook skipped on its first run can install there later if its checkout is
protected and the requested environment is absent. Pre-commit can also
[rebuild an interrupted install](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/repository.py#L42-L96)
from that checkout when the environment is protected and has no completion marker.
If you moved that store or the cache is read-only, the checker uses a private
temporary directory and removes it after the command. On Windows, the hook configuration
stays on the checkout drive so [pre-commit can resolve its relative path](https://github.com/pre-commit/pre-commit/blob/v4.7.0/pre_commit/main.py#L170-L185)
even when the hook store is on another drive. When that relative path would reach
the [Windows path limit](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation),
the checker stages a shorter private copy and keeps the verified hook store.
Custom hooks may need additional runtimes.

For ordinary zizmor hooks the command uses version 1.31.1 from PATH or a
completed hook environment. On macOS Intel and Apple silicon, Linux x64/ARM64/ARMv7 with a
matching glibc or musl 1.2+ ABI, and Windows x86/x64, it can also download the pinned
upstream wheel and install its verified executable under
`$XDG_CACHE_HOME/openclaw/check-workflows` (default
`~/.cache/openclaw/check-workflows`). If the cache cannot run executables, the checker
stages the verified bytes in a private executable directory for that run, including
on the first installation. The command checks the wheel at installation and the executable against
its pinned SHA-256 on every use. Run the command once online to populate it.
The downloader honors `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`.
If the wheel request fails, the checker tries the same pinned hook with the
runner selection described above. An installed pre-commit can use its configured
pip mirror. An invalid timeout, a failed integrity check or a scanner finding
stops the check without trying another runner.
For a slow connection, set `npm_config_fetch_timeout` in milliseconds, for
example `npm_config_fetch_timeout=300000 pnpm check:workflows`. The wheel
request defaults to 120000 ms when the variable is unset. It accepts
whole numbers from 1 to 2147483647. Other package managers and commands
can also read this npm setting.

When no matching zizmor wheel or prek npm package is available for a tool,
the checker tries a verified Cargo build from the cache, then an installed
`pre-commit` or `python3 -m pre_commit` to run the pinned hook. This lets an
existing Python installation use a compatible wheel even if Node targets a
different architecture. If no runner is installed, the checker tries to
build the missing tool with Cargo using the exact published crate version
and its lockfile. If Cargo is missing or the install exits unsuccessfully,
the checker tries the temporary pre-commit environment described above.
A broken Cargo launcher, failed staging, interruption, failed verification
or failed scan stops the check. Go and Cargo run a fresh build from its
private directory before removing it. If the cache refuses to launch
a copy, the verified build is still usable.

For an offline checkout, supply a matching actionlint executable, a previous
build or a primed Go hook. For zizmor, supply a matching executable, a completed
hook, a previous build or a pinned upstream wheel in the cache directory. The command
also recognizes completed pre-commit environments under `PRE_COMMIT_HOME`.
A hook with `additional_dependencies` needs a cache entry for the same list
in the same order.
On POSIX, the checker can run hooks directly from a read-only cache owned by
you or the administrator. The index, checkout, Git metadata and hook must be
protected from group and other writes. If one environment is unreadable, the
checker tries the next eligible installation. The first completed installation's
path still determines how files are grouped, even if a later one supplies the
executable.

On Linux and macOS, the checker verifies owner and write permissions through
the filesystem root. A sticky parent can protect an owned directory. On macOS
the checker also inspects access control lists. It accepts read-only grants and
deny entries, including the default ban on deleting the home directory. If a
temporary Go build cannot run from its staging directory, the checker tries
the pinned hook. A different tool version or a lint failure still fails the check.

On Windows the checker verifies the local owner and access controls before
using Git or running a cached program. Only the current account, SYSTEM or
Administrators may own or write the cache. Python creates private hook folders
with an OWNER RIGHTS entry. That entry applies only to the verified owner.
The checker walks parent directories to the volume root to confirm that
other accounts cannot replace the path.
It accepts TrustedInstaller on those parents. Git receives permission to
inspect only the verified checkout for that invocation.

Windows can report that a cached executable exists while denying launch.
The checker probes the verified zizmor binary with `--version` before linting.
If the OS denies launch, the checker can stage a private copy of the pinned
bytes. A wrong version or a failed scan stops the command.

For a group-writable store, supply actionlint separately. On a platform with
a pinned wheel the checker can verify zizmor against the published digest
without running Git in that checkout. It runs a private copy in the temporary
directory or, if that volume cannot run executables, in your private tool cache.
If neither location works, the checker can still use a verified executable in a
read-only tool cache. Once lint starts, a failure removes the copy and returns
the error without running lint again.

Keep a copied cache at its original absolute path because its index records
full checkout paths. A busy index gets a brief wait. An unreadable index
produces a warning and the checker tries the next source. The standard checks
can run without Python, pip or pre-commit.

## Surface ratchets

Size, length, count, and measured performance limits are errors locally and
warnings in GitHub Actions. `scripts/lib/check-limits.mts` owns this decision
using GitHub's `GITHUB_ACTIONS=true` signal. `CI=1` alone does not soften checks:
local test runners and delegated local checks also set it. Each CI violation
emits a file-associated GitHub warning at column zero and a job-summary entry.
Docker proof wrappers carry the signal and relay their summaries to the runner.

SwiftLint reports native character-length, nesting, complexity, and count limits
as CI warnings; semantic lint errors remain blocking.

`pnpm check:baseline-ratchets --base <commit> --no-merge-base` runs the CI
ratchets in two managed child slots, retaining all results after ordinary
failures.
One slot runs the database-worker inventory, the database-dialect ratchet and
the Plugin SDK surface budget in sequence, so their large TypeScript snapshots
never overlap. The other slot runs smaller checks, including the Plugin SDK
export check; both slots drain that queue once the large checks finish. Every PR
runs both SDK checks: the SDK import closure reaches far outside
`src/plugin-sdk`, so no changed-path rule can tell which changes move it.
When current and historical source snapshots have identical paths and contents,
the worker inventory reuses its fresh current analysis for comparison counts.
Changed snapshots retain both full analyses and historical-cache validation.
Frozen targets without the aggregate command retain their original commands.

For per-file count ratchets, `--prune` lowers existing allowances and removes
entries that reach zero. CI and local checks reject unused allowances and
growth beyond the effective allowance. Where the checker counts the base
commit, that count can cover inherited excess in both the source and a
proposed baseline. Review any increase in a saved allowance even when CI
passes. Pruning never absorbs inherited excess. If the base commit predates
the baseline, pruning initializes it only when the working tree also lacks
the file.

`pnpm check:session-identity-ratchet` rejects growth in identity comparisons and
pins outside the session-store owner. Direct `null`/`undefined` presence checks
do not compare identities and are excluded; adjacent comparisons between IDs
and explicit pin names still count. Its per-file allowlist may only shrink.
After removing counted sites, run the checker with `--prune` and verify again
without pruning.

`pnpm check:provider-branching-ratchet` rejects growth in request and history
branches keyed on a provider id, model id, API name or URL in `src/agents`,
`packages/ai`, `packages/llm-core` and the provider replay helpers. Declare the
behavior as model compat in the owning plugin instead. Its per-file allowlist
may only shrink; after removing branches, run the checker with `--prune`.

On pull requests to `main`, pushes to `main`, and scheduled runs on `main`,
each selected check also reports differences from the saved per-file limits
in the CI job summary.
Violations of the per-file limits still fail the job. CI also rejects growth
in main-thread SQLite calls or any SQLite dialect group, new mock factory
violations, expanded mock baselines and unused mock allowances.
Environment name counts and config entry counts must match their saved budgets
exactly, including when counts drop. The pre-commit config check enforces
the same rule even when the hash and budget files match `HEAD`.
The updater size check fails whenever production lines exceed the saved
budget, even if the base already exceeds it.
Missing inputs, invalid budgets, config hash drift, SQL portability errors
and scanner failures still fail the job.

The environment-variable budget counts distinct `OPENCLAW_*` names in authored
production source under `src/`, `packages/`, and `extensions/`, excluding tests
and QA Lab. Compare the count with `config/env-var-count-budget.txt`. Review
any increase with a repository maintainer before changing the budget.

`pnpm check:updater-size` counts physical production lines under
`src/update`, including the generated launcher config and excluding tests, test
support, fixtures and docs. The limit is in `config/updater-size-budget.txt`.
The budget itself may never exceed 6,000 or rise above the comparison base.
Reductions pass without editing the
budget. The output lists per-file changes, headroom and the overall production
source delta, and flags correlated growth elsewhere when `src/update` shrinks.
When it prints a recommended budget, lower the file in a follow-up once the
reduction holds on `main`: 100-line steps with about 100 lines of headroom.

The policy also covers numeric bundle, declaration, package, startup memory,
CPU, timing, and test-root budgets. Measurements and thresholds are unchanged.
The core test shard root budget is a shared cost signal that no single change
owns, so it warns locally as well as in CI; rebalance the shard configurations
in `test/tsconfig/` when it reports.
When a file or artifact exceeds a cap, extract a coherent module or investigate
the added cost. Do not trim coverage, disable rules, or raise thresholds just
to silence a warning.

Correctness checks stay blocking, including types, semantic lint, blanket lint
disables, assertion safety, the test timeout race ratchet, missing or malformed
evidence, failed commands, forbidden eager imports, and exactly-once ownership.
Public SDK inventories and generated configuration-schema baselines remain
contract guards. Runner matrix
caps protect shared runner-registration capacity and remain blocking. Explicit
benchmark qualification verdicts retain their requested acceptance criteria.

The workflow file-size guard in `test/scripts/ci-workflow-guards.test.ts` also
stays blocking. GitHub refuses any workflow file above 512,000 bytes (500 KiB)
with a run that has no jobs, so every PR and main CI run stops without a failing
check. The guard fails at 480,000 bytes, while CI can still report it. Shrink the
file before raising the limit; for example, share byte-identical runner
expressions, steps, and scripts through YAML anchors and aliases.

## Local check gates and changed routing

### Assertion inventory reports

`pnpm check:assertion-safety --report <commit-or-ref>` writes a consistently ordered JSON
inventory to stdout without changing the assertion baseline. The ref selects the
committed source and baseline, including files omitted by a sparse checkout.
Ordinary ratchet checks still inspect worktree or staged content; their `--base`
option selects comparison ancestry, not source bytes.

The report records source Git object IDs, SHA-256 hashes of the executing
collector and policy files, and the installed parser and Node versions. It lists
zero-count files, excluded declaration/test-support files, missing baseline paths,
syntax diagnostics, and every parsed assertion's current policy exemption.
Positions use one-based lines/columns and half-open source-text spans.

Unused allowance means the baseline exceeds the observed policy count. It is
accounting evidence, not proof of a repair: adding a SAFETY marker can reduce
the count while retaining the assertion. Exemptions describe the existing guard's
decision; they do not validate the stated invariant. Assertion fingerprints hash
the exact assertion text, so repeated hashes are ambiguous and whitespace changes
can change a hash. The report does not match sites between revisions or classify
assertions semantically.

Exit zero means inventory coverage is complete, not that the ratchet passed or
debt was repaired. Parse failures or caught collection errors produce incomplete
coverage and a nonzero exit; unknown counts and unused allowances stay `null`.
Successful file records remain available when other files fail. A killed process
can produce no report; absent or truncated output is incomplete evidence. Qualify
the reported source, tooling and dependency inputs before comparing separate runs.

### Config baseline count ratchet

Run `pnpm config:docs:gen` to refresh the schema hashes and lower the core,
channel and plugin budgets where entries disappeared. If a count grows, the
command keeps its existing ceiling, reports the increase and exits with an
error. Review the added paths before raising a budget.

For an approved increase to 5,647 plugin entries, for example, run
`pnpm config:docs:gen --accept-growth=plugin:5647`. Repeat the flag for each
approved increase in the same command. Each count must match the measured
total. Explain the increase in the PR and commit the generated counts and
hashes with the schema, help, labels, migration and tests.

Run `pnpm config:docs:check` to verify the result. If the counts file is missing
or invalid, restore it from version control before regenerating.

Config authors must also tier new leaves for Settings. Add `advanced: false` or
`advanced: true` at the leaf, or place the key beneath an ancestor whose tier
all descendants should inherit. Unclassified roots fail the schema quality
test with copy-paste stubs; paths without an ancestor are advanced by default.
The curated common-leaf snapshot makes intentional tier changes visible in
review.

Local changed-lane logic lives in `scripts/changed-lanes.mjs` and is executed by `scripts/check-changed.mjs`. That local check gate is stricter about architecture boundaries than the broad CI platform scope:

- core production changes run core prod and core test typecheck plus core lint/guards;
- core test-only changes run only core test typecheck plus core lint;
- root TypeScript tests and support files run root test typecheck plus targeted type-aware lint within `test/tsconfig/tsconfig.test.root.json`; the discoverable `test/tsconfig.json` inherits that source-only program. It includes `.ts`, `.tsx`, `.d.mts`, and `.d.cts`, not ordinary `.mts`/`.cts`; fixtures and built-artifact Docker clients stay outside targeted root lint;
- extension production changes run extension prod and extension test typecheck plus extension lint;
- extension test-only changes run extension test typecheck plus extension lint;
- bundled channel manifests, package metadata, config schemas, UI hints, and generator owners also run the bundled channel config metadata drift check;
- config schema/help, bundled plugin metadata, relative-import dependencies of source schema entries, generator/selector owners, and tracked config baseline changes run `pnpm config:docs:check`, including baseline files mixed with ordinary docs; all-lane and release metadata plans include it once;
- public Plugin SDK or plugin-contract changes expand to extension typecheck because extensions depend on those core contracts (Vitest extension sweeps stay explicit test work);
- release metadata-only version bumps run targeted version/config/root-dependency checks;
- unknown root/config changes fail safe to all check lanes.

JavaScript and TypeScript changes under `src/`, `extensions/`, `ui/`, `packages/`,
`scripts/`, and `test/` also run the existing full unused-export audit.
Import-only edits and deleted source or test files can orphan exports in
unchanged files.

Schema dependency selection reuses the local relative-import graph, including re-exports and deleted leaf paths still referenced by surviving source. Shared SDK channel UI-hint and secret-input schema owners, plus the workspace sensitive-URL hint owner, are explicit roots across alias boundaries. Edits to their SDK facades are also selected without traversing unrelated facade runtime dependencies. This is not universal alias or computed-import resolution.

Local changed-test routing lives in `scripts/test-projects.test-support.mts` and is intentionally cheaper than `check:changed`: direct test edits run themselves, source edits prefer explicit mappings, then sibling tests and import-graph dependents. Shared group-room delivery config is one of the explicit mappings: changes to the group visible-reply config, source reply delivery mode, or the message-tool system prompt route through the core reply tests plus Discord and Slack delivery regressions so a shared default change fails before the first PR push. The shared Markdown render-aware chunker and its IR and render modules in `packages/markdown-core` map the same way to the Google Chat, Signal, Slack, SMS, Telegram, and WhatsApp format, send, and delivery suites: channels reach the chunker through the Plugin SDK `text-chunking` facade, deeper than the import walks follow. PR CI receives these as explicit owners beside its import consumers. Use `OPENCLAW_TEST_CHANGED_BROAD=1 pnpm test:changed` only when the change is harness-wide enough that the cheap mapped set is not a trustworthy proxy.

## Testbox validation

Follow the canonical
[proof policy](https://github.com/openclaw/openclaw/blob/main/.agents/skills/openclaw-testing/SKILL.md#proof-policy).
For its remote exceptions, `.crabbox.yaml` defaults to `boat` and local Actions
hydration. The OpenClaw wrapper selects `class: fast` (8 vCPU / 16 GB) for new
Boat leases unless sizing or an alternate `CRABBOX_CONFIG` is explicit. The
repository keeps `class: standard`: native Crabbox uses 4 vCPU / 8 GB on Boat,
and other providers retain their existing sizing. New AWS Linux builds require
16 GiB by default ([remote proof](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/remote-proof.md)). Boat account environment secrets
are disabled with `asciiBox.noEnv`; `asciiBox.noSnapshots` disables snapshots and
`asciiBox.visibility: private` keeps new VMs private. The configured Crabbox
environment allowlist still applies. Explicit Blacksmith Testbox workflows
hydrate credentials: untrusted contributor/fork code requires
secretless fork CI or sanitized direct AWS, never local execution or Testbox.
The wrapper uses the bundled Crabbox plugin's binary manager. All providers and
cloud-worker profiles require Crabbox 0.85.1 or newer. This includes task-owned
Testbox SSH teardown, which prevents persistent SSH masters from keeping idle
Testboxes alive, and verified Boat cleanup when stopping a VM deletes it. Missing
or older binaries use a verified managed 0.85.0 release before provider discovery
or lease work. The original binary stays untouched.

For native Linux/WSL command-lifecycle or cancellation proof, verify the selected
binary's runtime pack before allocating a lease. Use a complete matching Crabbox
distribution, or set `CRABBOX_RUNTIME_ARTIFACTS` to a verified manifest. The
companions must come from the same frozen source, and the manifest must bind the
exact controller binary. Follow Crabbox's
[runtime artifact instructions](https://github.com/openclaw/crabbox/blob/main/scripts/runtime-artifacts/README.md)
for preparation and verification. A development CLI without a runtime pack uses
legacy SSH supervision; its version string alone does not establish native
supervision. Keep CLI-only results separate from native lifecycle and
cancellation evidence.

Provider readiness and broker authentication still determine
which configured backend can run the proof.
The check workflow hydrates its pinned dispatch commit with a depth-1 checkout;
the changed gate later reconstructs the exact merge base and synced final tree.
Standard dispatched check leases request `blacksmith-4vcpu-ubuntu-2404` through
`ci-check-testbox.yml`, with a default 60-minute total GitHub job deadline including
hydration. The explicit `ci-check-high-memory-testbox.yml` workflow requests
`blacksmith-8vcpu-ubuntu-2404` and retains 240 minutes for memory-heavy full-suite
gates. Select it only for a justified memory need, not merely for more time; see
[Testbox runner sizing](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/remote-proof.md#testbox-runner-sizing).
Workloads still admit work from observed resources; the runner label is not a
capacity guarantee. PR hydration checks remain on `ubuntu-24.04`.

The outer GitHub deadline can terminate active SSH commands. Both profiles have
a separate 15-minute idle limit; active SSH prevents idle expiry, not the outer
job deadline. Individual test deadlines also remain separate limits. The standard
workflow accepts an explicit `timeout_minutes` input up to 240 minutes, but
managed Crabbox 0.82.0 does not forward arbitrary workflow inputs, including
`timeout_minutes`, and `--ttl` does not extend a Testbox job. Plan routine proof
within its total-job budget rather than treating TTL or a larger runner as a
deadline override.
Sanitized AWS runs set `CRABBOX_ENV_ALLOW=CI`, pass
`--no-hydrate`, and use a fresh temporary remote `HOME`; this prevents the repo
`OPENCLAW_*` allowlist and existing auth profiles from reaching untrusted code.
Follow the [untrusted AWS build warmup](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/remote-proof.md#untrusted-aws-builds)
for a lease dedicated to that source, never a trusted or previously hydrated lease.
Run the installed trusted Crabbox binary from clean `main` to fetch the remote PR with
`--fresh-pr`; never execute the untrusted checkout's wrapper or config locally.
Unset `CRABBOX_AWS_INSTANCE_PROFILE` and stop unless resolved
`aws.instanceProfile` is empty. Before any install/test, use trusted
absolute-path tools to require an IMDSv2 token, prove the IAM credentials
endpoint returns 404, and compare remote `git rev-parse HEAD` to the full
reviewed PR head SHA. Bind the lease to that SHA and stop/rewarm on head change.
Upload trusted `scripts/crabbox-untrusted-bootstrap.sh` from clean `main`
alongside `--fresh-pr`; it installs pinned Node/pnpm, verifies the SHA and
package-manager pin, isolates `HOME`, installs dependencies, then executes the
requested test.
When an image supplies `/opt/crabbox/toolchain-archives`, the bootstrap copies
the matching Node, pnpm wrapper, and pnpm native archives into private temporary
storage and verifies the copied bytes against digests in the trusted script.
It still extracts fresh Node and Corepack installations on every invocation;
existing executables, adjacent checksums, and completion markers are not trust
anchors. Missing or invalid cached archives use the authenticated download path.
A candidate cannot advance the package-manager pin; update the trusted bootstrap
and its digest anchors when advancing the toolchain.

Trusted Linux hydration uses the shared Node compatibility selector and can
seed a job-private Corepack home from the same authenticated pnpm archives.
The shared setup action also carries authenticated pnpm archives in its warmed
store, so hosted and Blacksmith jobs can bootstrap before dependency installation
without downloading pnpm again. These archives do not replace the frozen-lockfile
dependency install.

With `install-bun: "true"`, `setup-node-env` can also reuse the original pinned
Bun 1.5.0 ZIPs from `/opt/crabbox/toolchain-archives` on Linux glibc x64.
It authenticates a private copy before extracting a fresh job-private `bun`
and `bunx`, then publishes their directory after the Node PATH entry.
The baseline archive is the default; the optimized x64 archive requires AVX
and AVX2 evidence for every visible guest CPU. Missing CPU evidence uses baseline.
A missing matching archive or an unsupported platform keeps the pinned npm
installation path. A present corrupt or malformed archive fails setup instead
of falling back to an existing Bun. `install-bun: "false"` skips both paths;
it does not remove Bun already supplied by the runner. This reuse does not
cover ARM, musl, or the untrusted bootstrap.

Unset all `CRABBOX_TAILSCALE*` overrides, force `--network public
--tailscale=false`, clear exit-node/LAN flags, and require `crabbox inspect` to
report public networking with no Tailscale state before uploading any script.
Select owned capacity only for its required environment or an explicit operator
request, under the proof policy above.

For an explicitly authorized admin-only PR landing fallback, set
`OPENCLAW_PR_GATES_REMOTE=crabbox-aws` before `scripts/pr prepare-gates`.
The mode does not replace the default hosted aggregate gate. After the exact
prep head is pushed, the wrapper synchronously dispatches the protected-main
publisher. That trusted workflow checksum-installs Crabbox v0.79.2, resolves its
service principal through `/v1/whoami`, then runs sanitized brokered AWS with
`umask 022`, the standard untrusted bootstrap, `pnpm build`, `pnpm check`, and
a PR-derived test plan that rejects incomplete selection. The existing changed-test owner evaluates
every executable changed path independently and must resolve each one to
concrete matched test files; broad fallback, skipped paths, config targets,
deleted executable paths, and partial plans are refused. Explicit docs and
`AGENTS.md`/`CLAUDE.md` instruction surfaces may produce a zero-test plan.
The exact PR base SHA, head SHA, bootstrap hash, and stable plan digest
are bound into the prepared command. The publisher streams a launcher through
Crabbox's `--script-stdin`. Short broker arguments bind the head SHA and the
bootstrap, prepared command, and launcher hashes. The AWS lease uses a 90-minute idle timeout
and 240-minute TTL. The `pr-crabbox-gate-publisher.yml` workflow accepts an open draft
because proof runs during prepare-push, then rereads the live same-repository
PR and the exact active organization-admin membership object using the repo-native
GitHub App token with `Members(read)` (the repository-scoped workflow token is
not treated as org authority), validates its newly created authenticated broker
run under the same service token, ordered complete events, independently rebuilt
prepared command and launcher upload hash, and
publishes the distinct `openclaw/crabbox-gate` only for the exact proven
base/head/plan binding. The publisher also proves that the PR base is the merge
base of its immutable protected-main workflow SHA and adds that workflow SHA to
the strict check summary. Before and after the remote run, it proves that a
candidate live `main` is identical to or descended from that workflow SHA, then
rereads the ref and requires the candidate to remain unchanged. A descendant
advance during the long remote run is allowed; movement inside either
comparison-and-reread window stops publication.
Retained broker logs are validated when non-empty but are optional because
Crabbox can report zero retained log bytes after a successful
run. The publisher accepts `released` or `cleanup` as historical run phases only after validating workload identity, result, and ordered events. It separately runs blocking `crabbox stop --provider aws --id <exact-lease> --wait` from the same temporary Crabbox home and requires confirmed cleanup before publication. Pending cleanup never passes the gate; an uncertain stop retains that recovery home and reports the exact lease and next command. Only after the publisher and exact-head check succeed does the local
wrapper derive `.local/gates.env` provider/run/lease/URL recovery metadata from
the trusted summary; those fields are not publication authority.

The fallback never replaces or republishes `openclaw/ci-gate`. Native merge
verification still rejects draft PRs and permits the server ruleset bypass only
when the Crabbox check is
completed successfully by GitHub Actions on the prepared SHA, its bound workflow
SHA is an ancestor of a stable final live protected-main snapshot, the authenticated
actor is still an active organization admin, and the sole unsatisfied required
check is the normal CI gate with a recognized hosted-runner infrastructure
failure represented by GitHub-owned job metadata with no executed workflow
steps and no assigned `runner_name`. Job logs are never authority because PR
code controls their text. Missing or mismatched checks, cancellation,
action-required or stale conclusions, an assigned runner, any failed or executed
workflow step, unknown runner backends, pending contexts, and additional
required-check failures remain blocking. Only workflow `startup_failure` or an
unacquired zero-step hosted job with `failure`/`timed_out` qualifies. The native
flow repeats the full bypass verification immediately before the admin squash
request and pins the prepared head with `--match-head-commit`. GitHub exposes
no expected-base-OID merge precondition, so the final main read minimizes but
cannot atomically eliminate a base movement race. Landing proof must compare
the squash parent with that final main snapshot, not the older workflow SHA.
The Crabbox merge path stores this comparison in
`.local/merge-crabbox-parent-audit.json`, includes it in the completion comment,
and reports any intervening main movement after the already-completed merge
without claiming atomic prevention.

Acquire only when the exceptional command is ready; reuse task-owned leases,
sync on each run, and stop before handoff.

Crabbox-backed Blacksmith runs warm, claim, sync, run, report, and clean up
one-shot Testboxes. Native Blacksmith owns synchronization; Crabbox's direct
SSH sync controls and mass-deletion sanity checks do not run on this delegated
path.

Crabbox also terminates a local Blacksmith CLI invocation that stays in the
sync phase for more than five minutes without post-sync output. Set
`CRABBOX_BLACKSMITH_SYNC_TIMEOUT_MS=0` to disable that guard, or use a larger
millisecond value for unusually large local diffs.

Before a first run, check the wrapper from the repo root:

```bash
node scripts/crabbox-wrapper.mjs run --help | sed -n '1,120p'
```

The repo wrapper validates the selected Crabbox binary and provider before running. In Codex worktrees or linked/sparse checkouts, avoid the local `pnpm crabbox:run` script because pnpm may reconcile dependencies before Crabbox starts; invoke the node wrapper directly instead:

```bash
node scripts/crabbox-wrapper.mjs run --timing-json --shell -- "pnpm test <path-or-filter>"
```

A supported sibling or `PATH` binary can run directly. The wrapper automatically
replaces an outdated selection with the plugin-managed binary; rebuilding the
sibling checkout is no longer a prerequisite for proof.

For explicitly selected Testbox proof, the `blacksmith:` block in `.crabbox.yaml`
pins the org, workflow, and job defaults.
The wrapper enforces workflow ref `main` while syncing the selected local source,
so the explicit flags below are optional. Explicit clean-machine changed-gate parity:

```bash
pnpm crabbox:run -- --provider blacksmith-testbox \
  --blacksmith-org openclaw \
  --blacksmith-workflow .github/workflows/ci-check-testbox.yml \
  --blacksmith-job check \
  --blacksmith-ref main \
  --idle-timeout 90m \
  --ttl 240m \
  --timing-json \
  --shell -- \
  "corepack pnpm check:changed"
```

Focused test rerun when clean-machine behavior is part of the proof:

```bash
pnpm crabbox:run -- --provider blacksmith-testbox \
  --idle-timeout 90m \
  --ttl 240m \
  --timing-json \
  --shell -- \
  "corepack pnpm test <path-or-filter>"
```

Full suite on an explicitly requested clean machine:

```bash
pnpm crabbox:run -- --provider blacksmith-testbox \
  --idle-timeout 90m \
  --ttl 240m \
  --timing-json \
  --shell -- \
  "corepack pnpm test"
```

Read the final JSON summary. The useful fields are `provider`, `leaseId`,
`syncDelegated`, `exitCode`, `commandMs`, and `totalMs`. For delegated
Blacksmith Testbox runs, the Crabbox wrapper exit code and JSON summary are the
command result. The linked GitHub Actions run owns hydration and keepalive; it
can finish as `cancelled` when the Testbox is stopped externally after the SSH
command has already returned. Treat that as a cleanup/status artifact unless
the wrapper `exitCode` is non-zero or the command output shows a failed test.
One-shot Blacksmith-backed Crabbox runs should stop the Testbox automatically;
if a run is interrupted or cleanup is unclear, inspect live boxes and stop only
the boxes you created:

```bash
blacksmith testbox list --all
blacksmith testbox status --id <tbx_id>
blacksmith testbox stop --id <tbx_id>
```

For several commands in one task, allocate on the first command and reuse its
reported `leaseId`. Use a unique task label. Stop the lease after the last command:

```bash
node scripts/crabbox-wrapper.mjs run --provider blacksmith-testbox --keep --label <unique-task-name> -- corepack pnpm test <first-file>
node scripts/crabbox-wrapper.mjs run --provider blacksmith-testbox --id <tbx_id> --label <unique-task-name> -- corepack pnpm test <next-file>
node scripts/crabbox-wrapper.mjs stop --provider blacksmith-testbox <tbx_id>
```

The wrapper records allocation provenance under `.crabbox/testbox-leases`.
Reuse requires the same physical checkout, HEAD, merge base, dependency inputs,
preparation inputs, caller session, and label. Stop older or unrecorded leases
and allocate through the wrapper. `OPENCLAW_TESTBOX_ALLOW_STALE` no longer bypasses these checks.
Codex and Claude Code sessions provide session identity automatically.
GitHub Actions identity includes the workflow attempt and job.
These identities identify sessions, not individual requests. Use distinct labels
when one session handles several tasks. A human shell requires a label for retained leases.
Session-owned `warmup --timing-json` also records allocation provenance.
Native Crabbox serializes commands on an owned lease. Do not share a lease between tasks.

The wrapper emits `testbox-admission` and `testbox-completion` JSON records.
They identify the caller kind, hashed session/task and checkout, HEAD, command
digest, requested timeouts, lease ID, and invocation duration.
Session IDs, checkout paths, and command contents are not copied into these records.
Join them to native timing output by lease ID to find the Actions run.
These are local diagnostics, not Blacksmith dashboard labels or billed lifetime measurements.
The delegated provider does not enforce `--ttl`. The workflow job timeout and
Testbox idle timeout remain the effective lifetime limits.

Reuse the lease, not stale source. Blacksmith Testbox owns sync, including
reused `--id` runs. Do not pass `--no-sync`: the wrapper rejects it before
lease handling or delegation. A fingerprint cache hit is not a no-sync guarantee.

Sync success is not proof of source identity. Verify the materialized Git tree
before exact-candidate proof. Keep QA evidence outside the synced checkout and
download it before another run. Do not bypass security exclusions, accept a
mismatched tree, or silently switch providers.

Untrusted contributor/fork code must use
`CRABBOX_ENV_ALLOW=CI`, `--provider aws --no-hydrate`, and a fresh
temporary remote `HOME` for every command; install dependencies inside that
sanitized command before testing. Follow the [AWS build warmup](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/remote-proof.md#untrusted-aws-builds);
reuse only its dedicated lease for the same untrusted source. Never
execute the untrusted checkout's wrapper or config locally: launch the installed
trusted Crabbox binary from clean trusted `main` and pass `--fresh-pr` on every
run. Keep `CRABBOX_AWS_INSTANCE_PROFILE` unset, reject a non-empty resolved
instance profile, require a trusted remote IMDS no-role proof, and verify the
reviewed head SHA before install/test. Bind the lease to that SHA; stop and
rewarm after any head change. If no remote PR exists, use secretless fork CI.
Never select `hydrate-github` or the credential-hydrated Blacksmith workflow
for untrusted source.

If Crabbox is the broken layer but Blacksmith itself works, use direct
Blacksmith only for diagnostics such as `list`, `status`, and cleanup. Fix the
Crabbox path before treating a direct Blacksmith run as maintainer proof.

For admission/queue handling, follow the canonical proof policy above.
For explicitly selected AWS capacity, use the
[AWS provider commands](https://github.com/openclaw/crabbox/blob/main/docs/providers/aws.md#commands).

Under AWS pressure, avoid `class=beast` unless the task really needs 48xlarge-class CPU. A `beast` request starts at 192 vCPUs and is the easiest way to trip regional EC2 Spot or On-Demand Standard quota. The repo-owned `.crabbox.yaml` keeps `class: standard` for explicit AWS proof; on-demand market and `capacity.hints: true` retain AWS capacity diagnostics. Use `fast` for heavier broad checks, `large` only after standard/fast are not enough, and `beast` only for exceptional CPU-bound lanes such as full-suite or all-plugin Docker matrices, explicit release/blocker validation, or high-core performance profiling. Do not use `beast` for `pnpm check:changed`, focused tests, docs-only work, ordinary lint/typecheck, small E2E repros, or Blacksmith outage triage. Use `--market on-demand` for capacity diagnosis so Spot market churn is not mixed into the signal.

`.crabbox.yaml` owns provider, sync, and GitHub Actions hydration defaults. Crabbox sync never transfers `.git`, so the hydrated Actions checkout keeps its own remote Git metadata instead of syncing maintainer-local remotes and object stores, and the repo config additionally excludes local runtime/build artifacts (such as `.artifacts` and test reports) that should never be transferred. `.github/workflows/crabbox-hydrate.yml` owns checkout, Node/pnpm setup, `origin/main` fetch, and the non-secret environment handoff for owned-cloud `crabbox run --id <cbx_id>` commands.

Direct leases require Crabbox 0.85.1 or newer. TTL counts from creation, including hydration; idle timeout counts inactivity. The earlier deadline wins. Defaults are 30 minutes each, with a four-hour maximum unless an owner or organization override allows more. Effective policy may clamp requests and live leases; inspect the lease and read policy notices. The Boat `prewarm` and `changed` jobs request four hours total and 90 minutes idle explicitly. The hydration workflow's keepalive holds its Actions job open; it does not renew a Crabbox lease. `keep` and `stop: never` do not prevent expiry.

Plain heartbeats, setup, synchronization, and desktop activity do not extend total lifetime. `run` may extend only while a command executes, subject to provider support, budget, and policy. Creation-fixed providers need sufficient TTL at allocation. `directLeases: deny` requires the configured coordinator route. Do not change providers to avoid that policy. `crabbox list --retained` adds kept terminal resources with unconfirmed cleanup to the default live listing; use exact-ID inspection and a waiting stop to prove cleanup.

Linux hydration keeps physical workspace `node_modules` directories and pnpm's
default `.pnpm` virtual store. Providers with cache-volume support can persist the
package-content store at `/var/cache/crabbox/pnpm/store`; Boat uses lease-local
disk, not the optional 80/40-GB volumes. The fallback store lives at
`.cache/openclaw-pnpm-store` beside the workspace dependencies. Ordinary POSIX
sync preserves these ignored directories, so frozen reinstalls and later build
commands use the same owned install. Hydration checks the tooling loader before
marking the lease ready. When rehydrating an older lease, the workflow retires
only its former root links to `/var/tmp/openclaw-pnpm/node_modules` or
`${XDG_CACHE_HOME:-$RUNNER_TEMP/cache}/openclaw/pnpm/install/node_modules` before
installing physical workspace dependencies, including links whose runner cache
was already cleared. It preserves external package caches and unrelated
dependency links.

Linux hydration also installs the Control UI E2E browser prerequisites with CI's
commands: Playwright Chromium and FFmpeg, plus WebKit with its system dependencies.
It removes group/other write from the owned workspace ancestry and `.artifacts`,
and later run commands inherit `umask go-w` while preserving stricter masks.
Full UI E2E on AWS and Hetzner leases needs no manual runner repair.

Native Windows daemon hydration retains its external dependency junction because
released Crabbox native Windows delete-sync replaces workspace contents. Move
that route to physical workspace dependencies only with a Crabbox sync version
that preserves generated dependency directories.

## Related

- [Install overview](https://docs.openclaw.ai/install)
- [Release channels](https://docs.openclaw.ai/install/development-channels)
