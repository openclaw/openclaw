---
summary: "Package Acceptance jobs, candidate sources, suite profiles, and dispatch examples"
read_when:
  - You are validating an installable OpenClaw package
  - You are debugging a failed package acceptance run
title: "Package Acceptance"
sidebarTitle: "Package Acceptance"
---

Package Acceptance jobs, candidate sources, suite profiles, compatibility windows, and dispatch examples. Part of the [Release validation workflows](/ci/release-validation) index.

## Package Acceptance

Use `Package Acceptance` when the question is "does this installable OpenClaw package work as a product?" It is different from normal CI: normal CI validates the source tree, while package acceptance validates a single tarball through the same Docker E2E harness users exercise after install or update.

### Jobs

1. `resolve_package` checks out `workflow_ref`, resolves one package candidate and unconditionally enforces the public tarball contract with `scripts/check-openclaw-package-tarball.mjs` from the captured qualification tooling, writes `.artifacts/docker-e2e-package/openclaw-current.tgz`, writes `.artifacts/docker-e2e-package/package-candidate.json`, uploads both as the `package-under-test` artifact, and prints the source, workflow ref, package ref, version, SHA-256, and profile in the GitHub step summary.
2. `package_integrity` requires successful resolution, downloads the canonical `package-under-test` artifact by its exact artifact/run IDs, and verifies its SHA-256 against the resolver output. Every acceptance transport retains this gate; it does not repeat the resolver's full tarball check. Docker imports retain their independent full validation.
3. `npm_12_install_sh` installs that exact artifact through the public Linux installer under npm 12 in an isolated home/prefix, then verifies the CLI version and lifecycle-completion guard and enforces the installed-package tree budget.
4. `docker_acceptance` calls `openclaw-live-and-e2e-checks-reusable.yml` with the resolved package source SHA (falling back to `workflow_ref`) and `package_artifact_name=package-under-test`. The reusable workflow downloads that artifact, validates the tarball inventory, prepares package-digest Docker images when needed, and runs the selected Docker lanes against that package instead of packing the workflow checkout. When a profile selects multiple targeted `docker_lanes`, the reusable workflow prepares the package and shared images once, then fans those lanes out as parallel targeted Docker jobs with unique artifacts.
5. `package_telegram` optionally calls `NPM Telegram Beta E2E`. It runs when `telegram_mode` is not `none` and installs the same `package-under-test` artifact when Package Acceptance resolved one; standalone Telegram dispatch can still install a published npm spec.
6. For a beta tarball outside the Telegram-only profile, `stored_home_upgrade` runs two Linux upgrades in parallel: an offline 2026.9.9 home and a populated 2026.12.2 service home. A row runs only if its origin release predates the target. Each row restores an archive created by the published CLI, upgrades a fresh copy with the canonical tarball, and uploads its replay receipt, not the home.
7. `summary` fails the workflow if a required stored-home replay is missing or if package resolution, integrity, npm 12 installer acceptance, Docker acceptance, or the optional Telegram lane failed. Selected lanes keep their first failure; callers cannot downgrade a failing test to a warning.

The release cache warmer on main makes the archives available across release refs. Only the candidate update uses the prepared prerelease package registry, when supplied; the old release creates its home from public packages. An install failure before Doctor is not a migration verdict. A cache miss generates the home before replay; a corrupt archive fails rather than being regenerated during replay. To measure the lane, sum the two job durations for machine-minutes and use the parallel jobs’ start and finish times for elapsed time. Only the portion that delays the existing Package Acceptance summary adds to the release critical path. Report a cold generation separately from a cache hit.

### Installed package tree budget

`scripts/check-openclaw-installed-package-budget.mts` measures the npm-installed
package tree, including dependencies that the tarball check cannot see. It counts
the root and every directory entry without following symlinks, and sums every
regular file's size, including npm's hidden `node_modules/.package-lock.json`
files, because published updaters charge those bytes too. Hardlinked paths count
separately. The report lists the largest contributors by entry count and adds the
totals to the GitHub step summary.

Published 2026.9.3–2026.9.8 updaters freeze caps of **50,000 entries / 1 GiB**. The release budgets
are **47,500 entries / 900 MiB**: the 2,500-entry reserve (5%) covers npm-version,
hoisting, and per-platform optional-dependency variance and is larger than routine
dependency bumps, so the check fails while every shipped updater can still install
the candidate. Bytes are far from the cap but vary more with platform native
prebuilds, so the byte budget keeps roughly 12% in reserve.

The CI published-driver update cell, which runs on scheduled main validation,
applies the same budget to the tree its published driver installed. That driver
is newer than the frozen caps and does not refuse oversized trees itself, so this
check is what turns main red when a change pushes the installed tree over budget.

Newer updaters allow **500,000 entries / 8 GiB** and continue candidate activation
and publication with directory identity, version, and launcher checks if a scan
reaches those resource limits, warning that full package contents are unverified.
This does not change the release budgets or the already-installed drivers.
Candidate admission under a supervisor version of 2026.9.8 or earlier refuses
trees with more than 50,000 entries and gives a manual `npm i -g openclaw@latest`
command (preserving the requested version or tag when specified); it cannot
bypass the old driver's walk.

To reproduce locally with a candidate tarball:

```bash
tmp="$(mktemp -d)"
npm install -g --prefix "$tmp" ./openclaw.tgz
node scripts/check-openclaw-installed-package-budget.mts "$tmp/lib/node_modules/openclaw"
```

This check also verifies that the installed Anthropic SDK can resolve its required
OpenTelemetry API dependency. An empty dependency directory fails even when npm
reported a successful installation.

On failure, reduce installed entries by trimming the largest dependencies or
dist chunk and precompressed asset counts; reduce large files for a byte-budget
failure. Do not raise the budgets: caps cannot change in already-shipped updaters.

### Candidate sources

- `source=npm` accepts only `openclaw@extended-stable`, `openclaw@beta`, `openclaw@latest`, or an exact OpenClaw release version such as `openclaw@2026.9.5`. Use this for published extended-stable, prerelease, or stable acceptance.
- `source=ref` packs a trusted `package_ref` branch, tag, or full commit SHA. The resolver fetches OpenClaw branches/tags, verifies the selected commit is reachable from repository branch history or a release tag, installs deps in a detached worktree, and packs it with `scripts/package-openclaw-for-docker.mjs`.
- `source=url` downloads a public HTTPS `.tgz`; `package_sha256` is required. This path rejects URL credentials, non-default HTTPS ports, private/internal/special-use hostnames or resolved IPs, and redirects outside the same public safety policy.
- `source=trusted-url` downloads an HTTPS `.tgz` from a named trusted-source policy in `.github/package-trusted-sources.json`; `package_sha256` and `trusted_source_id` are required. Use this only for maintainer-owned enterprise mirrors or private package repositories that need configured hosts, ports, path prefixes, redirect hosts, or private-network resolution. If the policy declares bearer auth, the workflow uses the fixed `OPENCLAW_TRUSTED_PACKAGE_TOKEN` secret; URL-embedded credentials are still rejected.
- `source=artifact` downloads one `.tgz` from `artifact_run_id` and `artifact_name`; `package_sha256` is optional but should be supplied for externally shared artifacts.

Keep `workflow_ref` and `package_ref` separate. `workflow_ref` is the trusted workflow/harness code that runs the test. `package_ref` is the source commit that gets packed when `source=ref`. This lets the current test harness validate older trusted source commits without running old workflow logic.

### Suite profiles

- `smoke` — `npm-onboard-channel-agent`, `gateway-network`, `config-reload`
- `package` — `npm-onboard-channel-agent`, `doctor-switch`, `update-channel-switch`, `skill-install`, `update-corrupt-plugin`, `upgrade-survivor`, `published-upgrade-survivor`, `root-managed-vps-upgrade`, `update-restart-auth`, `plugins-offline`, `plugin-update`
- `product` — the `package` set with live `plugins` coverage instead of `plugins-offline`, plus `mcp-channels`, `cron-mcp-cleanup`, `openai-web-search-minimal`, `openwebui`
- `full` — full Docker release-path chunks with OpenWebUI
- `custom` — exact `docker_lanes`; required when `suite_profile=custom`

The `package` profile uses offline plugin coverage so published-package validation is not gated on live ClawHub availability. The optional Telegram lane reuses the `package-under-test` artifact in `NPM Telegram Beta E2E`, with the published npm spec path kept for standalone dispatches.

For the dedicated update and plugin testing policy, including local commands,
Docker lanes, Package Acceptance inputs, release defaults, and failure triage,
see [Testing updates and plugins](/help/testing-updates-plugins).

Release checks call Package Acceptance with `source=artifact`, the prepared release package artifact, `suite_profile=custom`, `docker_lanes='doctor-switch update-channel-switch skill-install update-corrupt-plugin upgrade-survivor published-upgrade-survivor root-managed-vps-upgrade update-restart-auth plugins-offline plugin-update plugin-binding-command-escape'`, and `telegram_mode=mock-openai`. This keeps package migration, update, live ClawHub skill install, stale-plugin-dependency cleanup, configured-plugin install repair, offline plugin, plugin-update, and Telegram proof on the same resolved package tarball. Set `release_package_spec` on Full Release Validation or OpenClaw Release Checks after publishing a beta to run the same matrix against the shipped npm package without rebuilding; set `package_acceptance_package_spec` only when Package Acceptance needs a different package from the rest of release validation. Cross-OS release checks still cover OS-specific onboarding, installer, and platform behavior; package/update product validation should start with Package Acceptance.

Upgrade-survivor assertion ownership follows the selected target's release train,
read from its immutable package metadata after source-identity validation.
Extended-stable targets retain their shipped scenario runner, assertions, and
fixtures; regular targets keep the trusted scenario together, including its
serving-turn/post-inference assertions.
The historical baseline does not select the assertion owner. Invalid target
versions and unsupported extended-stable correction versions fail before Docker.

Docker seed CI resolves an exact published stable predecessor of the selected source package version before running `published-upgrade-survivor`. It uses the release baseline resolver and selected release context, so publishing `latest` never turns the first upgrade into an already-current operation. Missing predecessors fail before Docker starts; the separate already-current control remains unchanged.

The `published-upgrade-survivor` Docker lane validates one published package baseline per scenario. In Package Acceptance, the resolved `package-under-test` tarball is always the candidate and `published_upgrade_survivor_baseline` selects the fallback published baseline, defaulting to `openclaw@latest`; failed-lane rerun commands preserve that baseline. Current source release checks set `published_upgrade_survivor_baselines=supported-lines` for `legacy-operator-state`: npm's current `latest`, the preceding stable version, `extended-stable` when that tag exists, and the documented oldest supported baseline `2026.8.33`. The resolver reads `npm view openclaw versions` and `npm view openclaw dist-tags` at run time, pins exact versions before fanout, and deduplicates overlapping lines. Normal current-source release checks retain `base` and add `legacy-operator-state` and `custom-plugin-siblings`; release soak selects `reported-issues`, including these and the existing issue-shaped fixtures. The sibling-source scenario uses baselines from 2026.9.4 onward and requires actual custom-plugin Doctor contract execution from the private update canary, plus intact source files and plugin loading after the update.

Before targeted Docker fanout, the trusted group planner installs each distinct published baseline in a throwaway npm prefix and checks `openclaw --version` plus `openclaw config set gateway.mode local` against synthetic isolated state. The config write loads the CLI setup path because version/help and config reads can use fast paths. An installed CLI that exits unsuccessfully is recorded as an **unusable published baseline**, with its skipped scenarios and captured error in the job summary and `upgrade-baseline-checks-*` artifact. Skipped scenarios are never counted as successful upgrades. Install errors, check timeouts, and process-launch failures fail planning. Candidate installs and upgrades retain their existing failure gates.

When a prerelease registry is mounted, the baseline package install and the
initial manual baseline Gateway start use the configured published upstream.
Published and candidate packages can share an exact version while containing
different bytes; preserving published dist-tags alone does not isolate them.
After those baseline commands, candidate installs keep using the verified
candidate registry, including its exact-version dependencies.

The `legacy-operator-state` companion fixture preserves the published archive
for its package name/version across both registry phases.
When the candidate companion has that same version, installation assertions
require the retained published bytes. A different version selects and verifies
the prepared candidate archive. This keeps same-version core update proof from
simulating an npm republish; testing changed companion bytes requires a distinct
companion version.

Expanded release qualification requires the candidate's `YYYY.M.PATCH` base version
to be at least the trusted workflow package's base version, ignoring prerelease
suffixes for this comparison. It then reads immutable source-directory metadata for
the operator-state harness. Older source targets and extended-stable contexts
or branches keep the validated candidate-relative predecessor. Published candidates retain that predecessor and the preexisting synthetic
scenario inventory because their qualification path does not prepare the
registry required by the operator-state fixture.
A separate `package_acceptance_package_spec` override resolves its predecessor
from the override's actual package version inside Package Acceptance.

Within the supported-lines release profile, `custom-plugin-siblings` always uses
the exact published `openclaw@2026.9.4` regression driver. This retains the
reported first hop when the source candidate has the same version; base and
legacy-operator scenarios keep their existing baseline selection.

The child workflow prepares or reuses the prerelease plugin registry required
by the new scenario's artifact assertions, so that scenario runs only for
qualifying unpublished candidates. Published requalification retains `base`, or every preexisting
reported-issue scenario for soak, because its package path does not prepare
that registry. Historical qualification likewise excludes only the newly added
operator-state scenario. Existing frozen-target compatibility checks and the
explicit scenario-omission opt-in remain unchanged; candidate source code is
never executed to choose this profile.

For the standalone `supported-lines` selector, the group planner runs every
preexisting synthetic scenario only against that separately resolved
predecessor, and runs `legacy-operator-state` against each supported baseline.
It merges overlapping groups and retains every requested fixture; a missing
or moving-tag predecessor fails planning. Comma and whitespace delimiters and
repeated standalone selectors use the resolver's normal token grammar. Explicit version lists and mixed selector/version lists retain the
full Cartesian baseline/scenario matrix for deliberate manual proof. The
selector provenance travels only as internal reusable-workflow metadata;
there is no new manual-dispatch input.

Expanded published-upgrade survivor and update-migration selections use one job per supported baseline/scenario pair. The targeted Docker matrix admits up to 64 jobs when it uses GitHub-hosted runners without a custom `runner_group`, consumes a validated package artifact, selects `published-upgrade-survivor` with a nonempty scenario list, and does not select `update-migration`. All other targeted matrices retain the 32-job cap, including self-hosted/custom-group, source-only, unexpanded, and update-migration work. Compared with the previous 48-job hosted cap, this raises peak demand by 16 jobs per matching matrix without adding rows or changing per-runner limits; available hosted and registry capacity still determine realized wall time. The planner admits existing groups containing `update-restart-auth`, `plugin-update`, and `root-managed-vps-upgrade` first so those long update jobs do not wait behind the expanded scenario matrix. Within each expanded upgrade family, exact baseline cohorts run newest first, putting the measured slower recent upgrades ahead of older baselines. Scenarios within a cohort and other groups retain their input order; unresolved baseline tags preserve caller order. Grouping shares the execution planner's baseline-compatibility policy, so every supported scenario runs exactly once without creating empty shards for old baselines. Each scenario owns a fresh container and the unchanged npm resource limit; package and image identities remain shared across the matrix. `Update Migration` runs weekly on Sunday at 03:17 UTC and on manual dispatch. It defaults to `supported-lines` with both `plugin-deps-cleanup` and `legacy-operator-state`, keeps the existing cleanup coverage, and forwards no provider secrets. The weekly run keeps cleanup on the candidate-relative predecessor and exercises native operator state on each supported baseline. A planning allowance of 12 minutes per scenario plus 30 minutes for shared package/image preparation and controls gives about 78 runner-minutes weekly with three distinct baselines, or 90 with four; actual timing artifacts determine the observed cost.

Only at the 64-job hosted capacity, the long-job priority also admits
`acpx-openclaw-tools-bridge` survivor rows after `plugin-update` and before
`legacy-operator-state`. Smaller matrices retain their original ordering. This
can shorten late waves without adding jobs or raising capacity, but cannot
shorten a first-hop job that is already the longest path.

Pass `baselines=all-since-2026.6.1` for exhaustive historical cleanup; `last-stable-4`, `release-history`, and exact historical versions remain explicit manual selections. Local aggregate runs can pass the resolved exact specs through `OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPECS`, keep a single lane with `OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPEC`, or set `OPENCLAW_UPGRADE_SURVIVOR_SCENARIOS` for the scenario matrix. Existing scenarios retain their baked `openclaw config set` recipes and summary records. The new operator-state scenario instead uses the baseline's own agent, exec-approvals, cron, and plugin CLIs, then verifies preserved state and a mock-provider turn after upgrade. Gateway checks include `/healthz`, `/readyz`, and RPC status. See [Testing updates and plugins](/help/testing-updates-plugins) for the preserved-state and successful-upgrade requirements.

All supported baseline rows require successful updates. Existing synthetic
`base` and reported-issue fixtures retain their success assertions and run once
on the candidate-relative predecessor. The lane does not run an extra Doctor or
omit those fixtures to turn a failed schema upgrade into a pass.

Current cross-OS tooling runs packaged fresh-install and upgrade checks on both
Node 24.22.1 and the Node 26.12.1 support floor across Linux, Windows, and macOS.
Both runtime variants consume the
same prepared candidate tarball. A focused `suite_filter` selects both Node
variants; the Node 26 jobs and artifacts have distinct names. Installer and
source-update lanes keep their existing Node 24 coverage. Explicitly selecting
older `workflow_ref` tooling retains that revision's historical matrix.

The Windows packaged and installer fresh lanes also verify that an installed package can import a browser-control override from a raw absolute Windows path. The OpenAI cross-OS agent-turn smoke defaults to `OPENCLAW_CROSS_OS_OPENAI_MODEL` when set, otherwise `openai/gpt-5.6-luna`, so the install and gateway proof uses the lower-cost GPT-5.6 test tier.

### Legacy compatibility windows

Current upgrade-survivor execution requires a published baseline of `2026.6.1`
or newer. Historical selectors filter out earlier releases; `release-history`
selects the six most recent supported stable releases. Exact pre-June baselines
are rejected, including when a dist-tag resolves to one. Use matching historical
`workflow_ref` tooling to replay older upgrades. Existing historical receipts
remain readable.

Package Acceptance no longer relaxes assertions for pre-June 2026 candidates.
Missing inventory entries, shipped local build metadata, missing service-wrapper
support, and incomplete update or plugin install-record persistence fail the
current contracts. Current package validators also require both npm lockfile
formats to be absent from new tarballs. To reproduce historical acceptance
results, select the matching historical `workflow_ref` tooling.

### Examples

```bash
# Validate the current beta package with product-level coverage.
gh workflow run package-acceptance.yml \
  --ref main \
  -f workflow_ref=main \
  -f source=npm \
  -f package_spec=openclaw@beta \
  -f suite_profile=product \
  -f telegram_mode=mock-openai

# Validate the published extended-stable package with package coverage.
gh workflow run package-acceptance.yml \
  --ref main \
  -f workflow_ref=main \
  -f source=npm \
  -f package_spec=openclaw@extended-stable \
  -f suite_profile=package \
  -f telegram_mode=mock-openai

# Pack and validate a release branch with the current harness.
gh workflow run package-acceptance.yml \
  --ref main \
  -f workflow_ref=main \
  -f source=ref \
  -f package_ref=release/YYYY.M.PATCH \
  -f suite_profile=package \
  -f telegram_mode=mock-openai

# Validate a tarball URL. SHA-256 is mandatory for source=url.
gh workflow run package-acceptance.yml \
  --ref main \
  -f workflow_ref=main \
  -f source=url \
  -f package_url=https://example.com/openclaw-current.tgz \
  -f package_sha256=<64-char-sha256> \
  -f suite_profile=smoke

# Validate a tarball from a named trusted private mirror policy.
gh workflow run package-acceptance.yml \
  --ref main \
  -f workflow_ref=main \
  -f source=trusted-url \
  -f trusted_source_id=enterprise-artifactory \
  -f package_url=https://packages.example.internal:8443/artifactory/openclaw/openclaw-current.tgz \
  -f package_sha256=<64-char-sha256> \
  -f suite_profile=smoke

# Reuse a tarball uploaded by another Actions run.
gh workflow run package-acceptance.yml \
  --ref main \
  -f workflow_ref=main \
  -f source=artifact \
  -f artifact_run_id=<run-id> \
  -f artifact_name=package-under-test \
  -f suite_profile=custom \
  -f docker_lanes='install-e2e plugin-update'
```

When debugging a failed package acceptance run, start at the `resolve_package` summary to confirm the package source, version, and SHA-256. Then inspect the `docker_acceptance` child run and its Docker artifacts: `.artifacts/docker-tests/**/summary.json`, `failures.json`, lane logs, phase timings, and rerun commands. Prefer rerunning the failed package profile or exact Docker lanes instead of rerunning full release validation.
